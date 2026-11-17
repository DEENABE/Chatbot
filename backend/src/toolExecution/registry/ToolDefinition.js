/**
 * @module toolExecution/registry/ToolDefinition
 * @description Defines the canonical ToolDefinition model with precompiled
 * input/output schemas, permission level normalization, retry policy, and
 * LLM/MCP schema projection.
 */

import { SchemaValidator, ZodType, z } from '../validation/SchemaValidator.js';

export const PERMISSION_LEVELS = Object.freeze({
  READ: 'READ',
  SAFE: 'SAFE',
  WRITE: 'WRITE',
  MODIFY: 'MODIFY',
  DANGEROUS: 'DANGEROUS',
  CRITICAL: 'CRITICAL',
  // Legacy compatibility alias
  SAFE_WRITE: 'SAFE_WRITE',
});

export const PERMISSION_RANK = Object.freeze({
  READ: 1,
  SAFE: 2,
  SAFE_WRITE: 3,
  WRITE: 3,
  MODIFY: 4,
  DANGEROUS: 5,
  CRITICAL: 6,
});

const TOOL_NAME_REGEX = /^[A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z_][A-Za-z0-9_-]*)+$/;

/**
 * Normalize legacy `SAFE_WRITE` or standard permission level into canonical level.
 *
 * @param {string} level
 * @returns {string}
 */
export function normalizePermissionLevel(level) {
  if (!level || typeof level !== 'string') return null;
  const upper = level.toUpperCase();
  if (upper === 'SAFE_WRITE') return PERMISSION_LEVELS.WRITE;
  return Object.hasOwn(PERMISSION_RANK, upper) ? upper : null;
}

/**
 * Map a canonical permission level back to the legacy 4-tier RISK constant
 * (`READ`, `SAFE_WRITE`, `DANGEROUS`, `CRITICAL`) for backward compatibility.
 *
 * @param {string} permissionLevel
 * @param {string} [explicitRisk]
 * @returns {string}
 */
export function toLegacyRisk(permissionLevel, explicitRisk) {
  if (explicitRisk && ['READ', 'SAFE_WRITE', 'DANGEROUS', 'CRITICAL'].includes(explicitRisk)) {
    return explicitRisk;
  }
  switch (permissionLevel) {
    case PERMISSION_LEVELS.READ:
      return 'READ';
    case PERMISSION_LEVELS.SAFE:
    case PERMISSION_LEVELS.WRITE:
    case PERMISSION_LEVELS.SAFE_WRITE:
      return 'SAFE_WRITE';
    case PERMISSION_LEVELS.MODIFY:
    case PERMISSION_LEVELS.DANGEROUS:
      return 'DANGEROUS';
    case PERMISSION_LEVELS.CRITICAL:
    default:
      return 'CRITICAL';
  }
}

export class ToolDefinition {
  /**
   * @param {Object} spec
   * @param {string} spec.name - Dot-separated tool name (e.g. 'app.open', 'windows.service.status').
   * @param {string} spec.description - Human and LLM readable description.
   * @param {Function} spec.handler - Async function `(params, context) => Promise<*>`.
   * @param {Object|ZodType} [spec.inputSchema] - Strict input parameter schema.
   * @param {Object|ZodType} [spec.parameterSchema] - Alias for inputSchema.
   * @param {Object|ZodType} [spec.outputSchema] - Output validation schema.
   * @param {string} [spec.permissionLevel] - READ | SAFE | WRITE | MODIFY | DANGEROUS | CRITICAL.
   * @param {string} [spec.risk] - Legacy alias for permissionLevel.
   * @param {number} [spec.timeout=30000] - Execution timeout in milliseconds.
   * @param {Object} [spec.retryPolicy] - Retry configuration.
   * @param {boolean} [spec.confirmationRequired] - Whether human confirmation is required.
   * @param {string} [spec.executionCategory] - Logical category (e.g. 'app', 'file', 'process').
   * @param {boolean} [spec.enabled=true] - Whether the tool is active and callable.
   * @param {string[]} [spec.positionalParams] - Parameter order for positional JSON-RPC params.
   * @param {boolean} [spec.idempotent] - Whether repeated execution with same args is safe.
   * @param {string[]} [spec.allowedScopes] - Allowed caller scopes ('backend', 'renderer', 'mcp').
   * @param {string} [spec.transport='TOOL_ENGINE'] - Transport classification.
   * @param {boolean} [spec.mcpExposed] - Whether exposed to MCP clients.
   */
  constructor(spec) {
    if (!spec || typeof spec !== 'object') {
      throw new Error('ToolDefinition requires a specification object.');
    }
    if (typeof spec.name !== 'string' || !TOOL_NAME_REGEX.test(spec.name)) {
      throw new Error(
        `Invalid tool name '${spec?.name}'. Expected dot-separated identifier (e.g. 'app.open').`,
      );
    }
    if (typeof spec.description !== 'string' || !spec.description.trim()) {
      throw new Error(`Tool '${spec.name}' requires a non-empty description.`);
    }
    if (typeof spec.handler !== 'function') {
      throw new Error(`Tool '${spec.name}' requires an executable handler function.`);
    }

    const rawLevel = spec.permissionLevel || spec.risk;
    const canonicalLevel = normalizePermissionLevel(rawLevel);
    if (!canonicalLevel) {
      throw new Error(
        `Tool '${spec.name}' has invalid permissionLevel '${rawLevel}'. Must be READ, SAFE, WRITE, MODIFY, DANGEROUS, or CRITICAL.`,
      );
    }

    const timeout = spec.timeout ?? 30000;
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 3600000) {
      throw new Error(`Tool '${spec.name}' requires a positive integer timeout (1..3600000 ms).`);
    }

