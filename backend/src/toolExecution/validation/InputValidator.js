/**
 * @module toolExecution/validation/InputValidator
 * @description Validates tool input parameters (supporting both positional and
 * named parameters), enforces strict schema rules, rejects unknown properties,
 * and performs domain-specific security parameter checks before any handler runs.
 */

import { SchemaValidator, isPlainObject, validateWindowsPath } from './SchemaValidator.js';
import { InvalidParamsError, SchemaValidationError } from '../errors/ToolErrors.js';

export class InputValidator {
  /**
   * Normalize positional (`Array`) or named (`Object`) JSON-RPC parameters into a
   * plain object prior to schema validation.
   *
   * @param {*} rawParams - Raw `params` from the JSON-RPC request (`undefined`, `Object`, or `Array`).
   * @param {import('../registry/ToolDefinition.js').ToolDefinition} toolDef - Tool definition.
   * @returns {Object}
   */
  static normalizeParams(rawParams, toolDef) {
    if (rawParams === undefined) {
      return {};
    }
    if (Array.isArray(rawParams)) {
      const order = toolDef?.positionalParams || toolDef?.getParameterNames?.() || [];
      if (rawParams.length > order.length) {
        throw new InvalidParamsError(
          `Tool '${toolDef?.name || 'unknown'}' accepts at most ${order.length} positional parameter(s), received ${rawParams.length}.`,
          {
            details: {
              expectedMaxPositional: order.length,
              receivedPositional: rawParams.length,
            },
          },
        );
      }
      const mapped = {};
      for (let i = 0; i < rawParams.length; i++) {
        if (rawParams[i] !== undefined) {
          mapped[order[i]] = rawParams[i];
        }
      }
      return mapped;
    }
    if (!isPlainObject(rawParams)) {
      throw new InvalidParamsError('JSON-RPC params must be a structured object or array.');
    }
    return rawParams;
  }

  /**
   * Strictly validate tool input parameters against the tool's compiled input schema
   * and domain-level security constraints.
   *
   * @param {import('../registry/ToolDefinition.js').ToolDefinition} toolDef
   * @param {*} rawParams
   * @returns {Object} Validated and normalized parameters object.
   */
  static validateInput(toolDef, rawParams) {
    const normalized = InputValidator.normalizeParams(rawParams, toolDef);
    const compiledSchema =
      toolDef.compiledInputSchema || SchemaValidator.compile(toolDef.inputSchema, { strict: true });

    const validation = compiledSchema.safeParse(normalized);
    if (!validation.success) {
      const summary = validation.errors.map((e) => `${e.field}: ${e.message}`).join('; ');
      throw new SchemaValidationError(
        validation.errors,
        `Input validation failed for '${toolDef.name}': ${summary}`,
      );
    }

    const data = validation.data || {};

    // Domain-level security checks on validated parameters
    const domainErrors = InputValidator._validateDomainConstraints(toolDef.name, data);
    if (domainErrors.length > 0) {
      const summary = domainErrors.map((e) => `${e.field}: ${e.message}`).join('; ');
      throw new SchemaValidationError(
        domainErrors,
        `Security parameter validation failed for '${toolDef.name}': ${summary}`,
      );
    }

    return data;
  }

  /**
   * Backwards-compatible static helper matching `frontend/tools/InputValidator.js`.
   *
   * @param {Object} schema
   * @param {Object} params
   * @returns {{ valid: boolean, errors?: Array<{field: string, message: string}> }}
   */
  static validate(schema, params) {
    const res = SchemaValidator.validate(schema, params, { strict: true });
    return res.valid ? { valid: true } : { valid: false, errors: res.errors };
  }

  /**
   * Validate a Windows path string.
   *
   * @param {string} p
   * @returns {{ valid: boolean, error?: string }}
   */
  static validatePath(p) {
    return validateWindowsPath(p, { allowUnc: true });
  }

  /**
   * Perform domain-specific parameter checks (service names, hostnames, ports, PIDs, registry keys).
   *
   * @param {string} toolName
   * @param {Object} params
   * @returns {Array<{field: string, code: string, message: string}>}
   * @private
   */
  static _validateDomainConstraints(toolName, params) {
    const errors = [];

    if (
      (toolName.startsWith('services.') || toolName.startsWith('windows.service.')) &&
      params.name !== undefined
    ) {
      if (typeof params.name !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(params.name)) {
        errors.push({
          field: 'name',
          code: 'INVALID_SERVICE_NAME',
          message: 'Service name contains invalid characters',
        });
      }
    }

    if (toolName.startsWith('network.')) {
      for (const key of ['host', 'hostname']) {
        if (
          params[key] !== undefined &&
          (typeof params[key] !== 'string' || !/^[A-Za-z0-9.:%[\]_-]{1,253}$/.test(params[key]))
        ) {
          errors.push({
            field: key,
            code: 'INVALID_HOST',
            message: `${key} must be a valid hostname or IP address`,
          });
        }
      }
      for (const key of ['port', 'maxHops']) {
        if (params[key] !== undefined) {
          const max = key === 'port' ? 65535 : 30;
          if (!Number.isInteger(params[key]) || params[key] < 1 || params[key] > max) {
            errors.push({
              field: key,
              code: 'OUT_OF_RANGE',
              message: `${key} must be an integer between 1 and ${max}`,
            });
          }
        }
      }
    }

    if (toolName.startsWith('process.')) {
      if (params.pid !== undefined && (!Number.isSafeInteger(params.pid) || params.pid < 1)) {
        errors.push({
          field: 'pid',
          code: 'INVALID_PID',
          message: 'pid must be a positive integer',
        });
      }
    }

    if (toolName.startsWith('registry.')) {
      for (const [k, v] of Object.entries(params)) {
        if (typeof v === 'string' && /[;&|`$\r\n\0]/.test(v)) {
          errors.push({
            field: k,
            code: 'INJECTION_DETECTED',
            message: `${k} contains disallowed shell metacharacters`,
          });
        }
      }
    }

    return errors;
  }
}
