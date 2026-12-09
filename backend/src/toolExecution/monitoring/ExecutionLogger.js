/**
 * @module toolExecution/monitoring/ExecutionLogger
 * @description Structured execution logger with correlation IDs, sensitive
 * field redaction, bounded in-memory ring buffer, and optional JSONL persistence.
 */

import fs from 'node:fs';
import path from 'node:path';
import { isPlainObject } from '../validation/SchemaValidator.js';

const SENSITIVE_KEY_REGEX =
  /^(?:password|passphrase|secret|token|access_token|refresh_token|api_?key|authorization|credential|private_?key|cookie)$/i;

/**
 * Redact sensitive keys and truncate large payloads so secrets or raw file contents
 * are never stored in logs.
 *
 * @param {*} value
 * @param {number} [depth=0]
 * @returns {*}
 */
export function redactForLog(value, depth = 0) {
  if (depth > 4) return '[TRUNCATED_DEPTH]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    if (value.length > 256) return `${value.slice(0, 256)}...[TRUNCATED_${value.length}B]`;
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => redactForLog(item, depth + 1));
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY_REGEX.test(k)) {
        out[k] = '[REDACTED]';
      } else if (k === 'content' && typeof v === 'string' && v.length > 64) {
        out[k] = `[CONTENT_${v.length}B]`;
      } else {
        out[k] = redactForLog(v, depth + 1);
      }
    }
    return out;
  }
  return '[OBJECT]';
}

export class ExecutionLogger {
  /**
   * @param {Object} [options={}]
   * @param {string} [options.logDirectory] - Optional directory for JSONL log persistence.
   * @param {number} [options.maxMemoryEntries=1000] - Max entries in memory ring buffer.
   */
  constructor({ logDirectory = null, maxMemoryEntries = 1000 } = {}) {
    this.maxMemoryEntries = maxMemoryEntries;
    this.entries = [];
    this.logFile = null;

    if (logDirectory) {
      fs.mkdirSync(logDirectory, { recursive: true });
      this.logFile = path.join(logDirectory, 'tool-execution.jsonl');
    }
  }

  log(eventType, payload = {}) {
    const entry = {
      timestamp: new Date().toISOString(),
      event: eventType,
      correlationId: payload.correlationId || null,
      ...redactForLog(payload),
    };

    this.entries.push(entry);
    if (this.entries.length > this.maxMemoryEntries) {
      this.entries.shift();
    }

    if (this.logFile) {
      try {
        fs.appendFileSync(this.logFile, JSON.stringify(entry) + '\n', { mode: 0o600 });
      } catch {
        // Never allow logging I/O errors to crash tool execution
      }
    }

    return entry;
  }

  logPermissionDecision(decisionData) {
    return this.log('permission_decision', decisionData);
  }

  logExecutionStart(data) {
    return this.log('execution_start', data);
  }

  logExecutionComplete(data) {
    return this.log('execution_complete', data);
  }

  logExecutionError(data, rawError) {
    return this.log('execution_error', {
      ...data,
      internalMessage: rawError?.message ? String(rawError.message).slice(0, 400) : undefined,
    });
  }

  getRecentEntries({ correlationId, tool, userId, includeInternal = false, limit = 100 } = {}) {
    let filtered = this.entries;
    if (correlationId) {
      filtered = filtered.filter((e) => e.correlationId === correlationId);
    }
    if (tool) {
      filtered = filtered.filter((e) => e.tool === tool);
    }
    if (userId) {
      filtered = filtered.filter((e) => e.userId === userId);
    }
    const slice = filtered.slice(-limit);
    if (includeInternal) return slice;
    return slice.map((entry) => {
      const { internalMessage: _omit, ...safe } = entry;
      return safe;
    });
  }
}
