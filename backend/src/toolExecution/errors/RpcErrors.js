/**
 * @module toolExecution/errors/RpcErrors
 * @description Standard JSON-RPC 2.0 error codes, symbolic error constants,
 * and safe error normalization utilities.
 */

export const RPC_ERROR_CODES = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  // Implementation-defined server error codes (-32000 to -32099)
  VALIDATION_FAILED: -32001,
  PERMISSION_DENIED: -32002,
  CONFIRMATION_REQUIRED: -32003,
  EXECUTION_TIMEOUT: -32004,
  TOOL_NOT_AVAILABLE: -32005,
  TOOL_EXECUTION_FAILED: -32006,
  OUTPUT_VALIDATION_FAILED: -32007,
  DUPLICATE_DESTRUCTIVE_OPERATION: -32008,
  EXECUTION_CANCELLED: -32009,
  PERMISSION_ESCALATION_DENIED: -32010,
  MCP_ERROR: -32011,
  RATE_LIMITED: -32012,
});

export const TOOL_ERROR_CODES = Object.freeze({
  PARSE_ERROR: 'PARSE_ERROR',
  INVALID_REQUEST: 'INVALID_REQUEST',
  METHOD_NOT_FOUND: 'METHOD_NOT_FOUND',
  INVALID_PARAMS: 'INVALID_PARAMS',
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  CONFIRMATION_REQUIRED: 'CONFIRMATION_REQUIRED',
  EXECUTION_TIMEOUT: 'EXECUTION_TIMEOUT',
  TOOL_NOT_AVAILABLE: 'TOOL_NOT_AVAILABLE',
  TOOL_EXECUTION_FAILED: 'TOOL_EXECUTION_FAILED',
  OUTPUT_VALIDATION_FAILED: 'OUTPUT_VALIDATION_FAILED',
  DUPLICATE_TOOL: 'DUPLICATE_TOOL',
  DUPLICATE_DESTRUCTIVE_OPERATION: 'DUPLICATE_DESTRUCTIVE_OPERATION',
  PERMISSION_ESCALATION_DENIED: 'PERMISSION_ESCALATION_DENIED',
  EXECUTION_CANCELLED: 'EXECUTION_CANCELLED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  MCP_CONNECTION_FAILED: 'MCP_CONNECTION_FAILED',
  MCP_TOOL_FAILED: 'MCP_TOOL_FAILED',
});

/**
 * Safe user-facing messages by symbolic error code.
 * Internal stack traces, raw system paths, and sensitive tokens are never exposed.
 */
export const SAFE_ERROR_MESSAGES = Object.freeze({
  PARSE_ERROR: 'Invalid JSON payload received by dispatcher.',
  INVALID_REQUEST: 'The JSON-RPC 2.0 request envelope is invalid.',
  METHOD_NOT_FOUND: 'The requested tool method does not exist or is not registered.',
  INVALID_PARAMS: 'The provided tool parameters are invalid.',
  VALIDATION_FAILED: 'Parameter schema validation failed for the requested tool.',
  PERMISSION_DENIED: 'Execution denied by the central permission policy.',
  CONFIRMATION_REQUIRED: 'Explicit user confirmation is required before executing this operation.',
  EXECUTION_TIMEOUT: 'Tool execution timed out before completion.',
  TOOL_NOT_AVAILABLE: 'The requested tool is currently disabled or unavailable.',
  TOOL_EXECUTION_FAILED: 'The tool encountered an error during execution.',
  OUTPUT_VALIDATION_FAILED: 'The tool returned an output that failed schema validation.',
  DUPLICATE_TOOL: 'A tool with this name is already registered.',
  DUPLICATE_DESTRUCTIVE_OPERATION:
    'Duplicate execution of a non-idempotent or destructive operation was blocked.',
  PERMISSION_ESCALATION_DENIED:
    'Unauthorized attempt to escalate execution permissions or bypass approval.',
  EXECUTION_CANCELLED: 'Tool execution was cancelled.',
  INTERNAL_ERROR: 'An internal error occurred in the tool execution engine.',
  MCP_CONNECTION_FAILED: 'The target MCP server is disconnected or unreachable.',
  MCP_TOOL_FAILED: 'The MCP server reported an error while executing the tool.',
});

