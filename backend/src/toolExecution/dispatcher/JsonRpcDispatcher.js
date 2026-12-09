/**
 * @module toolExecution/dispatcher/JsonRpcDispatcher
 * @description Standard JSON-RPC 2.0 Dispatcher supporting single requests,
 * batch requests, notifications, positional/named parameters, cancellation,
 * and strict delegation to the DynamicToolRegistry and ToolExecutor.
 *
 * Contains zero hardcoded application-specific tool execution logic.
 */

import crypto from 'node:crypto';
import { RequestValidator } from './RequestValidator.js';
import { ResponseBuilder } from './ResponseBuilder.js';
import { InvalidRequestError } from '../errors/ToolErrors.js';

export class JsonRpcDispatcher {
  /**
   * @param {Object} options
   * @param {import('../executor/ToolExecutor.js').ToolExecutor} options.executor
   * @param {import('../registry/ToolRegistry.js').DynamicToolRegistry} options.registry
   * @param {import('../monitoring/ExecutionLogger.js').ExecutionLogger} [options.logger]
   * @param {import('../monitoring/MetricsCollector.js').MetricsCollector} [options.metrics]
   * @param {number} [options.maxBatchSize=50]
   */
  constructor({ executor, registry, logger, metrics, maxBatchSize = 50 } = {}) {
    if (!executor) {
      throw new Error('JsonRpcDispatcher requires a ToolExecutor instance.');
    }
    this.executor = executor;
    this.registry = registry || executor.registry;
    this.logger = logger || executor.logger || null;
    this.metrics = metrics || executor.metrics || null;
    this.maxBatchSize = maxBatchSize;
  }

  /**
   * Dispatch a raw JSON string or parsed JSON-RPC 2.0 payload (single or batch).
   *
   * @param {string|Object|Array} payload - Raw JSON string, single request object, or batch array.
   * @param {Object} [context={}] - Caller execution context.
   * @returns {Promise<Object|Array|null>} JSON-RPC 2.0 response object, batch array, or `null` for notifications.
   */
  async dispatch(payload, context = {}) {
    let parsed = payload;

    // 1. Parse raw JSON string if supplied
    if (typeof payload === 'string') {
      try {
        parsed = JSON.parse(payload);
      } catch {
        return ResponseBuilder.parseError();
      }
    }

    // 2. Batch request handling
    if (Array.isArray(parsed)) {
      return this.dispatchBatch(parsed, context);
    }

    // 3. Single request handling
    return this.dispatchSingle(parsed, context);
  }

  /**
   * Dispatch a single JSON-RPC 2.0 request or notification.
   *
   * @param {Object} request
   * @param {Object} [context={}]
   * @returns {Promise<Object|null>}
   */
  async dispatchSingle(request, context = {}) {
    const correlationId = context.correlationId || crypto.randomUUID();
    const validation = RequestValidator.validateRequest(request);

    if (!validation.valid) {
      this.metrics?.onExecutionStart();
      this.metrics?.onExecutionEnd(null, 0, {
        success: false,
        errorCode: validation.error.code,
      });
      // Invalid Request (-32600) is always returned even if `id` was omitted, per JSON-RPC 2.0 spec.
      // For Invalid Params (-32602) on a notification, suppress response.
      const suppress =
        validation.isNotification && validation.error.code !== 'INVALID_REQUEST';
      return ResponseBuilder.error(validation.id, validation.error, {
        isNotification: suppress,
        correlationId,
      });
    }

    const { isNotification, id, method, params, meta } = validation;
    if (isNotification && this.metrics) {
      this.metrics.totalNotifications++;
    }

    const execContext = {
      ...context,
      ...(meta && typeof meta.confirmationId === 'string'
        ? { confirmationId: meta.confirmationId }
        : {}),
      ...(meta && typeof meta.idempotencyKey === 'string'
        ? { idempotencyKey: meta.idempotencyKey }
        : {}),
      correlationId,
      requestId: id ?? correlationId,
    };

    if (isNotification) {
      // Fire and await execution for deterministic completion, but return null (no response body)
      try {
        await this.executor.execute(method, params, execContext);
      } catch {
        // Notification errors are logged by ToolExecutor and never returned to the client
      }
      return null;
    }

    try {
      const result = await this.executor.execute(method, params, execContext);
      return ResponseBuilder.success(id, result, { isNotification: false });
    } catch (error) {
      return ResponseBuilder.error(id, error, {
        isNotification: false,
        correlationId,
      });
    }
  }

  /**
   * Dispatch a JSON-RPC 2.0 batch request concurrently.
   *
   * @param {Array} batch
   * @param {Object} [context={}]
   * @returns {Promise<Array|Object|null>}
   */
  async dispatchBatch(batch, context = {}) {
    const correlationId = context.correlationId || crypto.randomUUID();

    if (!Array.isArray(batch) || batch.length === 0) {
      return ResponseBuilder.error(
        null,
        new InvalidRequestError('JSON-RPC batch request must be a non-empty array.'),
        { correlationId },
      );
    }

    if (batch.length > this.maxBatchSize) {
      return ResponseBuilder.error(
        null,
        new InvalidRequestError(
          `JSON-RPC batch size (${batch.length}) exceeds maximum limit of ${this.maxBatchSize}.`,
        ),
        { correlationId },
      );
    }

    if (this.metrics) {
      this.metrics.totalBatchRequests++;
    }

    const results = await Promise.all(
      batch.map((item, idx) =>
        this.dispatchSingle(item, {
          ...context,
          correlationId: `${correlationId}:batch-${idx}`,
        }),
      ),
    );

    const responses = results.filter((res) => res !== null);
    return responses.length > 0 ? responses : null;
  }

  /**
   * Cancel an active JSON-RPC request by its ID scoped to userId.
   *
   * @param {string|number} requestId
   * @param {string} [userId='']
   * @returns {boolean}
   */
  cancelRequest(requestId, userId = '') {
    return this.executor.cancel(requestId, userId);
  }
}
