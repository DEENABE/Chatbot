/**
 * @module toolExecution/errors/ToolErrors
 * @description Standardized typed error classes for the JSON-RPC 2.0 Tool Execution engine.
 */

import {
  TOOL_ERROR_CODES,
  SAFE_ERROR_MESSAGES,
  toJsonRpcNumericCode,
  sanitizeErrorMessage,
} from './RpcErrors.js';

export class ToolExecutionBaseError extends Error {
  /**
   * @param {string} code - Symbolic error code from TOOL_ERROR_CODES.
   * @param {string} [message] - Safe human-readable error message.
   * @param {Object} [options]
   * @param {number} [options.rpcCode] - Explicit JSON-RPC numeric code override.
   * @param {*} [options.details] - Safe structured details (e.g. validation field errors).
   * @param {string} [options.correlationId] - Correlation ID for tracing.
   * @param {Error} [options.cause] - Internal root cause (logged internally, not serialized).
   */
  constructor(code, message, options = {}) {
    const safeCode = code || TOOL_ERROR_CODES.INTERNAL_ERROR;
    const safeMessage = sanitizeErrorMessage(
      message || SAFE_ERROR_MESSAGES[safeCode],
      safeCode,
    );
    super(safeMessage, options.cause ? { cause: options.cause } : undefined);
    this.name = this.constructor.name;
    this.code = safeCode;
    this.rpcCode = options.rpcCode ?? toJsonRpcNumericCode(safeCode);
    this.details = options.details ?? null;
    this.correlationId = options.correlationId ?? null;
  }

  toRpcError(correlationId = this.correlationId) {
    return {
      code: this.rpcCode,
      errorCode: this.code,
      message: this.message,
      data: {
        code: this.code,
        ...(this.details ? { details: this.details } : {}),
        ...(correlationId ? { correlationId } : {}),
      },
    };
  }
}

export class InvalidRequestError extends ToolExecutionBaseError {
  constructor(message = SAFE_ERROR_MESSAGES.INVALID_REQUEST, options = {}) {
    super(TOOL_ERROR_CODES.INVALID_REQUEST, message, options);
  }
}

export class MethodNotFoundError extends ToolExecutionBaseError {
  constructor(methodName, options = {}) {
    super(
      TOOL_ERROR_CODES.METHOD_NOT_FOUND,
      methodName
        ? `Method not found: '${String(methodName).slice(0, 120)}'`
        : SAFE_ERROR_MESSAGES.METHOD_NOT_FOUND,
      {
        ...options,
        details: { method: methodName ? String(methodName).slice(0, 120) : null, ...options.details },
      },
    );
  }
}

export class InvalidParamsError extends ToolExecutionBaseError {
  constructor(message = SAFE_ERROR_MESSAGES.INVALID_PARAMS, options = {}) {
    super(TOOL_ERROR_CODES.INVALID_PARAMS, message, options);
  }
}

export class SchemaValidationError extends ToolExecutionBaseError {
  constructor(errors = [], message = SAFE_ERROR_MESSAGES.VALIDATION_FAILED, options = {}) {
    super(TOOL_ERROR_CODES.VALIDATION_FAILED, message, {
      ...options,
      details: {
        reason: 'SCHEMA_VALIDATION_FAILED',
        validationErrors: Array.isArray(errors) ? errors : [errors],
        ...options.details,
      },
    });
    this.errors = Array.isArray(errors) ? errors : [errors];
  }
}

export class PermissionDeniedError extends ToolExecutionBaseError {
  constructor(message = SAFE_ERROR_MESSAGES.PERMISSION_DENIED, options = {}) {
    const code =
      options.reasonCode === TOOL_ERROR_CODES.PERMISSION_ESCALATION_DENIED
        ? TOOL_ERROR_CODES.PERMISSION_ESCALATION_DENIED
        : TOOL_ERROR_CODES.PERMISSION_DENIED;
    super(code, message, {
      ...options,
      details: {
        reasonCode: options.reasonCode || 'PERMISSION_DENIED',
        permissionLevel: options.permissionLevel || null,
        ...options.details,
      },
    });
  }
}

export class ConfirmationRequiredError extends ToolExecutionBaseError {
  constructor(confirmationPayload = {}, message = SAFE_ERROR_MESSAGES.CONFIRMATION_REQUIRED) {
    super(TOOL_ERROR_CODES.CONFIRMATION_REQUIRED, message, {
      details: {
        needsConfirmation: true,
        confirmationId: confirmationPayload.confirmationId || null,
        expiresAt: confirmationPayload.expiresAt || null,
        tool: confirmationPayload.tool || null,
        permissionLevel: confirmationPayload.permissionLevel || null,
        prompt: confirmationPayload.message || message,
      },
    });
    this.confirmation = confirmationPayload;
  }
}

export class ExecutionTimeoutError extends ToolExecutionBaseError {
  constructor(toolName, timeoutMs, options = {}) {
    super(
      TOOL_ERROR_CODES.EXECUTION_TIMEOUT,
      `Tool '${toolName}' timed out after ${timeoutMs}ms.`,
      {
        ...options,
        details: { tool: toolName, timeoutMs, ...options.details },
      },
    );
  }
}

export class ToolNotAvailableError extends ToolExecutionBaseError {
  constructor(toolName, reason = 'Tool is disabled or unavailable.', options = {}) {
    super(TOOL_ERROR_CODES.TOOL_NOT_AVAILABLE, `${toolName}: ${reason}`, {
      ...options,
      details: { tool: toolName, reason, ...options.details },
    });
  }
}

export class ToolHandlerError extends ToolExecutionBaseError {
  constructor(toolName, message, options = {}) {
    super(
      TOOL_ERROR_CODES.TOOL_EXECUTION_FAILED,
      sanitizeErrorMessage(message, TOOL_ERROR_CODES.TOOL_EXECUTION_FAILED),
      {
        ...options,
        details: { tool: toolName, ...options.details },
      },
    );
  }
}

export class OutputValidationError extends ToolExecutionBaseError {
  constructor(toolName, errors = [], options = {}) {
    super(
      TOOL_ERROR_CODES.OUTPUT_VALIDATION_FAILED,
      `Output schema validation failed for tool '${toolName}'.`,
      {
        ...options,
        details: {
          tool: toolName,
          validationErrors: Array.isArray(errors) ? errors : [errors],
          ...options.details,
        },
      },
    );
    this.errors = Array.isArray(errors) ? errors : [errors];
  }
}
