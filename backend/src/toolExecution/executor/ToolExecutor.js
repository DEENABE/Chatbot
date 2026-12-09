/**
 * @module toolExecution/executor/ToolExecutor
 * @description Centralized Tool Execution Engine implementing:
 * METHOD LOOKUP → SCHEMA VALIDATION → PERMISSION CHECK → USER CONFIRMATION →
 * TOOL EXECUTION → OUTPUT VALIDATION → RESULT NORMALIZATION.
 *
 * Features:
 * - Async non-blocking execution with controlled concurrency semaphore
 * - Per-tool timeout & cancellation via TimeoutManager
 * - Controlled retries for idempotent tools (never retries destructive tools)
 * - Duplicate execution prevention for non-idempotent / destructive operations
 * - Error isolation and structured logging with correlation IDs
 */

import { InputValidator } from '../validation/InputValidator.js';
import { OutputValidator } from '../validation/OutputValidator.js';
import { computeParamsHash } from '../permissions/ApprovalManager.js';
import { PERMISSION_LEVELS } from '../registry/ToolDefinition.js';
import { rpcExecutionContext, createExecutionContext } from './ExecutionContext.js';
import { TimeoutManager } from './TimeoutManager.js';
import {
  ToolExecutionBaseError,
  MethodNotFoundError,
  ToolNotAvailableError,
  ToolHandlerError,
} from '../errors/ToolErrors.js';
import { TOOL_ERROR_CODES } from '../errors/RpcErrors.js';

export class ToolExecutor {
  /**
   * @param {Object} options
   * @param {import('../registry/ToolRegistry.js').DynamicToolRegistry} options.registry
   * @param {import('../permissions/PermissionEngine.js').PermissionEngine} options.permissionEngine
   * @param {import('../monitoring/ExecutionLogger.js').ExecutionLogger} [options.logger]
   * @param {import('../monitoring/MetricsCollector.js').MetricsCollector} [options.metrics]
   * @param {TimeoutManager} [options.timeoutManager]
   * @param {number} [options.maxConcurrency=16]
   * @param {number} [options.destructiveDedupWindowMs=10000]
   */
  constructor({
    registry,
    permissionEngine,
    logger,
    metrics,
    timeoutManager,
    maxConcurrency = 16,
    destructiveDedupWindowMs = 10000,
  } = {}) {
    this.registry = registry;
    this.permissionEngine = permissionEngine;
    this.logger = logger || null;
    this.metrics = metrics || null;
    this.timeoutManager = timeoutManager || new TimeoutManager();
    this.maxConcurrency = maxConcurrency;
    this.destructiveDedupWindowMs = destructiveDedupWindowMs;

    this._activeCount = 0;
    this._waitQueue = [];
    /** @type {Map<string, { status: 'in_flight'|'completed', timestamp: number, result?: * }>} */
    this._nonIdempotentLedger = new Map();
  }

  /**
   * Execute a registered tool by name with full validation, permission checks,
   * confirmation gating, timeout control, and output validation.
   *
   * @param {string} methodName - Registered tool name (e.g. 'app.open').
   * @param {*} rawParams - Positional array or named object parameters.
   * @param {Object} [rawContext={}] - Execution context metadata.
   * @returns {Promise<Object>} Normalized execution result.
   */
  async execute(methodName, rawParams = {}, rawContext = {}) {
    const context = createExecutionContext(rawContext);
    const startTime = performance.now();
    this.metrics?.onExecutionStart();

    await this._acquireSlot();
    try {
      // 1. METHOD LOOKUP
      const toolDef = this.registry.get(methodName);
      if (!toolDef) {
        throw new MethodNotFoundError(methodName, { correlationId: context.correlationId });
      }
      if (!toolDef.enabled) {
        throw new ToolNotAvailableError(methodName, `Tool '${methodName}' is currently disabled.`, {
          correlationId: context.correlationId,
        });
      }

      // 2. INPUT SCHEMA VALIDATION (strict; invalid inputs never reach handlers or permission engine)
      const validatedParams = InputValidator.validateInput(toolDef, rawParams);

      // 3. PERMISSION CHECK & 4. USER CONFIRMATION (IF REQUIRED)
      this.permissionEngine.enforce(methodName, validatedParams, context);

      // 5. DUPLICATE NON-IDEMPOTENT / DESTRUCTIVE OPERATION PREVENTION
      const dedupKey = this._checkAndRecordNonIdempotent(toolDef, validatedParams, context);

      this.logger?.logExecutionStart({
        correlationId: context.correlationId,
        requestId: context.requestId,
        userId: context.userId,
        tool: toolDef.name,
        category: toolDef.executionCategory,
        permissionLevel: toolDef.permissionLevel,
        params: validatedParams,
      });

      // 6. TOOL EXECUTION (with TimeoutManager & controlled retries)
      let rawOutput;
      try {
        rawOutput = await this._executeWithRetry(toolDef, validatedParams, context);
      } catch (execErr) {
        if (dedupKey) {
          this._nonIdempotentLedger.delete(dedupKey);
        }
        throw execErr;
      }

      // 7. OUTPUT SCHEMA VALIDATION
      const validatedOutput = OutputValidator.validateOutput(toolDef, rawOutput);

      // 8. RESULT NORMALIZATION
      const durationMs = Number((performance.now() - startTime).toFixed(3));
      const normalized = OutputValidator.normalizeResult(toolDef, validatedOutput, {
        correlationId: context.correlationId,
        durationMs,
      });

      if (dedupKey) {
        this._nonIdempotentLedger.set(dedupKey, {
          status: 'completed',
          timestamp: Date.now(),
          result: normalized,
        });
      }

      this.metrics?.onExecutionEnd(toolDef.name, durationMs, { success: true });
      this.logger?.logExecutionComplete({
        correlationId: context.correlationId,
        requestId: context.requestId,
        tool: toolDef.name,
        durationMs,
        status: 'success',
      });

      return normalized;
    } catch (error) {
      const durationMs = Number((performance.now() - startTime).toFixed(3));
      const typedError =
        error instanceof ToolExecutionBaseError
          ? error
          : new ToolHandlerError(methodName, error?.message || 'Tool execution failed', {
              correlationId: context.correlationId,
              cause: error,
            });

      if (!typedError.correlationId) {
        typedError.correlationId = context.correlationId;
      }

      this.metrics?.onExecutionEnd(methodName, durationMs, {
        success: false,
        errorCode: typedError.code,
      });
      this.logger?.logExecutionError(
        {
          correlationId: context.correlationId,
          requestId: context.requestId,
          tool: methodName,
          durationMs,
          errorCode: typedError.code,
        },
        error,
      );

      throw typedError;
    } finally {
      this._releaseSlot();
    }
  }

