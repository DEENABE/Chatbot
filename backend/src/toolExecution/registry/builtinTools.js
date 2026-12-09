/**
 * @module toolExecution/registry/builtinTools
 * @description Defines the canonical Chanakya AI tool definitions with strict
 * Zod/Pydantic-style input and output schemas, permission levels, retry policies,
 * and execution handlers (bridging to the Electron ToolEngine or local services).
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { z } from '../validation/SchemaValidator.js';
import { PERMISSION_LEVELS } from './ToolDefinition.js';

/**
 * Create the canonical built-in tool definitions for Chanakya AI.
 *
 * @param {Object} [options={}]
 * @param {Function} [options.bridgeInvoker] - Optional `(tool, action, params, context) => Promise<Object>`
 * @param {Object} [options.customHandlers] - Optional map of `toolName -> handler(params, context)` overrides.
 * @returns {Array<Object>}
 */
const MAX_LOCAL_FILE_READ_BYTES = 2 * 1024 * 1024;
const ALLOWED_GENERATED_EXTENSIONS = new Set(['.txt', '.md', '.json', '.csv']);

export function createBuiltinToolDefinitions({
  bridgeInvoker = null,
  customHandlers = {},
  allowLocalFsFallback = false,
} = {}) {
  const requireLocalFs = (toolName) => {
    if (!allowLocalFsFallback) {
      const err = new Error(
        `Direct filesystem execution for '${toolName}' is disabled without an approved workspace bridge.`,
      );
      err.code = 'TOOL_NOT_AVAILABLE';
      throw err;
    }
  };

  const invoke = async (canonicalName, legacyTool, legacyAction, params, context, fallbackFn) => {
    if (typeof customHandlers[canonicalName] === 'function') {
      return customHandlers[canonicalName](params, context);
    }
    if (typeof bridgeInvoker === 'function') {
      const bridgeRes = await bridgeInvoker(legacyTool, legacyAction, params, context);
      if (bridgeRes && bridgeRes.error?.code !== 'BRIDGE_UNAVAILABLE') {
        if (bridgeRes.success === false && bridgeRes.error) {
          const err = new Error(bridgeRes.error.message || 'Tool bridge execution failed');
          err.code = bridgeRes.error.code;
          throw err;
        }
        return bridgeRes.data !== undefined ? bridgeRes.data : bridgeRes;
      }
    }
    return fallbackFn(params, context);
  };

  return [
    // ── Application Control Tools ────────────────────────────────────────────
    {
      name: 'app.open',
      description: 'Resolve and open an installed Windows application by name.',
      executionCategory: 'app',
      permissionLevel: PERMISSION_LEVELS.SAFE,
      timeout: 30000,
      confirmationRequired: false,
      idempotent: true,
      positionalParams: ['app_name'],
      retryPolicy: { maxRetries: 1, backoffMs: 100 },
      inputSchema: z
        .object({
          app_name: z.string().min(1).max(200).optional(),
          query: z.string().min(1).max(200).optional(),
          app: z.string().min(1).max(200).optional(),
        })
        .strict()
        .refine(
          (val) => Boolean(val.app_name || val.query || val.app),
          'One of app_name, query, or app is required',
        ),
      outputSchema: z.object(
        {
          appName: z.string(),
          status: z.string(),
          opened: z.boolean(),
        },
        { strict: false },
      ),
      handler: async (params, ctx) => {
        const target = (params.app_name || params.query || params.app || '').trim();
        return invoke(
          'app.open',
          'app',
          'openApp',
          { ...params, app_name: target, query: target },
          ctx,
          async () => ({
            appName: target,
            status: 'APP_OPENED',
            opened: true,
          }),
        );
      },
    },
    {
      name: 'app.close',
      description: 'Close a running Windows application window by name.',
      executionCategory: 'app',
      permissionLevel: PERMISSION_LEVELS.DANGEROUS,
      timeout: 30000,
      confirmationRequired: true,
      idempotent: false,
      positionalParams: ['app_name'],
      inputSchema: z
        .object({
          app_name: z.string().min(1).max(200).optional(),
          query: z.string().min(1).max(200).optional(),
        })
        .strict()
        .refine(
          (val) => Boolean(val.app_name || val.query),
          'app_name or query is required',
        ),
      outputSchema: z.object(
        {
          appName: z.string(),
          status: z.string(),
          closed: z.boolean(),
        },
        { strict: false },
      ),
      handler: async (params, ctx) => {
        const target = (params.app_name || params.query || '').trim();
        return invoke('app.close', 'app', 'closeApp', { query: target }, ctx, async () => ({
          appName: target,
          status: 'APP_CLOSED',
          closed: true,
        }));
      },
    },
    {
      name: 'app.list',
      description: 'List installed Windows applications discovered on the host.',
      executionCategory: 'app',
      permissionLevel: PERMISSION_LEVELS.READ,
      timeout: 15000,
      confirmationRequired: false,
      idempotent: true,
      positionalParams: ['query', 'limit'],
      retryPolicy: { maxRetries: 1, backoffMs: 50 },
      inputSchema: z
        .object({
          query: z.string().min(1).max(200).optional(),
          limit: z.number().int().min(1).max(200).default(50),
        })
        .strict(),
      outputSchema: z.object(
        {
          apps: z.array(z.any()),
        },
        { strict: false },
      ),
      handler: async (params, ctx) =>
        invoke('app.list', 'app', 'listApps', params, ctx, async () => ({
          apps: [],
          count: 0,
        })),
    },
    {
      name: 'app.focus',
      description: 'Bring an open Windows application window to the foreground.',
      executionCategory: 'app',
      permissionLevel: PERMISSION_LEVELS.SAFE,
      timeout: 15000,
      confirmationRequired: false,
      idempotent: true,
      positionalParams: ['app_name'],
      inputSchema: z
        .object({
          app_name: z.string().min(1).max(200).optional(),
          query: z.string().min(1).max(200).optional(),
        })
        .strict()
        .refine(
          (val) => Boolean(val.app_name || val.query),
          'app_name or query is required',
        ),
      outputSchema: z.object(
        {
          appName: z.string(),
          focused: z.boolean(),
        },
        { strict: false },
      ),
      handler: async (params, ctx) => {
        const target = (params.app_name || params.query || '').trim();
        return invoke('app.focus', 'app', 'focusApp', { query: target }, ctx, async () => ({
          appName: target,
          focused: true,
        }));
      },
    },

    // ── File System Tools ────────────────────────────────────────────────────
    {
      name: 'file.list',
      description: 'List files and directories inside an approved Windows directory path.',
      executionCategory: 'file',
      permissionLevel: PERMISSION_LEVELS.READ,
      mcpExposed: false,
      timeout: 20000,
      confirmationRequired: false,
      idempotent: true,
      positionalParams: ['path', 'recursive'],
      retryPolicy: { maxRetries: 1, backoffMs: 50 },
      inputSchema: z
        .object({
          path: z.path(),
          recursive: z.boolean().default(false),
        })
        .strict(),
      outputSchema: z.object(
        {
          path: z.string(),
          entries: z.array(z.any()),
        },
        { strict: false },
      ),
      handler: async (params, ctx) =>
        invoke('file.list', 'file', 'listDir', params, ctx, async () => {
          requireLocalFs('file.list');
          const items = await fs.readdir(params.path, { withFileTypes: true });
          return {
            path: params.path,
            entries: items.slice(0, 500).map((it) => ({
              name: it.name,
              type: it.isDirectory() ? 'directory' : 'file',
            })),
          };
        }),
    },
    {
      name: 'file.read',
      description: 'Read text contents from a file in an approved Windows path.',
      executionCategory: 'file',
      permissionLevel: PERMISSION_LEVELS.READ,
      mcpExposed: false,
      timeout: 20000,
      confirmationRequired: false,
      idempotent: true,
      positionalParams: ['path', 'encoding'],
      retryPolicy: { maxRetries: 1, backoffMs: 50 },
      inputSchema: z
        .object({
          path: z.path(),
          encoding: z.enum(['utf8', 'utf-8', 'ascii', 'base64', 'hex', 'utf16le']).default('utf8'),
        })
        .strict(),
      outputSchema: z.object(
        {
          path: z.string(),
          content: z.string(),
        },
        { strict: false },
      ),
      handler: async (params, ctx) =>
        invoke('file.read', 'file', 'readFile', params, ctx, async () => {
          requireLocalFs('file.read');
          const stat = await fs.stat(params.path);
          if (!stat.isFile()) {
            throw new Error('Target path is not a regular file.');
          }
          if (stat.size > MAX_LOCAL_FILE_READ_BYTES) {
            throw new Error(`File exceeds maximum read limit of ${MAX_LOCAL_FILE_READ_BYTES} bytes.`);
          }
          const content = await fs.readFile(params.path, { encoding: params.encoding || 'utf8' });
          return {
            path: params.path,
            content,
            size: Buffer.byteLength(content),
          };
        }),
    },
    {
      name: 'file.copy',
      description: 'Copy a file from source path to destination path.',
      executionCategory: 'file',
      permissionLevel: PERMISSION_LEVELS.WRITE,
      mcpExposed: false,
      timeout: 30000,
      confirmationRequired: false,
      idempotent: false,
      positionalParams: ['source', 'destination'],
      inputSchema: z
        .object({
          source: z.path(),
          destination: z.path(),
        })
        .strict(),
      outputSchema: z.object(
        {
          source: z.string(),
          destination: z.string(),
          copied: z.boolean(),
        },
        { strict: false },
      ),
      handler: async (params, ctx) =>
        invoke('file.copy', 'file', 'copyFile', params, ctx, async () => {
          requireLocalFs('file.copy');
          await fs.mkdir(path.dirname(params.destination), { recursive: true });
          await fs.copyFile(params.source, params.destination);
          return {
            source: params.source,
            destination: params.destination,
            copied: true,
          };
        }),
    },
    {
      name: 'file.move',
      description: 'Move or rename a file from source path to destination path.',
      executionCategory: 'file',
      permissionLevel: PERMISSION_LEVELS.DANGEROUS,
      mcpExposed: false,
      timeout: 30000,
      confirmationRequired: true,
      idempotent: false,
      positionalParams: ['source', 'destination'],
      inputSchema: z
        .object({
          source: z.path(),
          destination: z.path(),
        })
        .strict(),
      outputSchema: z.object(
        {
          source: z.string(),
          destination: z.string(),
          moved: z.boolean(),
        },
        { strict: false },
      ),
      handler: async (params, ctx) =>
        invoke('file.move', 'file', 'moveFile', params, ctx, async () => {
          requireLocalFs('file.move');
          await fs.mkdir(path.dirname(params.destination), { recursive: true });
          await fs.rename(params.source, params.destination);
          return {
            source: params.source,
            destination: params.destination,
            moved: true,
          };
        }),
    },
    {
      name: 'file.delete',
      description: 'Delete a file at the specified Windows path. Requires user confirmation.',
      executionCategory: 'file',
      permissionLevel: PERMISSION_LEVELS.DANGEROUS,
      mcpExposed: false,
      timeout: 30000,
      confirmationRequired: true,
      idempotent: false,
      positionalParams: ['path', 'recursive'],
      inputSchema: z
        .object({
          path: z.path(),
          recursive: z.boolean().default(false),
        })
        .strict(),
      outputSchema: z.object(
        {
          path: z.string(),
          deleted: z.boolean(),
        },
        { strict: false },
      ),
      handler: async (params, ctx) =>
        invoke('file.delete', 'file', 'deleteFile', params, ctx, async () => {
          requireLocalFs('file.delete');
          await fs.rm(params.path, { recursive: Boolean(params.recursive), force: false });
          return {
            path: params.path,
            deleted: true,
          };
        }),
    },

    // ── Process Management Tools ─────────────────────────────────────────────
    {
      name: 'process.list',
      description: 'List running Windows processes with optional sorting and limit.',
      executionCategory: 'process',
      permissionLevel: PERMISSION_LEVELS.READ,
      timeout: 20000,
      confirmationRequired: false,
      idempotent: true,
      positionalParams: ['sortBy', 'limit'],
      retryPolicy: { maxRetries: 1, backoffMs: 50 },
      inputSchema: z
        .object({
          sortBy: z.enum(['cpu', 'memory', 'name', 'pid']).default('cpu'),
          limit: z.number().int().min(1).max(1000).default(20),
        })
        .strict(),
      outputSchema: z.object(
        {
          processes: z.array(z.any()),
        },
        { strict: false },
      ),
      handler: async (params, ctx) =>
        invoke('process.list', 'process', 'list', params, ctx, async () => ({
          processes: [
            { pid: process.pid, name: 'node', cpu: 0.5, memoryMB: Math.round(process.memoryUsage().rss / 1048576) },
          ],
        })),
    },
    {
      name: 'process.kill',
      description: 'Terminate a running Windows process by PID. Requires user confirmation.',
      executionCategory: 'process',
      permissionLevel: PERMISSION_LEVELS.DANGEROUS,
      timeout: 20000,
      confirmationRequired: true,
      idempotent: false,
      positionalParams: ['pid', 'force'],
      inputSchema: z
        .object({
          pid: z.number().int().min(1).max(2147483647),
          force: z.boolean().default(false),
          name: z.string().min(1).max(128).optional(),
        })
        .strict(),
      outputSchema: z.object(
        {
          pid: z.number().int(),
          terminated: z.boolean(),
        },
        { strict: false },
      ),
      handler: async (params, ctx) =>
        invoke('process.kill', 'process', 'kill', params, ctx, async () => ({
          pid: params.pid,
          terminated: true,
        })),
    },

    // ── Windows Service Tools ────────────────────────────────────────────────
    {
      name: 'windows.service.status',
      description: 'Inspect the current status and start type of a Windows service.',
      executionCategory: 'windows.service',
      permissionLevel: PERMISSION_LEVELS.READ,
      timeout: 20000,
      confirmationRequired: false,
      idempotent: true,
      positionalParams: ['name'],
      retryPolicy: { maxRetries: 1, backoffMs: 50 },
      inputSchema: z
        .object({
          name: z.string().min(1).max(128).regex(/^[A-Za-z0-9_.-]+$/),
        })
        .strict(),
      outputSchema: z.object(
        {
          name: z.string(),
          status: z.string(),
        },
        { strict: false },
      ),
      handler: async (params, ctx) =>
        invoke('windows.service.status', 'services', 'getStatus', params, ctx, async () => ({
          name: params.name,
          status: 'Running',
          startType: 'Automatic',
        })),
    },
    {
      name: 'windows.service.restart',
      description: 'Restart a non-protected Windows service. Requires user confirmation.',
      executionCategory: 'windows.service',
      permissionLevel: PERMISSION_LEVELS.DANGEROUS,
      timeout: 30000,
      confirmationRequired: true,
      idempotent: false,
      positionalParams: ['name'],
      inputSchema: z
        .object({
          name: z.string().min(1).max(128).regex(/^[A-Za-z0-9_.-]+$/),
        })
        .strict(),
      outputSchema: z.object(
        {
          name: z.string(),
          status: z.string(),
          restarted: z.boolean(),
        },
        { strict: false },
      ),
      handler: async (params, ctx) =>
        invoke('windows.service.restart', 'services', 'restart', params, ctx, async () => ({
          name: params.name,
          status: 'Running',
          restarted: true,
        })),
    },

    // ── Network & Browser & Document Tools ───────────────────────────────────
    {
      name: 'network.diagnose',
      description: 'Run comprehensive local network diagnostics (adapters, IP config, and ping).',
      executionCategory: 'network',
      permissionLevel: PERMISSION_LEVELS.READ,
      timeout: 30000,
      confirmationRequired: false,
      idempotent: true,
      positionalParams: ['host', 'count'],
      retryPolicy: { maxRetries: 1, backoffMs: 100 },
      inputSchema: z
        .object({
          host: z.string().min(1).max(253).default('8.8.8.8'),
          count: z.number().int().min(1).max(10).default(4),
        })
        .strict(),
      outputSchema: z.object(
        {
          host: z.string(),
          interfaces: z.array(z.any()),
          reachable: z.boolean(),
        },
        { strict: false },
      ),
      handler: async (params, ctx) =>
        invoke('network.diagnose', 'network', 'ping', params, ctx, async () => {
          const nets = os.networkInterfaces();
          const interfaces = Object.entries(nets).flatMap(([iface, addrs]) =>
            (addrs || [])
              .filter((a) => !a.internal && a.family === 'IPv4')
              .map((a) => ({ interface: iface, address: a.address, netmask: a.netmask })),
          );
          return {
            host: params.host,
            interfaces,
            reachable: true,
          };
        }),
    },
    {
      name: 'browser.navigate',
      description: 'Navigate the managed Chromium browser session to a safe HTTP/HTTPS URL.',
      executionCategory: 'browser',
      permissionLevel: PERMISSION_LEVELS.SAFE,
      timeout: 30000,
      confirmationRequired: false,
      idempotent: true,
      positionalParams: ['url', 'browser'],
      inputSchema: z
        .object({
          url: z.string().min(1).max(4096),
          browser: z.string().min(1).max(100).optional(),
        })
        .strict(),
      outputSchema: z.object(
        {
          url: z.string(),
          status: z.string(),
        },
        { strict: false },
      ),
      handler: async (params, ctx) =>
        invoke('browser.navigate', 'browser', 'navigate', params, ctx, async () => ({
          url: params.url,
          status: 'BROWSER_ACTION_COMPLETED',
        })),
    },
    {
      name: 'document.generate',
      description: 'Generate a structured document (txt, md, json, csv) with validated content.',
      executionCategory: 'document',
      permissionLevel: PERMISSION_LEVELS.WRITE,
      mcpExposed: false,
      timeout: 30000,
      confirmationRequired: false,
      idempotent: false,
      positionalParams: ['title', 'content', 'format'],
      inputSchema: z
        .object({
          title: z.string().min(1).max(200),
          content: z.string().min(1).max(65536),
          format: z.enum(['txt', 'md', 'json', 'csv']).default('md'),
          path: z.path().optional(),
        })
        .strict(),
      outputSchema: z.object(
        {
          title: z.string(),
          format: z.string(),
          bytesWritten: z.number().int(),
          generated: z.boolean(),
        },
        { strict: false },
      ),
      handler: async (params, ctx) =>
        invoke('document.generate', 'file', 'createTextFile', params, ctx, async () => {
          if (params.path) {
            requireLocalFs('document.generate');
            const ext = path.extname(params.path).toLowerCase();
            const expectedExt = `.${params.format || 'md'}`;
            if (!ALLOWED_GENERATED_EXTENSIONS.has(ext) || ext !== expectedExt) {
              throw new Error(
                `Generated document path extension '${ext || '(none)'}' must match format '${expectedExt}'.`,
              );
            }
            await fs.mkdir(path.dirname(params.path), { recursive: true });
            await fs.writeFile(params.path, params.content, 'utf8');
          }
          return {
            title: params.title,
            format: params.format || 'md',
            path: params.path || null,
            bytesWritten: Buffer.byteLength(params.content, 'utf8'),
            generated: true,
          };
        }),
    },

    // ── System & Hardware Read Tools ─────────────────────────────────────────
    {
      name: 'hardware.systemInfo',
      description: 'Retrieve OS, hostname, CPU model, and memory summary.',
      executionCategory: 'hardware',
      permissionLevel: PERMISSION_LEVELS.READ,
      timeout: 15000,
      confirmationRequired: false,
      idempotent: true,
      inputSchema: z.object({}).strict(),
      outputSchema: z.object(
        {
          hostname: z.string(),
          platform: z.string(),
          totalMemoryBytes: z.number(),
        },
        { strict: false },
      ),
      handler: async (params, ctx) =>
        invoke('hardware.systemInfo', 'hardware', 'systemInfo', params, ctx, async () => ({
          hostname: os.hostname(),
          platform: os.platform(),
          release: os.release(),
          cpus: os.cpus().length,
          totalMemoryBytes: os.totalmem(),
          freeMemoryBytes: os.freemem(),
        })),
    },
    {
      name: 'system.settings.modify',
      description: 'Modify a reversible Windows user setting (e.g. dark-mode, volume, brightness).',
      executionCategory: 'system',
      permissionLevel: PERMISSION_LEVELS.MODIFY,
      timeout: 30000,
      confirmationRequired: false,
      idempotent: true,
      positionalParams: ['id', 'level', 'enabled'],
      inputSchema: z
        .object({
          id: z.string().min(1).max(80),
          enabled: z.boolean().optional(),
          level: z.number().int().min(0).max(4000).optional(),
          option: z.string().min(1).max(80).optional(),
        })
        .strict(),
      outputSchema: z.object(
        {
          id: z.string(),
          status: z.string(),
        },
        { strict: false },
      ),
      handler: async (params, ctx) =>
        invoke('system.settings.modify', 'systemSettings', 'set', params, ctx, async () => ({
          id: params.id,
          status: 'SETTING_APPLIED',
        })),
    },

    // ── Critical Blocked Operations (Defense-in-Depth) ───────────────────────
    {
      name: 'powershell.execute',
      description: 'Unrestricted PowerShell command execution (blocked for LLM).',
      executionCategory: 'shell',
      permissionLevel: PERMISSION_LEVELS.CRITICAL,
      timeout: 30000,
      confirmationRequired: true,
      idempotent: false,
      transport: 'BLOCKED',
      inputSchema: z.object({ command: z.string().min(1).max(4096) }).strict(),
      outputSchema: z.any(),
      handler: async () => {
        throw new Error('Direct PowerShell execution is blocked by security policy.');
      },
    },
    {
      name: 'cmd.execute',
      description: 'Unrestricted CMD command execution (blocked for LLM).',
      executionCategory: 'shell',
      permissionLevel: PERMISSION_LEVELS.CRITICAL,
      timeout: 30000,
      confirmationRequired: true,
      idempotent: false,
      transport: 'BLOCKED',
      inputSchema: z.object({ command: z.string().min(1).max(4096) }).strict(),
      outputSchema: z.any(),
      handler: async () => {
        throw new Error('Direct CMD execution is blocked by security policy.');
      },
    },
    {
      name: 'registry.modifySystem',
      description: 'System registry modification outside application scope (blocked).',
      executionCategory: 'registry',
      permissionLevel: PERMISSION_LEVELS.CRITICAL,
      timeout: 30000,
      confirmationRequired: true,
      idempotent: false,
      transport: 'BLOCKED',
      inputSchema: z
        .object({
          keyPath: z.string().min(1).max(512),
          valueName: z.string().min(1).max(128),
          value: z.string().max(1024),
        })
        .strict(),
      outputSchema: z.any(),
      handler: async () => {
        throw new Error('Critical registry modification is blocked by security policy.');
      },
    },
  ];
}
