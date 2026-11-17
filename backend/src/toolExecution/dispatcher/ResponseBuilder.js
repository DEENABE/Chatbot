/**
 * @module toolExecution/dispatcher/ResponseBuilder
 * @description Builds standard JSON-RPC 2.0 success, error, notification, and
 * batch response payloads with safe error semantics.
 */

import {
  RPC_ERROR_CODES,
  TOOL_ERROR_CODES,
  SAFE_ERROR_MESSAGES,
  toJsonRpcNumericCode,
  sanitizeErrorMessage,
} from '../errors/RpcErrors.js';
import { ToolExecutionBaseError } from '../errors/ToolErrors.js';

export class ResponseBuilder {
  /**
   * Build a JSON-RPC 2.0 success response.
   * Returns `null` if the request was a notification (`isNotification === true`).
   *
   * @param {string|number|null|undefined} id
   * @param {*} result
   * @param {Object} [options={}]
   * @param {boolean} [options.isNotification=false]
   * @returns {Object|null}
   */
  static success(id, result, { isNotification = false } = {}) {
    if (isNotification || id === undefined) {
      return null;
    }
    return {
      jsonrpc: '2.0',
      id,
      result,
    };
  }

  /**
   * Build a JSON-RPC 2.0 error response from a typed or untyped error.
   * Returns `null` if the request was a valid notification (`isNotification === true`),
   * except for request-level envelope/parse errors where `id` is `null`.
   *
   * @param {string|number|null|undefined} id
   * @param {Error|ToolExecutionBaseError|Object} error
   * @param {Object} [options={}]
   * @param {boolean} [options.isNotification=false]
   * @param {string} [options.correlationId]
   * @returns {Object|null}
   */
  static error(id, error, { isNotification = false, correlationId = null } = {}) {
    if (isNotification) {
      return null;
    }

    if (error instanceof ToolExecutionBaseError) {
      return {
        jsonrpc: '2.0',
        id: id ?? null,
        error: error.toRpcError(correlationId || error.correlationId),
      };
    }

    const symbolicCode = error?.code || TOOL_ERROR_CODES.INTERNAL_ERROR;
    const numericCode =
      typeof error?.rpcCode === 'number'
        ? error.rpcCode
        : toJsonRpcNumericCode(symbolicCode);
    const safeMessage = sanitizeErrorMessage(
      error?.message || SAFE_ERROR_MESSAGES[symbolicCode],
      symbolicCode,
    );

    return {
      jsonrpc: '2.0',
      id: id ?? null,
      error: {
        code: numericCode,
        errorCode: symbolicCode,
        message: safeMessage,
        data: {
          code: symbolicCode,
          ...(error?.details ? { details: error.details } : {}),
          ...(correlationId ? { correlationId } : {}),
        },
      },
    };
  }

  /**
   * Build a JSON-RPC 2.0 parse error response (`-32700`).
   *
   * @param {string} [message]
   * @returns {Object}
   */
  static parseError(message = SAFE_ERROR_MESSAGES.PARSE_ERROR) {
    return {
      jsonrpc: '2.0',
      id: null,
      error: {
        code: RPC_ERROR_CODES.PARSE_ERROR,
        errorCode: TOOL_ERROR_CODES.PARSE_ERROR,
        message: sanitizeErrorMessage(message, TOOL_ERROR_CODES.PARSE_ERROR),
        data: {
          code: TOOL_ERROR_CODES.PARSE_ERROR,
        },
      },
    };
  }
}
