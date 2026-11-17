/**
 * @module toolExecution/permissions/PermissionEngine
 * @description Centralized Permission Engine enforcing the 6-tier permission model
 * (READ, SAFE, WRITE, MODIFY, DANGEROUS, CRITICAL), anti-escalation checks,
 * path restrictions, confirmation gating, and decision logging.
 */

import { PERMISSION_LEVELS, PERMISSION_RANK } from '../registry/ToolDefinition.js';
import { PolicyManager } from './PolicyManager.js';
import { ApprovalManager } from './ApprovalManager.js';
import {
  PermissionDeniedError,
  ConfirmationRequiredError,
  MethodNotFoundError,
  ToolNotAvailableError,
} from '../errors/ToolErrors.js';
import { TOOL_ERROR_CODES } from '../errors/RpcErrors.js';

export class PermissionEngine {
  /**
   * @param {Object} [options={}]
   * @param {import('../registry/ToolRegistry.js').DynamicToolRegistry} options.registry
   * @param {PolicyManager} [options.policyManager]
   * @param {ApprovalManager} [options.approvalManager]
   * @param {import('../monitoring/ExecutionLogger.js').ExecutionLogger} [options.logger]
   */
  constructor({ registry, policyManager, approvalManager, logger } = {}) {
    this.registry = registry;
    this.policy = policyManager || new PolicyManager();
    this.approvals = approvalManager || new ApprovalManager();
    this.logger = logger || null;
  }

