/**
 * @module toolExecution/mcp/MCPBridge
 * @description Unified MCP Bridge connecting Chanakya's Tool Execution architecture
 * with internal MCP tools and external MCP servers (in-memory, HTTP JSON-RPC 2.0, or stdio).
 *
 * Guarantees:
 * - All MCP tool invocations pass through the central PermissionEngine and ToolExecutor.
 * - Server-specific access control (allowedTools, blockedTools, maxPermissionLevel, readOnly).
 * - Automatic tool discovery, schema conversion, and dynamic ToolRegistry registration.
 * - Connection health tracking and timeout enforcement.
 */

import crypto from 'node:crypto';
import { MCPToolAdapter } from './MCPToolAdapter.js';
import { PERMISSION_LEVELS, PERMISSION_RANK } from '../registry/ToolDefinition.js';
import { isPlainObject } from '../validation/SchemaValidator.js';
import {
  PermissionDeniedError,
  ToolNotAvailableError,
  ExecutionTimeoutError,
  ToolHandlerError,
} from '../errors/ToolErrors.js';
import { RPC_ERROR_CODES, TOOL_ERROR_CODES } from '../errors/RpcErrors.js';

export class MCPBridge {
  /**
   * @param {Object} options
   * @param {import('../registry/ToolRegistry.js').DynamicToolRegistry} options.registry
   * @param {import('../executor/ToolExecutor.js').ToolExecutor} options.executor
   * @param {import('../permissions/PermissionEngine.js').PermissionEngine} options.permissionEngine
   * @param {import('../monitoring/ExecutionLogger.js').ExecutionLogger} [options.logger]
   */
  constructor({ registry, executor, permissionEngine, logger } = {}) {
    this.registry = registry;
    this.executor = executor;
    this.permissionEngine = permissionEngine;
    this.logger = logger || null;

    /**
     * Registered MCP servers keyed by serverId.
     * @type {Map<string, Object>}
     */
    this.servers = new Map();
  }

  /**
   * Register an external or internal MCP server with server-specific access control.
   *
   * @param {Object} config
   * @param {string} config.serverId - Unique server identifier (e.g. 'local', 'codegraph', 'filesystem').
   * @param {string} [config.name] - Display name.
   * @param {'in-process'|'http'|'custom'} [config.transportType='in-process']
   * @param {string} [config.endpoint] - HTTP endpoint URL for HTTP MCP servers.
   * @param {Function} [config.client] - Custom async transport `(jsonRpcRequest, { signal }) => Promise<jsonRpcResponse>`.
   * @param {Array<Object>} [config.tools] - Static or pre-discovered MCP tool descriptors.
   * @param {Object} [config.accessControl] - Server-specific access control policy.
   * @param {boolean} [config.accessControl.readOnly=true] - Whether write/destructive tools are forbidden.
   * @param {string} [config.accessControl.maxPermissionLevel='READ'] - Max permission level allowed for this server.
   * @param {string[]} [config.accessControl.allowedTools] - Optional allowlist of MCP tool names.
   * @param {string[]} [config.accessControl.blockedTools] - Optional blocklist of MCP tool names.
   * @param {number} [config.timeoutMs=15000] - Default server request timeout in ms.
   * @param {boolean} [config.enabled=true]
   * @returns {Object} Server status descriptor.
   */
  registerServer(config) {
    if (!config || typeof config.serverId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(config.serverId)) {
      throw new Error('MCPBridge.registerServer requires a valid alphanumeric serverId.');
    }

    const serverId = config.serverId;
    if (this.servers.has(serverId)) {
      throw new Error(`MCP server '${serverId}' is already registered.`);
    }

    if (config.endpoint !== undefined && config.endpoint !== null) {
      let parsedEndpoint;
      try {
        parsedEndpoint = new URL(String(config.endpoint));
      } catch {
        throw new Error('MCPBridge.registerServer endpoint must be a valid HTTP(S) URL.');
      }
      if (!['http:', 'https:'].includes(parsedEndpoint.protocol)) {
        throw new Error('MCPBridge.registerServer only allows http: or https: endpoints.');
      }
      if (parsedEndpoint.username || parsedEndpoint.password || parsedEndpoint.hash) {
        throw new Error('MCPBridge.registerServer endpoint must not contain credentials or fragments.');
      }
      const hostLower = parsedEndpoint.hostname.toLowerCase();
      if (hostLower === '169.254.169.254' || hostLower === 'metadata.google.internal') {
        throw new Error('MCPBridge.registerServer blocks cloud metadata endpoints.');
      }
    }

    const ac = config.accessControl || {};
    const readOnly = ac.readOnly !== undefined ? Boolean(ac.readOnly) : true;
    const maxPermissionLevel = readOnly
      ? PERMISSION_LEVELS.READ
      : ac.maxPermissionLevel || PERMISSION_LEVELS.SAFE;

    const serverRecord = {
      serverId,
      name: config.name || serverId,
      transportType: config.transportType || (config.endpoint ? 'http' : 'in-process'),
      endpoint: config.endpoint || null,
      client: config.client || null,
      staticTools: Array.isArray(config.tools) ? config.tools : [],
      timeoutMs: Number.isInteger(config.timeoutMs) && config.timeoutMs > 0 ? config.timeoutMs : 15000,
      enabled: config.enabled !== undefined ? Boolean(config.enabled) : true,
      status: config.enabled === false ? 'disconnected' : 'connected',
      lastConnectedAt: config.enabled === false ? null : new Date().toISOString(),
      lastError: null,
      registeredToolNames: new Set(),
      accessControl: Object.freeze({
        readOnly,
        maxPermissionLevel,
        allowedTools: Array.isArray(ac.allowedTools) ? new Set(ac.allowedTools) : null,
        blockedTools: Array.isArray(ac.blockedTools) ? new Set(ac.blockedTools) : new Set(),
        toolPermissionMap: isPlainObject(ac.toolPermissions) ? { ...ac.toolPermissions } : {},
      }),
    };

    this.servers.set(serverId, serverRecord);

    // If static tools were provided at registration, register them immediately
    if (serverRecord.staticTools.length > 0 && serverRecord.enabled) {
      this._registerDiscoveredTools(serverRecord, serverRecord.staticTools);
    }

    return this.getServerStatus(serverId);
  }

