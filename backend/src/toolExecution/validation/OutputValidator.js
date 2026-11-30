/**
 * @module toolExecution/validation/OutputValidator
 * @description Validates tool handler execution outputs against the tool's
 * declared outputSchema and normalizes the execution result.
 */

import { SchemaValidator, ZodType, isPlainObject } from './SchemaValidator.js';
import { OutputValidationError } from '../errors/ToolErrors.js';

export class OutputValidator {
  /**
   * Validate a handler's raw output against the tool's outputSchema.
   *
   * @param {import('../registry/ToolDefinition.js').ToolDefinition} toolDef
   * @param {*} rawOutput
   * @returns {*} Validated output
   */
  static validateOutput(toolDef, rawOutput) {
    if (!toolDef?.outputSchema) {
      return rawOutput;
    }

    // If the tool returned a pending confirmation or app choice envelope from an underlying service,
    // allow the control envelope through without failing output schema validation.
    if (
      isPlainObject(rawOutput) &&
      (rawOutput.needsConfirmation === true || rawOutput.needsAppChoice === true)
    ) {
      return rawOutput;
    }

    const compiled =
      toolDef.compiledOutputSchema ||
      (toolDef.outputSchema instanceof ZodType
        ? toolDef.outputSchema
        : SchemaValidator.compile(toolDef.outputSchema, { strict: false }));

    const result = compiled.safeParse(rawOutput, 'output');
    if (!result.success) {
      throw new OutputValidationError(toolDef.name, result.errors);
    }

    return result.data;
  }

  /**
   * Normalize a validated tool output into a consistent structured result object.
   *
   * @param {import('../registry/ToolDefinition.js').ToolDefinition} toolDef
   * @param {*} validatedOutput
   * @param {Object} [meta]
   * @param {string} [meta.correlationId]
   * @param {number} [meta.durationMs]
   * @returns {Object}
   */
  static normalizeResult(toolDef, validatedOutput, meta = {}) {
    if (isPlainObject(validatedOutput) && Object.hasOwn(validatedOutput, 'success')) {
      return {
        ...validatedOutput,
        tool: toolDef.name,
        category: toolDef.executionCategory,
        ...(meta.correlationId ? { correlationId: meta.correlationId } : {}),
        ...(Number.isFinite(meta.durationMs) ? { durationMs: meta.durationMs } : {}),
      };
    }

    return {
      success: true,
      tool: toolDef.name,
      category: toolDef.executionCategory,
      data: validatedOutput,
      ...(meta.correlationId ? { correlationId: meta.correlationId } : {}),
      ...(Number.isFinite(meta.durationMs) ? { durationMs: meta.durationMs } : {}),
    };
  }
}