  /**
   * Cancel an in-flight execution by requestId scoped to userId.
   *
   * @param {string|number} requestId
   * @param {string} [userId='']
   * @returns {boolean}
   */
  cancel(requestId, userId = '') {
    return this.timeoutManager.cancel(requestId, userId);
  }

  /**
   * Prevent duplicate execution of non-idempotent or destructive operations.
   *
   * @param {import('../registry/ToolDefinition.js').ToolDefinition} toolDef
   * @param {Object} params
   * @param {Object} context
   * @returns {string|null} Deduplication key if tracked, or null for idempotent tools.
   * @private
   */
  _checkAndRecordNonIdempotent(toolDef, params, context) {
    const isDestructive = [
      PERMISSION_LEVELS.DANGEROUS,
      PERMISSION_LEVELS.CRITICAL,
    ].includes(toolDef.permissionLevel);

    if (toolDef.idempotent && !isDestructive && !context.idempotencyKey) {
      return null;
    }

    const now = Date.now();
    // Prune expired deduplication entries
    for (const [k, v] of this._nonIdempotentLedger.entries()) {
      if (v.status === 'completed' && now - v.timestamp > this.destructiveDedupWindowMs) {
        this._nonIdempotentLedger.delete(k);
      }
    }

    const paramsHash = computeParamsHash(params);
    const key = context.idempotencyKey
      ? `idem:${context.userId}:${context.idempotencyKey}`
      : `dedup:${context.userId}:${context.taskId}:${toolDef.name}:${paramsHash}`;

    const existing = this._nonIdempotentLedger.get(key);
    if (existing) {
      if (
        existing.status === 'in_flight' ||
        now - existing.timestamp <= this.destructiveDedupWindowMs
      ) {
        throw new ToolExecutionBaseError(
          TOOL_ERROR_CODES.DUPLICATE_DESTRUCTIVE_OPERATION,
          `Duplicate execution of non-idempotent operation '${toolDef.name}' blocked.`,
          {
            correlationId: context.correlationId,
            details: {
              tool: toolDef.name,
              status: existing.status,
            },
          },
        );
      }
    }

    this._nonIdempotentLedger.set(key, {
      status: 'in_flight',
      timestamp: now,
    });
    return key;
  }

  /**
   * Execute the tool handler within TimeoutManager and apply retry policy ONLY
   * for idempotent non-destructive tools.
   *
   * @param {import('../registry/ToolDefinition.js').ToolDefinition} toolDef
   * @param {Object} validatedParams
   * @param {Object} context
   * @returns {Promise<*>}
   * @private
   */
  async _executeWithRetry(toolDef, validatedParams, context) {
    const isDestructive = [
      PERMISSION_LEVELS.DANGEROUS,
      PERMISSION_LEVELS.CRITICAL,
      PERMISSION_LEVELS.MODIFY,
      PERMISSION_LEVELS.WRITE,
    ].includes(toolDef.permissionLevel);

    const maxRetries =
      !toolDef.idempotent || isDestructive ? 0 : toolDef.retryPolicy?.maxRetries || 0;
    const backoffMs = toolDef.retryPolicy?.backoffMs ?? 100;

    let attempt = 0;
    while (true) {
      try {
        return await this.timeoutManager.runWithTimeout({
          requestId: context.requestId,
          userId: context.userId || '',
          toolName: toolDef.name,
          timeoutMs: toolDef.timeout,
          parentSignal: context.signal,
          fn: (signal) => {
            const runCtx = { ...context, signal, attempt };
            return rpcExecutionContext.run(runCtx, async () => {
              return await toolDef.handler(structuredClone(validatedParams), runCtx);
            });
          },
        });
      } catch (err) {
        // Never retry timeouts, cancellations, or non-idempotent/destructive operations
        if (
          attempt >= maxRetries ||
          err?.code === TOOL_ERROR_CODES.EXECUTION_TIMEOUT ||
          err?.code === TOOL_ERROR_CODES.EXECUTION_CANCELLED ||
          context.signal?.aborted
        ) {
          throw err;
        }
        attempt++;
        this.logger?.log('execution_retry', {
          correlationId: context.correlationId,
          tool: toolDef.name,
          attempt,
          maxRetries,
        });
        if (backoffMs > 0) {
          await new Promise((r) => setTimeout(r, backoffMs * attempt));
        }
      }
    }
  }

  async _acquireSlot() {
    if (this._activeCount < this.maxConcurrency) {
      this._activeCount++;
      return;
    }
    await new Promise((resolve) => this._waitQueue.push(resolve));
    this._activeCount++;
  }

  _releaseSlot() {
    this._activeCount = Math.max(0, this._activeCount - 1);
    const next = this._waitQueue.shift();
    if (next) next();
  }
}