  /**
   * Unregister an MCP server and remove all its dynamically registered tools from ToolRegistry.
   *
   * @param {string} serverId
   * @returns {boolean}
   */
  unregisterServer(serverId) {
    const server = this.servers.get(serverId);
    if (!server) return false;
    for (const toolName of server.registeredToolNames) {
      this.registry.unregister(toolName);
    }
    this.servers.delete(serverId);
    return true;
  }

  /**
   * Connect / enable an MCP server and discover its tools via `tools/list`.
   *
   * @param {string} serverId
   * @returns {Promise<{ serverId: string, status: string, discoveredTools: string[] }>}
   */
  async discoverTools(serverId) {
    const server = this.servers.get(serverId);
    if (!server) {
      throw new ToolNotAvailableError(`mcp.${serverId}`, `Unknown MCP server '${serverId}'.`);
    }
    if (!server.enabled) {
      server.status = 'disconnected';
      throw new ToolNotAvailableError(`mcp.${serverId}`, `MCP server '${serverId}' is disabled.`);
    }

    try {
      let mcpTools = server.staticTools;
      if (server.client || server.endpoint) {
        const response = await this._sendMcpRpc(server, 'tools/list', {});
        mcpTools = Array.isArray(response?.tools) ? response.tools : [];
      }

      // Unregister previous dynamic tools for this server before re-registering fresh list
      for (const oldName of server.registeredToolNames) {
        this.registry.unregister(oldName);
      }
      server.registeredToolNames.clear();

      const registered = this._registerDiscoveredTools(server, mcpTools);
      server.status = 'connected';
      server.lastConnectedAt = new Date().toISOString();
      server.lastError = null;

      return {
        serverId,
        status: server.status,
        discoveredTools: registered,
      };
    } catch (err) {
      server.status = 'error';
      server.lastError = err.message;
      throw err;
    }
  }

  /**
   * Execute an MCP tool through the central ToolExecutor & PermissionEngine.
   * Never bypasses permission or schema checks.
   *
   * @param {string} serverId
   * @param {string} mcpToolName
   * @param {Object} args
   * @param {Object} [context={}]
   * @returns {Promise<Object>}
   */
  async executeTool(serverId, mcpToolName, args = {}, context = {}) {
    const server = this.servers.get(serverId);
    if (!server) {
      throw new ToolNotAvailableError(`mcp.${serverId}.${mcpToolName}`, `MCP server '${serverId}' is not registered.`);
    }
    if (!server.enabled || server.status === 'disconnected') {
      throw new ToolNotAvailableError(
        `mcp.${serverId}.${mcpToolName}`,
        `MCP server '${serverId}' is disconnected.`,
      );
    }

    this._enforceServerAccessControl(server, mcpToolName);

    const fullToolName = `mcp.${serverId}.${mcpToolName}`;
    return this.executor.execute(fullToolName, args, {
      ...context,
      transport: 'MCP',
      mcpMaxPermissionLevel: server.accessControl.maxPermissionLevel,
    });
  }

