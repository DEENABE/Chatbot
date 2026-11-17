/**
 * @module toolExecution/permissions/ApprovalManager
 * @description Manages user confirmation requests, cryptographic parameter binding,
 * single-use approval consumption, and strict prevention of LLM self-approval.
 */

import crypto from 'node:crypto';
import { isPlainObject } from '../validation/SchemaValidator.js';

export function canonicalizeParams(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalizeParams);
  }
  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .filter((k) => value[k] !== undefined)
        .map((k) => [k, canonicalizeParams(value[k])]),
    );
  }
  return value;
}

export function computeParamsHash(params) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(canonicalizeParams(params ?? {})))
    .digest('hex');
}

export class ApprovalManager {
  /**
   * @param {Object} [options={}]
   * @param {number} [options.ttlMs=60000] - Confirmation token time-to-live in ms.
   * @param {Function} [options.now=Date.now] - Clock function for deterministic testing.
   * @param {Object} [options.externalGate] - Optional existing ConfirmationGate to bridge with.
   */
  constructor({ ttlMs = 60000, now = Date.now, externalGate = null } = {}) {
    this.ttlMs = ttlMs;
    this.now = now;
    this.externalGate = externalGate;
    /** @type {Map<string, Object>} */
    this.records = new Map();
  }

  /**
   * Create a pending confirmation token bound to the exact tool, parameters, and caller context.
   *
   * @param {import('../registry/ToolDefinition.js').ToolDefinition} toolDef
   * @param {Object} params - Validated parameters.
   * @param {Object} context - Execution context.
   * @returns {{ confirmationId: string, expiresAt: number, tool: string, permissionLevel: string, message: string, paramsHash: string }}
   */
  createConfirmationRequest(toolDef, params, context = {}) {
    const confirmationId = crypto.randomUUID();
    const createdAt = this.now();
    const expiresAt = createdAt + this.ttlMs;
    const paramsHash = computeParamsHash(params);
    const message = this._buildConfirmationPrompt(toolDef, params);

    const record = {
      confirmationId,
      tool: toolDef.name,
      permissionLevel: toolDef.permissionLevel,
      params: structuredClone(params ?? {}),
      paramsHash,
      userId: context.userId || context.scope || 'anonymous',
      taskId: context.taskId || null,
      modelRoute: context.modelRoute || 'windows',
      origin: context.origin || 'model',
      createdAt,
      expiresAt,
      status: 'pending',
      message,
    };

    this.records.set(confirmationId, record);
    return {
      confirmationId,
      expiresAt,
      tool: toolDef.name,
      permissionLevel: toolDef.permissionLevel,
      message,
      paramsHash,
    };
  }

  /**
   * Verify and consume a human approval token against the exact action, parameters, and caller.
   * Never allows an LLM (`origin === 'model'` without verified `humanApproved === true`) to approve.
   *
   * @param {string} confirmationId
   * @param {string} toolName
   * @param {Object} params
   * @param {Object} context
   * @param {Object} [options={}]
   * @param {boolean} [options.consume=true]
   * @returns {{ valid: boolean, reasonCode?: string, message?: string, record?: Object }}
   */
  verifyApproval(confirmationId, toolName, params, context = {}, { consume = true } = {}) {
    // Rule: Never allow the LLM to approve its own dangerous operations
    if (context.humanApproved !== true || context.llmSelfApproval === true) {
      return {
        valid: false,
        reasonCode: 'PERMISSION_ESCALATION_DENIED',
        message: 'Dangerous operations require explicit human approval; LLM self-approval is forbidden.',
      };
    }

    if (typeof confirmationId !== 'string' || !confirmationId.trim()) {
      return {
        valid: false,
        reasonCode: 'APPROVAL_INVALID',
        message: 'A valid confirmationId is required.',
      };
    }

    const record = this.records.get(confirmationId);
    if (!record) {
      return {
        valid: false,
        reasonCode: 'APPROVAL_NOT_FOUND',
        message: 'Confirmation token does not exist or is unknown.',
      };
    }

    if (record.status !== 'pending') {
      return {
        valid: false,
        reasonCode: 'APPROVAL_ALREADY_USED',
        message: `Confirmation token has already been ${record.status}.`,
      };
    }

    const currentTime = this.now();
    if (currentTime >= record.expiresAt || currentTime < record.createdAt) {
      record.status = 'expired';
      return {
        valid: false,
        reasonCode: 'APPROVAL_EXPIRED',
        message: 'Confirmation token has expired.',
      };
    }

    const callerId = context.userId || context.scope || 'anonymous';
    if (record.userId !== callerId) {
      return {
        valid: false,
        reasonCode: 'PERMISSION_ESCALATION_DENIED',
        message: 'Confirmation token belongs to a different user or execution scope.',
      };
    }

    if (record.taskId && context.taskId && record.taskId !== context.taskId) {
      return {
        valid: false,
        reasonCode: 'APPROVAL_TASK_MISMATCH',
        message: 'Confirmation token belongs to a different task.',
      };
    }

    if (record.tool !== toolName) {
      return {
        valid: false,
        reasonCode: 'APPROVAL_ACTION_MISMATCH',
        message: `Confirmation token was issued for '${record.tool}', not '${toolName}'.`,
      };
    }

    const currentHash = computeParamsHash(params);
    if (record.paramsHash !== currentHash) {
      return {
        valid: false,
        reasonCode: 'APPROVAL_PARAMETER_MISMATCH',
        message: 'Request parameters do not match the parameters that were approved by the user.',
      };
    }

    if (consume) {
      record.status = 'consumed';
      record.consumedAt = currentTime;
    }

    return {
      valid: true,
      reasonCode: 'APPROVAL_VALID',
      record: structuredClone(record),
    };
  }

  /**
   * Cancel a pending confirmation token.
   *
   * @param {string} confirmationId
   * @param {string} [userId]
   * @returns {boolean}
   */
  cancelApproval(confirmationId, userId) {
    const record = this.records.get(confirmationId);
    if (!record || record.status !== 'pending') return false;
    if (userId && record.userId !== userId) return false;
    record.status = 'cancelled';
    record.cancelledAt = this.now();
    return true;
  }

  /**
   * Retrieve a confirmation record by ID.
   *
   * @param {string} confirmationId
   * @returns {Object|null}
   */
  getRecord(confirmationId) {
    const record = this.records.get(confirmationId);
    return record ? structuredClone(record) : null;
  }

  _buildConfirmationPrompt(toolDef, params) {
    const targetSummary = Object.entries(params || {})
      .slice(0, 4)
      .map(([k, v]) => `${k}=${typeof v === 'string' ? `"${v.slice(0, 80)}"` : JSON.stringify(v)}`)
      .join(', ');
    return `Confirm ${toolDef.permissionLevel} operation '${toolDef.name}'${targetSummary ? ` (${targetSummary})` : ''}: ${toolDef.description}`;
  }
}