    this.name = spec.name;
    this.description = spec.description.trim();
    this.handler = spec.handler;
    this.permissionLevel = canonicalLevel;
    this.risk = toLegacyRisk(canonicalLevel, spec.risk);
    this.timeout = timeout;
    this.executionCategory =
      typeof spec.executionCategory === 'string' && spec.executionCategory.trim()
        ? spec.executionCategory.trim()
        : spec.name.split('.').slice(0, -1).join('.');
    this.enabled = spec.enabled !== undefined ? Boolean(spec.enabled) : true;

    const isDestructiveLevel = [
      PERMISSION_LEVELS.DANGEROUS,
      PERMISSION_LEVELS.CRITICAL,
    ].includes(canonicalLevel);

    this.confirmationRequired =
      spec.confirmationRequired !== undefined
        ? Boolean(spec.confirmationRequired)
        : spec.requiresApproval !== undefined
          ? Boolean(spec.requiresApproval)
          : isDestructiveLevel;
    this.requiresApproval = this.confirmationRequired;

    this.idempotent =
      spec.idempotent !== undefined
        ? Boolean(spec.idempotent)
        : [PERMISSION_LEVELS.READ, PERMISSION_LEVELS.SAFE].includes(canonicalLevel);

    const rawRetry = spec.retryPolicy || {};
    // Destructive or non-idempotent tools must NEVER auto-retry
    const maxRetries =
      !this.idempotent || isDestructiveLevel
        ? 0
        : Number.isInteger(rawRetry.maxRetries) && rawRetry.maxRetries >= 0
          ? Math.min(rawRetry.maxRetries, 5)
          : 0;

    this.retryPolicy = Object.freeze({
      maxRetries,
      backoffMs:
        Number.isInteger(rawRetry.backoffMs) && rawRetry.backoffMs >= 0
          ? rawRetry.backoffMs
          : 100,
      allowDestructiveRetry: false,
    });

    this.inputSchema = spec.inputSchema || spec.parameterSchema || {};
    this.parameterSchema = this.inputSchema;
    this.outputSchema = spec.outputSchema || z.any();

    // Precompile and cache input/output schemas at registration time for O(1) dispatch
    this.compiledInputSchema = SchemaValidator.compile(this.inputSchema, { strict: true });
    this.compiledOutputSchema = SchemaValidator.compile(this.outputSchema, { strict: false });
    this.jsonInputSchema = this.compiledInputSchema.toJSONSchema();
    this.jsonOutputSchema = this.compiledOutputSchema.toJSONSchema();

    this.positionalParams = Object.freeze(
      Array.isArray(spec.positionalParams)
        ? [...spec.positionalParams]
        : Object.keys(this.jsonInputSchema.properties || {}),
    );

    this.allowedScopes = Object.freeze(
      Array.isArray(spec.allowedScopes)
        ? [...spec.allowedScopes]
        : ['backend', 'renderer', 'operator'],
    );
    this.transport =
      spec.transport ||
      (canonicalLevel === PERMISSION_LEVELS.CRITICAL ? 'BLOCKED' : 'TOOL_ENGINE');
    this.verificationRequired =
      spec.verificationRequired !== undefined
        ? Boolean(spec.verificationRequired)
        : canonicalLevel !== PERMISSION_LEVELS.READ;
    this.mcpExposed =
      spec.mcpExposed !== undefined
        ? Boolean(spec.mcpExposed)
        : canonicalLevel === PERMISSION_LEVELS.READ;
    this.serverId = spec.serverId || null;
  }

  getParameterNames() {
    return this.positionalParams;
  }

  toMetadata() {
    return {
      name: this.name,
      description: this.description,
      executionCategory: this.executionCategory,
      permissionLevel: this.permissionLevel,
      risk: this.risk,
      timeout: this.timeout,
      retryPolicy: this.retryPolicy,
      confirmationRequired: this.confirmationRequired,
      idempotent: this.idempotent,
      enabled: this.enabled,
      positionalParams: this.positionalParams,
      inputSchema: this.jsonInputSchema,
      outputSchema: this.jsonOutputSchema,
      mcpExposed: this.mcpExposed,
      serverId: this.serverId,
    };
  }

  toLLMToolSchema() {
    return {
      type: 'function',
      function: {
        name: this.name,
        description: `${this.description} [Permission: ${this.permissionLevel}${this.confirmationRequired ? ', Requires Confirmation' : ''}]`,
        parameters: this.jsonInputSchema,
      },
      metadata: {
        name: this.name,
        executionCategory: this.executionCategory,
        permissionLevel: this.permissionLevel,
        confirmationRequired: this.confirmationRequired,
        requiredParameters: this.jsonInputSchema.required || [],
      },
    };
  }
}
