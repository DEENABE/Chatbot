/**
 * @module toolExecution/dispatcher/RequestValidator
 * @description Validates JSON-RPC 2.0 single and batch request envelopes
 * according to the official JSON-RPC 2.0 specification.
 */

import { isPlainObject } from '../validation/SchemaValidator.js';
import { InvalidRequestError, InvalidParamsError } from '../errors/ToolErrors.js';

const ALLOWED_ENVELOPE_KEYS = new Set(['jsonrpc', 'id', 'method', 'params', 'meta']);
const VALID_METHOD_NAME = /^[A-Za-z_][A-Za-z0-9_-]*(?:[./][A-Za-z_][A-Za-z0-9_-]*)*$/;
const FORBIDDEN_METHODS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
]);

export class RequestValidator {
  /**
   * Validate a single JSON-RPC 2.0 request envelope.
   *
   * @param {*} request
   * @returns {{ valid: boolean, isNotification: boolean, id: string|number|null|undefined, method?: string, params?: Object|Array, meta?: Object, error?: InvalidRequestError|InvalidParamsError }}
   */
  static validateRequest(request) {
    if (!isPlainObject(request)) {
      return {
        valid: false,
        isNotification: false,
        id: null,
        error: new InvalidRequestError('JSON-RPC 2.0 request must be a plain JSON object.'),
      };
    }

    const hasId = Object.hasOwn(request, 'id');
    const rawId = hasId ? request.id : undefined;

    // Validate ID before anything else so we know whether we can echo `id` in error responses
    if (hasId && !RequestValidator.isValidId(rawId)) {
      return {
        valid: false,
        isNotification: false,
        id: null,
        error: new InvalidRequestError(
          'Invalid JSON-RPC request id: must be a string, finite number, or null.',
        ),
      };
    }

    const safeId = hasId ? rawId : undefined;
    const isNotification = !hasId;

    // Reject unknown top-level keys or prototype pollution attempts
    for (const key of Object.keys(request)) {
      if (!ALLOWED_ENVELOPE_KEYS.has(key)) {
        return {
          valid: false,
          isNotification,
          id: safeId ?? null,
          error: new InvalidRequestError(`Unexpected top-level property '${key}' in JSON-RPC request.`),
        };
      }
    }

    // Validate JSON-RPC version === "2.0"
    if (request.jsonrpc !== '2.0') {
      return {
        valid: false,
        isNotification,
        id: safeId ?? null,
        error: new InvalidRequestError(
          `Invalid or missing jsonrpc version '${request.jsonrpc}'. Expected '2.0'.`,
        ),
      };
    }

    // Validate method name
    if (typeof request.method !== 'string' || !request.method.trim()) {
      return {
        valid: false,
        isNotification,
        id: safeId ?? null,
        error: new InvalidRequestError('JSON-RPC method must be a non-empty string.'),
      };
    }

    const method = request.method;
    if (
      method.length > 160 ||
      method.startsWith('rpc.') ||
      FORBIDDEN_METHODS.has(method) ||
      method.split('.').some((part) => FORBIDDEN_METHODS.has(part)) ||
      !VALID_METHOD_NAME.test(method)
    ) {
      return {
        valid: false,
        isNotification,
        id: safeId ?? null,
        error: new InvalidRequestError(`Invalid or reserved JSON-RPC method name '${method}'.`),
      };
    }

    // Validate params (if present, must be structured: plain object or array)
    if (Object.hasOwn(request, 'params') && request.params !== undefined) {
      if (!isPlainObject(request.params) && !Array.isArray(request.params)) {
        return {
          valid: false,
          isNotification,
          id: safeId ?? null,
          error: new InvalidParamsError(
            'JSON-RPC params must be a structured value (plain object for named parameters or array for positional parameters).',
          ),
        };
      }
    }

    return {
      valid: true,
      isNotification,
      id: safeId,
      method,
      params: request.params,
      meta: isPlainObject(request.meta) ? request.meta : undefined,
    };
  }

  /**
   * Check whether a JSON-RPC `id` value is valid (`string`, finite `number`, or `null`).
   *
   * @param {*} id
   * @returns {boolean}
   */
  static isValidId(id) {
    if (id === null) return true;
    if (typeof id === 'string') return id.length > 0 && id.length <= 256;
    if (typeof id === 'number') return Number.isFinite(id);
    return false;
  }
}
