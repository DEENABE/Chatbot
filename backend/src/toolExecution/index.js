/**
 * @module toolExecution/index
 * @description Unified factory and public exports for Chanakya AI's JSON-RPC 2.0
 * Tool Dispatch, Schema Validation, Dynamic Tool Registry, Permission Engine,
 * Tool Executor, and MCP Bridge architecture.
 */

import { RPC_ERROR_CODES, TOOL_ERROR_CODES, SAFE_ERROR_MESSAGES, toJsonRpcNumericCode } from './errors/RpcErrors.js';
import {
  ToolExecutionBaseError,
  InvalidRequestError,
  MethodNotFoundError,
  InvalidParamsError,
  SchemaValidationError,
  PermissionDeniedError,
  ConfirmationRequiredError,
  ExecutionTimeoutError,
  ToolNotAvailableError,
  ToolHandlerError,
  OutputValidationError,
} from './errors/ToolErrors.js';
import { z, ZodType, SchemaValidator, validateWindowsPath, isPlainObject } from './validation/SchemaValidator.js';
import { InputValidator } from './validation/InputValidator.js';
import { OutputValidator } from './validation/OutputValidator.js';
import {
  ToolDefinition,
  PERMISSION_LEVELS,
  PERMISSION_RANK,
  normalizePermissionLevel,
  toLegacyRisk,
} from './registry/ToolDefinition.js';
import { DynamicToolRegistry, ToolRegistry } from './registry/ToolRegistry.js';
import { ToolDiscovery } from './registry/ToolDiscovery.js';
import { createBuiltinToolDefinitions } from './registry/builtinTools.js';
import { PolicyManager } from './permissions/PolicyManager.js';
import { ApprovalManager, computeParamsHash } from './permissions/ApprovalManager.js';
import { PermissionEngine } from './permissions/PermissionEngine.js';
import { rpcExecutionContext, createExecutionContext, getActiveExecutionContext } from './executor/ExecutionContext.js';
import { TimeoutManager } from './executor/TimeoutManager.js';
import { ToolExecutor } from './executor/ToolExecutor.js';
import { RequestValidator } from './dispatcher/RequestValidator.js';
import { ResponseBuilder } from './dispatcher/ResponseBuilder.js';
import { JsonRpcDispatcher } from './dispatcher/JsonRpcDispatcher.js';
import { MCPToolAdapter } from './mcp/MCPToolAdapter.js';
import { MCPBridge } from './mcp/MCPBridge.js';
import { ExecutionLogger, redactForLog } from './monitoring/ExecutionLogger.js';
import { MetricsCollector } from './monitoring/MetricsCollector.js';

/**
 * Create a complete, wired JSON-RPC 2.0 Tool Execution System instance.
 *
 * @param {Object} [options={}]
 * @param {boolean} [options.registerBuiltins=true] - Register all canonical Chanakya built-in tools.
 * @param {Array<Object>} [options.tools=[]] - Additional tool definitions to register.
 * @param {Function} [options.bridgeInvoker] - Optional bridge invoker for Electron ToolEngine.
 * @param {Object} [options.customHandlers] - Custom handler overrides for built-in tools.
 * @param {Object} [options.policyOptions] - Options for PolicyManager (`readRoots`, `writeRoots`, etc.).
 * @param {Object} [options.approvalOptions] - Options for ApprovalManager (`ttlMs`, `now`).
 * @param {string} [options.logDirectory] - Optional directory for JSONL execution logs.
 * @param {number} [options.maxConcurrency=16] - Max concurrent tool executions.
 * @param {number} [options.destructiveDedupWindowMs=10000] - Deduplication window for non-idempotent calls.
 * @param {number} [options.maxBatchSize=50] - Max JSON-RPC batch size.
 * @returns {{
 *   registry: DynamicToolRegistry,
 *   discovery: ToolDiscovery,
 *   policyManager: PolicyManager,
 *   approvalManager: ApprovalManager,
 *   permissionEngine: PermissionEngine,
 *   timeoutManager: TimeoutManager,
 *   executor: ToolExecutor,
 *   dispatcher: JsonRpcDispatcher,
 *   mcpBridge: MCPBridge,
 *   logger: ExecutionLogger,
 *   metrics: MetricsCollector,
 *   startupReport: Object
 * }}
 */
