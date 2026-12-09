/**
 * @module toolExecution/executor/TimeoutManager
 * @description Manages execution timeouts, AbortController signals, and active
 * request cancellation across concurrent tool executions.
 */

import { ExecutionTimeoutError } from '../errors/ToolErrors.js';
import { TOOL_ERROR_CODES } from '../errors/RpcErrors.js';
import { ToolExecutionBaseError } from '../errors/ToolErrors.js';

export class TimeoutManager {
  constructor() {
    /** @type {Map<string, { controller: AbortController, toolName: string, startedAt: number }>} */
    this.activeRequests = new Map();
  }

  /**
   * Execute an async task with a strict deadline and cancellation support.
   *
   * @template T
   * @param {Object} options
   * @param {string} options.requestId
   * @param {string} [options.userId]
   * @param {string} options.toolName
   * @param {number} options.timeoutMs
   * @param {AbortSignal} [options.parentSignal]
   * @param {(signal: AbortSignal) => Promise<T>} options.fn
   * @returns {Promise<T>}
   */
  async runWithTimeout({ requestId, userId = '', toolName, timeoutMs, parentSignal, fn }) {
    const id = String(requestId || '');
    const key = id ? `${String(userId || '')}:${id}` : '';
    const controller = new AbortController();
    let timedOut = false;
    let externallyCancelled = false;

    if (parentSignal?.aborted) {
      throw new ToolExecutionBaseError(
        TOOL_ERROR_CODES.EXECUTION_CANCELLED,
        `Execution of '${toolName}' was cancelled before start.`,
      );
    }

    const onParentAbort = () => {
      externallyCancelled = true;
      controller.abort(new Error('Cancelled by caller signal'));
    };
    parentSignal?.addEventListener('abort', onParentAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`Timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    if (key) {
      this.activeRequests.set(key, {
        controller,
        userId: String(userId || ''),
        toolName,
        startedAt: Date.now(),
        markCancelled: () => {
          externallyCancelled = true;
        },
      });
    }

    const abortPromise = new Promise((_, reject) => {
      controller.signal.addEventListener(
        'abort',
        () => {
          if (timedOut) {
            reject(new ExecutionTimeoutError(toolName, timeoutMs));
          } else {
            reject(
              new ToolExecutionBaseError(
                TOOL_ERROR_CODES.EXECUTION_CANCELLED,
                `Execution of '${toolName}' was cancelled.`,
              ),
            );
          }
        },
        { once: true },
      );
    });

    try {
      return await Promise.race([fn(controller.signal), abortPromise]);
    } catch (err) {
      if (timedOut) {
        throw new ExecutionTimeoutError(toolName, timeoutMs);
      }
      if (externallyCancelled || err?.code === TOOL_ERROR_CODES.EXECUTION_CANCELLED) {
        throw new ToolExecutionBaseError(
          TOOL_ERROR_CODES.EXECUTION_CANCELLED,
          `Execution of '${toolName}' was cancelled.`,
        );
      }
      throw err;
    } finally {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
      if (key) {
        this.activeRequests.delete(key);
      }
    }
  }

  /**
   * Cancel an active request by requestId scoped to userId.
   *
   * @param {string|number} requestId
   * @param {string} [userId='']
   * @returns {boolean} True if an active execution was found and aborted.
   */
  cancel(requestId, userId = '') {
    const key = `${String(userId || '')}:${String(requestId)}`;
    const entry = this.activeRequests.get(key);
    if (!entry) return false;
    entry.markCancelled();
    entry.controller.abort(new Error('Cancelled via TimeoutManager.cancel'));
    this.activeRequests.delete(key);
    return true;
  }

  /**
   * Cancel all currently active executions.
   *
   * @returns {number} Number of cancelled executions.
   */
  cancelAll() {
    let count = 0;
    for (const [id, entry] of this.activeRequests.entries()) {
      entry.markCancelled();
      entry.controller.abort(new Error('Cancelled via TimeoutManager.cancelAll'));
      this.activeRequests.delete(id);
      count++;
    }
    return count;
  }
}
