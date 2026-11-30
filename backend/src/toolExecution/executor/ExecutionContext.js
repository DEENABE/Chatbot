/**
 * @module toolExecution/executor/ExecutionContext
 * @description AsyncLocalStorage execution context carrying correlationId,
 * requestId, caller identity, permission scope, and cancellation signal.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';

export const rpcExecutionContext = new AsyncLocalStorage();

/**
 * Create a normalized execution context object.
 *
 * @param {Object} [raw={}]
 * @returns {Object}
 */
export function createExecutionContext(raw = {}) {
  const correlationId = raw.correlationId || raw.requestId || crypto.randomUUID();
  return {
    correlationId,
    requestId: raw.requestId ?? correlationId,
    idempotencyKey: raw.idempotencyKey || null,
    userId: raw.userId || raw.scope || 'local-user',
    scope: raw.scope || (raw.userId ? `backend:${raw.userId}` : 'backend:local'),
    taskId: raw.taskId || correlationId,
    authenticated: raw.authenticated !== undefined ? Boolean(raw.authenticated) : true,
    origin: raw.origin || 'model',
    modelRoute: raw.modelRoute || 'windows',
    transport: raw.transport || 'JSON_RPC',
    humanApproved: Boolean(raw.humanApproved),
    llmSelfApproval: Boolean(raw.llmSelfApproval),
    confirmationId: raw.confirmationId || null,
    maxPermissionLevel: raw.maxPermissionLevel || null,
    mcpMaxPermissionLevel: raw.mcpMaxPermissionLevel || null,
    signal: raw.signal || null,
    startedAt: Date.now(),
  };
}

/**
 * Retrieve the active execution context from AsyncLocalStorage.
 *
 * @returns {Object|undefined}
 */
export function getActiveExecutionContext() {
  return rpcExecutionContext.getStore();
}