  /**
   * Handle incoming standard MCP JSON-RPC 2.0 protocol messages (`initialize`, `ping`,
   * `tools/list`, `tools/call`) exposing Chanakya's registered MCP-eligible tools.
   * All `tools/call` executions go through `ToolExecutor` + `PermissionEngine`.
   *
   * @param {Object} message - JSON-RPC 2.0 MCP message.
   * @param {Object} [context={}] - Authenticated caller context.
   * @returns {Promise<Object|null>}
   */
  async handleMcpServerMessage(message, context = {}) {
    const rpcError = (code, text, data = undefined) => ({
      jsonrpc: '2.0',
      id: message?.id ?? null,
      error: { code, message: text, ...(data ? { data } : {}) },
    });

    if (
      isPlainObject(message) &&
      message.jsonrpc === '2.0' &&
      message.method === 'notifications/initialized' &&
      !Object.hasOwn(message, 'id')
    ) {
      return null;
    }

    if (
      !isPlainObject(message) ||
      message.jsonrpc !== '2.0' ||
      !['string', 'number'].includes(typeof message.id)
    ) {
      return rpcError(RPC_ERROR_CODES.INVALID_REQUEST, 'Invalid request');
    }

    if (message.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'chanakya-mcp-bridge', version: '2.0.0' },
        },
      };
    }

    if (message.method === 'ping') {
      return { jsonrpc: '2.0', id: message.id, result: {} };
    }

    if (message.method === 'tools/list') {
      const maxLevel = context.mcpMaxPermissionLevel || PERMISSION_LEVELS.READ;
      const maxRank = PERMISSION_RANK[maxLevel] ?? 1;
      const tools = this.registry
        .list({ enabledOnly: true })
        .filter(
          (t) =>
            t.mcpExposed &&
            t.transport !== 'BLOCKED' &&
            (PERMISSION_RANK[t.permissionLevel] ?? 6) <= maxRank,
        )
        .map((t) => MCPToolAdapter.toMcpToolDescriptor(t));

      return {
        jsonrpc: '2.0',
        id: message.id,
        result: { tools },
      };
    }

    if (message.method === 'tools/call') {
      const p = message.params;
      if (
        !isPlainObject(p) ||
        Object.keys(p).some((k) => !['name', 'arguments'].includes(k)) ||
        typeof p.name !== 'string'
      ) {
        return rpcError(RPC_ERROR_CODES.INVALID_PARAMS, 'Invalid tool parameters');
      }

      const toolDef = this.registry.get(p.name);
      if (!toolDef) {
        return rpcError(RPC_ERROR_CODES.INVALID_PARAMS, 'UNKNOWN_TOOL', {
          code: TOOL_ERROR_CODES.METHOD_NOT_FOUND,
        });
      }

      try {
        const execResult = await this.executor.execute(p.name, p.arguments ?? {}, {
          ...context,
          transport: 'MCP',
          mcpMaxPermissionLevel: context.mcpMaxPermissionLevel || PERMISSION_LEVELS.READ,
          requestId: String(message.id),
        });

        return {
          jsonrpc: '2.0',
          id: message.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(execResult) }],
            isError: execResult.success === false,
          },
        };
      } catch (err) {
        return rpcError(err.rpcCode || RPC_ERROR_CODES.INVALID_PARAMS, err.message, {
          code: err.code || TOOL_ERROR_CODES.PERMISSION_DENIED,
        });
      }
    }

    return rpcError(RPC_ERROR_CODES.METHOD_NOT_FOUND, 'Method not found');
  }

  /**
   * Set connection state of a registered server (e.g. connect/disconnect).
   *
   * @param {string} serverId
   * @param {boolean} connected
   */
  setServerConnected(serverId, connected) {
    const server = this.servers.get(serverId);
    if (!server) return false;
    server.enabled = Boolean(connected);
    server.status = connected ? 'connected' : 'disconnected';
    for (const toolName of server.registeredToolNames) {
      if (connected) this.registry.enable(toolName);
      else this.registry.disable(toolName);
    }
    return true;
  }

  /**
   * Get status of a specific MCP server.
   *
   * @param {string} serverId
   * @returns {Object|null}
   */
  getServerStatus(serverId) {
    const s = this.servers.get(serverId);
    if (!s) return null;
    return {
      serverId: s.serverId,
      name: s.name,
      transportType: s.transportType,
      status: s.status,
      enabled: s.enabled,
      lastConnectedAt: s.lastConnectedAt,
      lastError: s.lastError,
      registeredTools: [...s.registeredToolNames],
      accessControl: {
        readOnly: s.accessControl.readOnly,
        maxPermissionLevel: s.accessControl.maxPermissionLevel,
      },
    };
  }

  /**
   * Get status of all registered MCP servers.
   *
   * @returns {Object[]}
   */
  listServerStatuses() {
    return [...this.servers.keys()].map((id) => this.getServerStatus(id));
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  _enforceServerAccessControl(server, mcpToolName) {
    const ac = server.accessControl;
    if (ac.blockedTools.has(mcpToolName)) {
      throw new PermissionDeniedError(
        `MCP tool '${mcpToolName}' is blocked by server '${server.serverId}' access policy.`,
        { reasonCode: 'MCP_SERVER_ACL_DENIED' },
      );
    }
    if (ac.allowedTools && !ac.allowedTools.has(mcpToolName)) {
      throw new PermissionDeniedError(
        `MCP tool '${mcpToolName}' is not in the allowlist for server '${server.serverId}'.`,
        { reasonCode: 'MCP_SERVER_ACL_DENIED' },
      );
    }
  }

  _registerDiscoveredTools(server, mcpTools) {
    const registered = [];
    for (const rawTool of mcpTools) {
      if (!rawTool || typeof rawTool.name !== 'string') continue;
      if (server.accessControl.blockedTools.has(rawTool.name)) continue;
      if (server.accessControl.allowedTools && !server.accessControl.allowedTools.has(rawTool.name)) {
        continue;
      }

      const assignedLevel =
        server.accessControl.toolPermissionMap[rawTool.name] ||
        (server.accessControl.readOnly
          ? PERMISSION_LEVELS.READ
          : rawTool.permissionLevel === PERMISSION_LEVELS.CRITICAL ||
              rawTool.permissionLevel === PERMISSION_LEVELS.DANGEROUS
            ? rawTool.permissionLevel
            : PERMISSION_LEVELS.WRITE);

      const toolDef = MCPToolAdapter.toToolDefinition(rawTool, {
        serverId: server.serverId,
        permissionLevel: assignedLevel,
        timeout: rawTool.timeout || server.timeoutMs,
        confirmationRequired:
          rawTool.confirmationRequired ||
          [PERMISSION_LEVELS.DANGEROUS, PERMISSION_LEVELS.CRITICAL].includes(assignedLevel),
        invokeMcpTool: (toolName, args, ctx) => this._invokeRemoteTool(server, toolName, args, ctx),
      });

      if (this.registry.has(toolDef.name)) {
        this.registry.unregister(toolDef.name);
      }
      this.registry.register(toolDef);
      server.registeredToolNames.add(toolDef.name);
      registered.push(toolDef.name);
    }
    return registered;
  }

  async _invokeRemoteTool(server, toolName, args, context) {
    if (!server.enabled || server.status === 'disconnected') {
      throw new ToolNotAvailableError(
        `mcp.${server.serverId}.${toolName}`,
        `MCP server '${server.serverId}' is disconnected.`,
      );
    }

    this._enforceServerAccessControl(server, toolName);

    // Check if the static tool has an in-process handler
    const staticEntry = server.staticTools.find((t) => t.name === toolName);
    if (staticEntry && typeof staticEntry.handler === 'function') {
      const res = await staticEntry.handler(args, context);
      if (isPlainObject(res) && Array.isArray(res.content)) {
        return res;
      }
      return {
        content: [
          {
            type: 'text',
            text: typeof res === 'string' ? res : JSON.stringify(res),
          },
        ],
        structuredContent: isPlainObject(res) ? res : { value: res },
        isError: false,
      };
    }

    const rpcResult = await this._sendMcpRpc(
      server,
      'tools/call',
      { name: toolName, arguments: args },
      context?.signal,
    );
    return rpcResult;
  }

  async _sendMcpRpc(server, method, params, parentSignal) {
    const id = crypto.randomUUID();
    const request = {
      jsonrpc: '2.0',
      id,
      method,
      params,
    };

    const timeoutSignal = AbortSignal.timeout(server.timeoutMs);
    const signal = parentSignal
      ? AbortSignal.any([parentSignal, timeoutSignal])
      : timeoutSignal;

    try {
      let response;
      if (typeof server.client === 'function') {
        response = await server.client(request, { signal, serverId: server.serverId });
      } else if (server.endpoint) {
        const httpRes = await fetch(server.endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(request),
          signal,
          redirect: 'error',
        });
        if (!httpRes.ok) {
          throw new Error(`MCP server HTTP ${httpRes.status}`);
        }
        response = await httpRes.json();
      } else {
        throw new Error(`No transport configured for MCP server '${server.serverId}'.`);
      }

      if (response?.error) {
        throw new ToolHandlerError(
          `mcp.${server.serverId}.${method}`,
          response.error.message || 'MCP server error',
        );
      }

      return response?.result;
    } catch (err) {
      if (timeoutSignal.aborted) {
        throw new ExecutionTimeoutError(`mcp.${server.serverId}.${method}`, server.timeoutMs);
      }
      throw err;
    }
  }
}