  /**
   * Evaluate whether a tool invocation is permitted under the central security policy.
   * Never throws; returns a structured decision object `{ decision: 'ALLOW' | 'CONFIRM' | 'DENY', ... }`.
   *
   * @param {string} toolName
   * @param {Object} params - Validated parameters.
   * @param {Object} [context={}] - Caller execution context.
   * @returns {Object} Decision record.
   */
  evaluate(toolName, params = {}, context = {}) {
    // 1. Default unknown tools to denied
    const toolDef = this.registry?.get(toolName);
    if (!toolDef) {
      return this._recordDecision(toolName, params, context, {
        decision: 'DENY',
        permissionLevel: null,
        reasonCode: TOOL_ERROR_CODES.METHOD_NOT_FOUND,
        message: `Unknown tool '${toolName}': unregistered tools are denied by default.`,
      });
    }

    // 2. Check enabled status & transport block
    if (!toolDef.enabled) {
      return this._recordDecision(toolName, params, context, {
        decision: 'DENY',
        permissionLevel: toolDef.permissionLevel,
        reasonCode: TOOL_ERROR_CODES.TOOL_NOT_AVAILABLE,
        message: `Tool '${toolName}' is currently disabled.`,
      });
    }

    // 3. CRITICAL operations are always blocked from automated/LLM execution
    if (
      toolDef.permissionLevel === PERMISSION_LEVELS.CRITICAL ||
      toolDef.transport === 'BLOCKED'
    ) {
      return this._recordDecision(toolName, params, context, {
        decision: 'DENY',
        permissionLevel: PERMISSION_LEVELS.CRITICAL,
        reasonCode: 'CRITICAL_OPERATION_BLOCKED',
        message: `Tool '${toolName}' is classified as CRITICAL and is blocked by security policy.`,
      });
    }

    // 4. Prevent unauthorized permission escalation
    const escalationCheck = this._checkPermissionEscalation(toolDef, params, context);
    if (!escalationCheck.allowed) {
      return this._recordDecision(toolName, params, context, {
        decision: 'DENY',
        permissionLevel: toolDef.permissionLevel,
        reasonCode: escalationCheck.reasonCode,
        message: escalationCheck.message,
      });
    }

    // 5. MCP transport restrictions (MCP tools must obey central permission policy and server ceiling)
    if (context.transport === 'MCP') {
      const maxMcpLevel = context.mcpMaxPermissionLevel || PERMISSION_LEVELS.READ;
      if (PERMISSION_RANK[toolDef.permissionLevel] > PERMISSION_RANK[maxMcpLevel]) {
        return this._recordDecision(toolName, params, context, {
          decision: 'DENY',
          permissionLevel: toolDef.permissionLevel,
          reasonCode: 'MCP_PERMISSION_DENIED',
          message: `MCP transport is restricted to '${maxMcpLevel}' operations; '${toolName}' requires '${toolDef.permissionLevel}'.`,
        });
      }
      if (!toolDef.mcpExposed && !toolName.startsWith('mcp.')) {
        return this._recordDecision(toolName, params, context, {
          decision: 'DENY',
          permissionLevel: toolDef.permissionLevel,
          reasonCode: 'MCP_TOOL_NOT_EXPOSED',
          message: `Tool '${toolName}' is not exposed over MCP.`,
        });
      }
    }

    // 6. Domain parameter and path restriction checks
    const paramPolicy = this.policy.checkParametersPolicy(toolDef, params);
    if (!paramPolicy.allowed) {
      return this._recordDecision(toolName, params, context, {
        decision: 'DENY',
        permissionLevel: toolDef.permissionLevel,
        reasonCode: paramPolicy.reasonCode || TOOL_ERROR_CODES.PERMISSION_DENIED,
        message: paramPolicy.message,
      });
    }

    // 7. Confirmation requirement evaluation
    if (this.policy.requiresConfirmation(toolDef)) {
      if (context.confirmationId) {
        const approval = this.approvals.verifyApproval(
          context.confirmationId,
          toolName,
          params,
          context,
          { consume: true },
        );
        if (!approval.valid) {
          return this._recordDecision(toolName, params, context, {
            decision: 'DENY',
            permissionLevel: toolDef.permissionLevel,
            reasonCode: approval.reasonCode,
            message: approval.message,
          });
        }
        return this._recordDecision(toolName, params, context, {
          decision: 'ALLOW',
          permissionLevel: toolDef.permissionLevel,
          reasonCode: 'APPROVED_BY_USER',
          confirmationId: context.confirmationId,
          message: 'Execution permitted via verified human confirmation.',
        });
      }

      // If no confirmationId supplied, issue a confirmation request (never allow LLM self-approval)
      if (context.humanApproved === true && !context.confirmationId) {
        return this._recordDecision(toolName, params, context, {
          decision: 'DENY',
          permissionLevel: toolDef.permissionLevel,
          reasonCode: TOOL_ERROR_CODES.PERMISSION_ESCALATION_DENIED,
          message:
            'Direct humanApproved flag without a bound confirmationId token is rejected to prevent permission escalation.',
        });
      }

      const confirmation = this.approvals.createConfirmationRequest(toolDef, params, context);
      return this._recordDecision(toolName, params, context, {
        decision: 'CONFIRM',
        permissionLevel: toolDef.permissionLevel,
        reasonCode: TOOL_ERROR_CODES.CONFIRMATION_REQUIRED,
        confirmation,
        message: confirmation.message,
      });
    }

    // 8. Allowed without interactive confirmation (READ, SAFE, WRITE, non-destructive MODIFY)
    return this._recordDecision(toolName, params, context, {
      decision: 'ALLOW',
      permissionLevel: toolDef.permissionLevel,
      reasonCode: 'POLICY_ALLOWED',
      message: 'Permitted by central policy.',
    });
  }