export function createToolExecutionSystem(options = {}) {
  const logger = new ExecutionLogger({
    logDirectory: options.logDirectory || null,
    maxMemoryEntries: options.maxLogEntries || 1000,
  });
  const metrics = new MetricsCollector();
  const registry = new DynamicToolRegistry();

  const hasExplicitRoots =
    (Array.isArray(options.policyOptions?.readRoots) && options.policyOptions.readRoots.length > 0) ||
    (Array.isArray(options.policyOptions?.writeRoots) && options.policyOptions.writeRoots.length > 0);
  const allowLocalFsFallback =
    options.allowLocalFsFallback !== undefined
      ? Boolean(options.allowLocalFsFallback)
      : hasExplicitRoots;

  if (options.registerBuiltins !== false) {
    const builtins = createBuiltinToolDefinitions({
      bridgeInvoker: options.bridgeInvoker,
      customHandlers: options.customHandlers,
      allowLocalFsFallback,
    });
    for (const def of builtins) {
      registry.register(def);
    }
  }

  if (Array.isArray(options.tools)) {
    for (const def of options.tools) {
      registry.register(def);
    }
  }

  const startupReport = registry.validateRegistry();
  const discovery = new ToolDiscovery(registry);
  const policyManager = new PolicyManager(options.policyOptions || {});
  const approvalManager = new ApprovalManager(options.approvalOptions || {});
  const permissionEngine = new PermissionEngine({
    registry,
    policyManager,
    approvalManager,
    logger,
  });
  const timeoutManager = new TimeoutManager();
  const executor = new ToolExecutor({
    registry,
    permissionEngine,
    logger,
    metrics,
    timeoutManager,
    maxConcurrency: options.maxConcurrency ?? 16,
    destructiveDedupWindowMs: options.destructiveDedupWindowMs ?? 10000,
  });
  const dispatcher = new JsonRpcDispatcher({
    executor,
    registry,
    logger,
    metrics,
    maxBatchSize: options.maxBatchSize ?? 50,
  });
  const mcpBridge = new MCPBridge({
    registry,
    executor,
    permissionEngine,
    logger,
  });

  return {
    registry,
    discovery,
    policyManager,
    approvalManager,
    permissionEngine,
    timeoutManager,
    executor,
    dispatcher,
    mcpBridge,
    logger,
    metrics,
    startupReport,
  };
}

let defaultSystem = null;

/**
 * Get or initialize the singleton ToolExecutionSystem for the backend process.
 *
 * @param {Object} [options]
 * @returns {ReturnType<typeof createToolExecutionSystem>}
 */
export function getDefaultToolExecutionSystem(options = {}) {
  if (!defaultSystem) {
    defaultSystem = createToolExecutionSystem({
      ...options,
      allowLocalFsFallback: options.allowLocalFsFallback ?? false,
      policyOptions: {
        requireRoots: true,
        ...(options.policyOptions || {}),
      },
    });
  }
  return defaultSystem;
}

export {
  RPC_ERROR_CODES,
  TOOL_ERROR_CODES,
  SAFE_ERROR_MESSAGES,
  toJsonRpcNumericCode,
  ToolExecutionBaseError,
  InvalidRequestError,
  MethodNotFoundError,
  InvalidParamsError,
  SchemaValidationError,
  PermissionDeniedError,
  ConfirmationRequiredError,
  ExecutionTimeoutError,
  ToolNotAvailableError,
  ToolHandlerError,
  OutputValidationError,
  z,
  ZodType,
  SchemaValidator,
  validateWindowsPath,
  isPlainObject,
  InputValidator,
  OutputValidator,
  ToolDefinition,
  PERMISSION_LEVELS,
  PERMISSION_RANK,
  normalizePermissionLevel,
  toLegacyRisk,
  DynamicToolRegistry,
  ToolRegistry,
  ToolDiscovery,
  createBuiltinToolDefinitions,
  PolicyManager,
  ApprovalManager,
  computeParamsHash,
  PermissionEngine,
  rpcExecutionContext,
  createExecutionContext,
  getActiveExecutionContext,
  TimeoutManager,
  ToolExecutor,
  RequestValidator,
  ResponseBuilder,
  JsonRpcDispatcher,
  MCPToolAdapter,
  MCPBridge,
  ExecutionLogger,
  redactForLog,
  MetricsCollector,
};