/**
 * Map a symbolic error code to its standard JSON-RPC 2.0 numeric code.
 *
 * @param {string} symbolicCode
 * @returns {number}
 */
export function toJsonRpcNumericCode(symbolicCode) {
  switch (symbolicCode) {
    case TOOL_ERROR_CODES.PARSE_ERROR:
      return RPC_ERROR_CODES.PARSE_ERROR;
    case TOOL_ERROR_CODES.INVALID_REQUEST:
      return RPC_ERROR_CODES.INVALID_REQUEST;
    case TOOL_ERROR_CODES.METHOD_NOT_FOUND:
    case 'UNKNOWN_TOOL':
    case 'TOOL_NOT_FOUND':
    case 'ACTION_NOT_FOUND':
      return RPC_ERROR_CODES.METHOD_NOT_FOUND;
    case TOOL_ERROR_CODES.INVALID_PARAMS:
    case TOOL_ERROR_CODES.VALIDATION_FAILED:
    case 'VALIDATION_ERROR':
      return RPC_ERROR_CODES.INVALID_PARAMS;
    case TOOL_ERROR_CODES.PERMISSION_DENIED:
    case TOOL_ERROR_CODES.PERMISSION_ESCALATION_DENIED:
    case 'CRITICAL_OPERATION':
    case 'DISALLOWED_PATH':
    case 'SENSITIVE_READ':
    case 'MODEL_ROUTE_DENIED':
    case 'MODEL_CAPABILITY_DENIED':
    case 'AUTH_CONTEXT_REQUIRED':
    case 'MCP_WRITE_NOT_ALLOWED':
      return RPC_ERROR_CODES.PERMISSION_DENIED;
    case TOOL_ERROR_CODES.CONFIRMATION_REQUIRED:
    case 'APPROVAL_REQUIRED':
      return RPC_ERROR_CODES.CONFIRMATION_REQUIRED;
    case TOOL_ERROR_CODES.EXECUTION_TIMEOUT:
      return RPC_ERROR_CODES.EXECUTION_TIMEOUT;
    case TOOL_ERROR_CODES.TOOL_NOT_AVAILABLE:
    case 'TOOL_BLOCKED':
    case 'CAPABILITY_NOT_AVAILABLE':
      return RPC_ERROR_CODES.TOOL_NOT_AVAILABLE;
    case TOOL_ERROR_CODES.OUTPUT_VALIDATION_FAILED:
      return RPC_ERROR_CODES.OUTPUT_VALIDATION_FAILED;
    case TOOL_ERROR_CODES.DUPLICATE_DESTRUCTIVE_OPERATION:
    case 'IDEMPOTENCY_CONFLICT':
    case 'PROPOSAL_ALREADY_USED':
      return RPC_ERROR_CODES.DUPLICATE_DESTRUCTIVE_OPERATION;
    case TOOL_ERROR_CODES.EXECUTION_CANCELLED:
    case 'CANCELLED':
      return RPC_ERROR_CODES.EXECUTION_CANCELLED;
    case TOOL_ERROR_CODES.TOOL_EXECUTION_FAILED:
      return RPC_ERROR_CODES.TOOL_EXECUTION_FAILED;
    default:
      return RPC_ERROR_CODES.INTERNAL_ERROR;
  }
}

const SENSITIVE_PATTERNS = [
  /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /(?:password|secret|token|api[_-]?key|authorization)\s*[:=]\s*['"]?[^\s'"]+['"]?/gi,
];

/**
 * Sanitize an error message so sensitive tokens or stack traces are never leaked to callers.
 *
 * @param {string} message
 * @param {string} [fallbackCode]
 * @returns {string}
 */
export function sanitizeErrorMessage(message, fallbackCode = TOOL_ERROR_CODES.INTERNAL_ERROR) {
  if (typeof message !== 'string' || !message.trim()) {
    return SAFE_ERROR_MESSAGES[fallbackCode] || SAFE_ERROR_MESSAGES.INTERNAL_ERROR;
  }
  let cleaned = message.trim();
  for (const pattern of SENSITIVE_PATTERNS) {
    cleaned = cleaned.replace(pattern, '[REDACTED]');
  }
  // Strip multi-line stack traces if present
  const firstLine = cleaned.split(/\r?\n/)[0].trim();
  return firstLine.slice(0, 500) || SAFE_ERROR_MESSAGES[fallbackCode];
}