  /**
   * Enforce permission decision — throws standardized typed errors on DENY or CONFIRM.
   *
   * @param {string} toolName
   * @param {Object} params
   * @param {Object} [context={}]
   * @returns {Object} Decision object when ALLOW.
   */
  enforce(toolName, params = {}, context = {}) {
    const decision = this.evaluate(toolName, params, context);

    if (decision.decision === 'DENY') {
      if (decision.reasonCode === TOOL_ERROR_CODES.METHOD_NOT_FOUND) {
        throw new MethodNotFoundError(toolName, { correlationId: context.correlationId });
      }
      if (decision.reasonCode === TOOL_ERROR_CODES.TOOL_NOT_AVAILABLE) {
        throw new ToolNotAvailableError(toolName, decision.message, {
          correlationId: context.correlationId,
        });
      }
      throw new PermissionDeniedError(decision.message, {
        reasonCode: decision.reasonCode,
        permissionLevel: decision.permissionLevel,
        correlationId: context.correlationId,
      });
    }

    if (decision.decision === 'CONFIRM') {
      throw new ConfirmationRequiredError(decision.confirmation, decision.message);
    }

    return decision;
  }

  /**
   * Check for unauthorized permission escalation attempts.
   *
   * @param {import('../registry/ToolDefinition.js').ToolDefinition} toolDef
   * @param {Object} params
   * @param {Object} context
   * @returns {{ allowed: boolean, reasonCode?: string, message?: string }}
   * @private
   */
  _checkPermissionEscalation(toolDef, params, context = {}) {
    // 1. Reject unauthenticated calls when authentication enforcement is active
    if (context.authenticated === false) {
      return {
        allowed: false,
        reasonCode: 'AUTH_CONTEXT_REQUIRED',
        message: 'Authenticated execution context is required to execute tools.',
      };
    }

    // 2. Reject model-origin calls on the non-tool 'general' route
    if (context.origin === 'model' && context.modelRoute && context.modelRoute !== 'windows') {
      return {
        allowed: false,
        reasonCode: 'MODEL_ROUTE_DENIED',
        message: `Model route '${context.modelRoute}' is not authorized to invoke system tools.`,
      };
    }

    // 3. Reject LLM attempts to self-approve or spoof operator privileges
    if (
      context.origin === 'model' &&
      (context.llmSelfApproval === true ||
        context.bypassPermission === true ||
        context.requestedPermissionOverride)
    ) {
      return {
        allowed: false,
        reasonCode: TOOL_ERROR_CODES.PERMISSION_ESCALATION_DENIED,
        message: 'LLM is not permitted to override permission levels or self-approve actions.',
      };
    }

    // 4. Enforce caller's maximum granted permission level ceiling
    if (context.maxPermissionLevel) {
      const callerMaxRank = PERMISSION_RANK[context.maxPermissionLevel];
      const toolRank = PERMISSION_RANK[toolDef.permissionLevel];
      if (!callerMaxRank || toolRank > callerMaxRank) {
        return {
          allowed: false,
          reasonCode: TOOL_ERROR_CODES.PERMISSION_ESCALATION_DENIED,
          message: `Caller permission ceiling '${context.maxPermissionLevel}' cannot execute '${toolDef.name}' (requires '${toolDef.permissionLevel}').`,
        };
      }
    }

    // 5. Enforce allowedScopes on the tool definition
    if (context.scope) {
      const scopePrefix = String(context.scope).split(':')[0];
      if (
        Array.isArray(toolDef.allowedScopes) &&
        toolDef.allowedScopes.length > 0 &&
        !toolDef.allowedScopes.includes(scopePrefix)
      ) {
        return {
          allowed: false,
          reasonCode: TOOL_ERROR_CODES.PERMISSION_ESCALATION_DENIED,
          message: `Caller scope '${scopePrefix}' is not in allowedScopes for '${toolDef.name}'.`,
        };
      }
    }

    return { allowed: true };
  }

  _recordDecision(toolName, params, context, outcome) {
    this.logger?.logPermissionDecision({
      correlationId: context?.correlationId || context?.requestId || null,
      userId: context?.userId || context?.scope || null,
      taskId: context?.taskId || null,
      origin: context?.origin || 'model',
      tool: toolName,
      permissionLevel: outcome.permissionLevel,
      decision: outcome.decision,
      reasonCode: outcome.reasonCode,
      confirmationId: outcome.confirmation?.confirmationId || outcome.confirmationId || null,
    });
    return outcome;
  }
}
