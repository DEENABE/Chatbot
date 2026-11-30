/**
 * @module orchestrator/AgentExecutor
 * @description Executes a single plan step by calling the ToolEngine via the
 * ToolEngineBridge. Returns the raw ToolResponse.
 *
 * SECURITY CONTRACT:
 * - This module NEVER calls child_process, powershell, spawn, or exec directly.
 * - All execution goes through ToolEngineBridge → Electron ToolEngineRouter.
 * - dangerGuard, ConfirmationGate, and InputValidator all remain active.
 * - This module validates the plan step against the Milestone 1 manifest
 *   (ALLOWED_ACTIONS) before forwarding, providing a second independent check.
 */

import { randomUUID } from 'node:crypto';
import { callTool } from './ToolEngineBridge.js';
import { validateCapability } from './CapabilityContracts.js';
import { ALLOWED_ACTIONS } from './OrchestratorPlanner.js';
import { validateRepair } from './WindowsRepairContract.js';
import { getDefaultToolExecutionSystem } from '../toolExecution/index.js';

export function toolRequestForStep(step) {
  return {
    tool: step.confirmationId ? '_system' : step.tool,
    action: step.confirmationId ? 'confirm' : step.action,
    params: step.confirmationId ? { confirmationId: step.confirmationId } : (step.params ?? {}),
    toolCallId: step.toolCallId,
    requestId: step.requestId,
    idempotencyKey: step.idempotencyKey,
  };
}

export function jsonRpcRequestForStep(step) {
  const method = step.method || `${step.tool}.${step.action}`;
  return {
    jsonrpc: '2.0',
    id: step.requestId || step.toolCallId || randomUUID(),
    method,
    params: step.params ?? {},
    ...(step.confirmationId || step.idempotencyKey
      ? {
          meta: {
            ...(step.confirmationId ? { confirmationId: step.confirmationId } : {}),
            ...(step.idempotencyKey ? { idempotencyKey: step.idempotencyKey } : {}),
          },
        }
      : {}),
  };
}

// Build a fast lookup: "tool.action" → AllowedAction
const ALLOWED_LOOKUP = new Map(ALLOWED_ACTIONS.map((a) => [`${a.tool}.${a.action}`, a]));

/**
 * Execute a single plan step.
 *
 * @param {import('./AgentState.js').PlanStep} step
 * @returns {Promise<import('./ToolEngineBridge.js').ToolResponse>}
 */
export async function executeStep(step, { signal, ownerId, admission } = {}) {
  const { tool, action, params } = step;
  if (tool === 'windowsRepair') {
    const invalid = validateRepair(action, params);
    if (invalid || admission?.taskType !== 'windows_repair_print_spooler_start')
      return {
        success: false,
        error: {
          code: 'REPAIR_ADMISSION_REQUIRED',
          message: invalid || 'Typed repair session required.',
        },
      };
    return callTool(
      { ...toolRequestForStep(step), admission },
      { signal, ownerId, humanApproved: !!step.confirmationId },
    );
  }

  // Independent security check: ensure this tool/action is in the allowed manifest.
  // The LLM plan has already been validated by OrchestratorPlanner, but a second
  // check here means even a bug in the planner cannot result in arbitrary tool calls.
  const key = `${tool}.${action}`;
  if (!ALLOWED_LOOKUP.has(key)) {
    return {
      success: false,
      error: {
        code: 'TOOL_NOT_ALLOWED',
        message:
          `Tool action '${key}' is not in the Milestone 1 allowed manifest. ` +
          `Execution blocked by AgentExecutor security check.`,
      },
    };
  }

  const invalid = validateCapability(tool, action, params ?? {});
  if (invalid)
    return {
      success: false,
      error: { code: 'VALIDATION_ERROR', message: invalid },
    };
  return callTool(
    { ...toolRequestForStep(step), admission },
    { signal, ownerId, humanApproved: !!step.confirmationId },
  );
}

/**
 * Execute a structured LLM tool call or plan step via the JSON-RPC 2.0 Dispatcher
 * and normalize the JSON-RPC response into an Orchestrator observation envelope.
 *
 * @param {Object} step
 * @param {Object} [options={}]
 * @returns {Promise<Object>}
 */
export async function executeRpcStep(
  step,
  { signal, ownerId, humanApproved = false, dispatcher = null, modelRoute = 'windows' } = {},
) {
  const rpcDispatcher = dispatcher || getDefaultToolExecutionSystem().dispatcher;
  const rpcRequest = step?.jsonrpc === '2.0' ? step : jsonRpcRequestForStep(step);

  const rpcResponse = await rpcDispatcher.dispatch(rpcRequest, {
    userId: ownerId || 'local-user',
    scope: `backend:${ownerId || 'local-user'}`,
    taskId: step?.taskId || String(rpcRequest.id),
    origin: 'model',
    modelRoute,
    humanApproved: humanApproved || Boolean(step?.confirmationId),
    confirmationId: step?.confirmationId || rpcRequest.meta?.confirmationId || null,
    idempotencyKey: step?.idempotencyKey || rpcRequest.meta?.idempotencyKey || null,
    signal,
  });

  if (rpcResponse === null) {
    return { success: true, notification: true, data: null };
  }

  if (rpcResponse.error) {
    const errData = rpcResponse.error.data || {};
    if (errData.code === 'CONFIRMATION_REQUIRED' || errData.details?.needsConfirmation) {
      return {
        success: true,
        needsConfirmation: true,
        confirmationId: errData.details?.confirmationId || null,
        expiresAt: errData.details?.expiresAt || null,
        message: rpcResponse.error.message,
        rpcResponse,
      };
    }
    return {
      success: false,
      error: {
        code: errData.code || rpcResponse.error.errorCode || 'TOOL_EXECUTION_FAILED',
        rpcCode: rpcResponse.error.code,
        message: rpcResponse.error.message,
        details: errData.details || null,
      },
      rpcResponse,
    };
  }

  return {
    ...(typeof rpcResponse.result === 'object' && rpcResponse.result !== null
      ? rpcResponse.result
      : { success: true, data: rpcResponse.result }),
    rpcResponse,
  };
}
