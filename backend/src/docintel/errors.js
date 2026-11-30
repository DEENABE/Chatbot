/**
 * Errors raised by the Document Intelligence Agent. `message` is always safe to
 * show to the user (no internal paths); `code` is stable for tests and the UI.
 */
export class DocIntelError extends Error {
  /**
   * @param {string} code e.g. UNSUPPORTED_FORMAT, CORRUPT_FILE, COLUMN_NOT_FOUND
   * @param {string} message user-facing text
   * @param {{status?: number, details?: object}} [options]
   */
  constructor(code, message, { status = 400, details } = {}) {
    super(message);
    this.name = 'DocIntelError';
    this.code = code;
    this.status = status;
    if (details) this.details = details;
  }
}

export const isDocIntelError = (error) => error instanceof DocIntelError;

/** Error → JSON body for the REST API. Unknown errors never leak their message. */
export function errorBody(error) {
  if (isDocIntelError(error))
    return {
      error: error.message,
      code: error.code,
      ...(error.details ? { details: error.details } : {}),
    };
  return { error: 'The document operation failed unexpectedly.', code: 'INTERNAL' };
}

/**
 * Structured failure for a lifecycle stage (plan, parse, analyze, render, verify, save):
 * { success: false, stage, errorCode, message, recoverable }. `message` is user-safe.
 */
const RECOVERABLE = new Set([
  'CONVERTER_MISSING',
  'MODEL_UNAVAILABLE',
  'TIMEOUT',
  'VERIFY_FAILED',
  'COLUMN_REQUIRED',
  'AMBIGUOUS_COLUMN',
  'COLUMN_NOT_FOUND',
  'NEED_TWO',
  'INVALID_CHART',
]);
export function structuredError(stage, error) {
  const known = isDocIntelError(error);
  const errorCode = known ? error.code : error?.code && /^[A-Z_]+$/.test(error.code) ? error.code : 'INTERNAL';
  return {
    success: false,
    stage,
    errorCode,
    message: known ? error.message : 'The operation failed unexpectedly.',
    recoverable: RECOVERABLE.has(errorCode),
  };
}
