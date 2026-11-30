/**
 * @module toolExecution/registry/ToolRegistry
 * @description Centralized, dynamic Tool Registry supporting O(1) lookup,
 * dynamic registration/unregistration, duplicate tool prevention, startup
 * validation, metadata retrieval, and LLM schema projection.
 */

import { ToolDefinition, PERMISSION_LEVELS } from './ToolDefinition.js';
import { ToolExecutionBaseError } from '../errors/ToolErrors.js';
import { TOOL_ERROR_CODES } from '../errors/RpcErrors.js';

export class DynamicToolRegistry {
  #tools = new Map();

  /**
   * @param {Array<Object|ToolDefinition>} [initialDefinitions=[]]
   */
  constructor(initialDefinitions = []) {
    for (const def of initialDefinitions) {
      this.register(def);
    }
  }

  /**
   * Register a new tool in the registry.
   * Throws DUPLICATE_TOOL if a tool with the same name is already registered.
   *
   * @param {Object|ToolDefinition} definition
   * @returns {ToolDefinition}
   */
  register(definition) {
    const toolDef =
      definition instanceof ToolDefinition ? definition : new ToolDefinition(definition);

    if (this.#tools.has(toolDef.name)) {
      throw new ToolExecutionBaseError(
        TOOL_ERROR_CODES.DUPLICATE_TOOL,
        `Duplicate tool registration rejected: '${toolDef.name}' is already registered.`,
        { details: { tool: toolDef.name } },
      );
    }

    this.#tools.set(toolDef.name, toolDef);
    return toolDef;
  }

  /**
   * Unregister an existing tool by name.
   *
   * @param {string} name
   * @returns {boolean} True if removed, false if not found.
   */
  unregister(name) {
    return this.#tools.delete(name);
  }

  /**
   * Retrieve a ToolDefinition by exact name in O(1) time.
   *
   * @param {string} name
   * @returns {ToolDefinition|undefined}
   */
  get(name) {
    return this.#tools.get(name);
  }

  /**
   * Check whether a tool name is registered.
   *
   * @param {string} name
   * @returns {boolean}
   */
  has(name) {
    return this.#tools.has(name);
  }

  /**
   * Enable a registered tool.
   *
   * @param {string} name
   * @returns {boolean}
   */
  enable(name) {
    const tool = this.#tools.get(name);
    if (!tool) return false;
    tool.enabled = true;
    return true;
  }

  /**
   * Disable a registered tool without removing its definition.
   *
   * @param {string} name
   * @returns {boolean}
   */
  disable(name) {
    const tool = this.#tools.get(name);
    if (!tool) return false;
    tool.enabled = false;
    return true;
  }

  /**
   * Check whether a tool is registered and enabled.
   *
   * @param {string} name
   * @returns {boolean}
   */
  isEnabled(name) {
    const tool = this.#tools.get(name);
    return Boolean(tool && tool.enabled && tool.transport !== 'BLOCKED');
  }

  /**
   * List all registered ToolDefinitions.
   *
   * @param {Object} [options]
   * @param {boolean} [options.enabledOnly=false]
   * @returns {ToolDefinition[]}
   */
  list({ enabledOnly = false } = {}) {
    const all = [...this.#tools.values()];
    return enabledOnly ? all.filter((t) => t.enabled) : all;
  }

  /**
   * Retrieve serializable metadata for a single tool.
   *
   * @param {string} name
   * @returns {Object|null}
   */
  getMetadata(name) {
    const tool = this.#tools.get(name);
    return tool ? tool.toMetadata() : null;
  }

  /**
   * Retrieve serializable metadata for all matching tools.
   *
   * @param {Object} [options]
   * @param {boolean} [options.enabledOnly=false]
   * @returns {Object[]}
   */
  listMetadata({ enabledOnly = false } = {}) {
    return this.list({ enabledOnly }).map((t) => t.toMetadata());
  }

  /**
   * Retrieve tool schemas formatted for LLM tool selection (Ollama / Qwen format).
   * Never exposes CRITICAL or disabled tools to the LLM.
   *
   * @param {Object} [options]
   * @param {string} [options.category]
   * @param {string[]} [options.allowedLevels]
   * @returns {Object[]}
   */
  getSchemasForLLM({ category, allowedLevels } = {}) {
    return this.list({ enabledOnly: true })
      .filter((t) => {
        if (t.permissionLevel === PERMISSION_LEVELS.CRITICAL || t.transport === 'BLOCKED') {
          return false;
        }
        if (category && t.executionCategory !== category) {
          return false;
        }
        if (Array.isArray(allowedLevels) && !allowedLevels.includes(t.permissionLevel)) {
          return false;
        }
        return true;
      })
      .map((t) => t.toLLMToolSchema());
  }

  /**
   * Validate the entire registry at startup to ensure every registered tool
   * has a valid handler, compiled input/output schema, permission level, and timeout.
   *
   * @returns {{ valid: boolean, toolCount: number, categories: string[], errors: string[] }}
   */
  validateRegistry() {
    const errors = [];
    const categories = new Set();

    for (const [name, tool] of this.#tools.entries()) {
      if (!(tool instanceof ToolDefinition)) {
        errors.push(`Tool '${name}' is not a valid ToolDefinition instance.`);
        continue;
      }
      if (typeof tool.handler !== 'function') {
        errors.push(`Tool '${name}' is missing an executable handler.`);
      }
      if (!tool.compiledInputSchema || !tool.compiledOutputSchema) {
        errors.push(`Tool '${name}' is missing precompiled input/output schemas.`);
      }
      if (!Object.values(PERMISSION_LEVELS).includes(tool.permissionLevel)) {
        errors.push(`Tool '${name}' has invalid permissionLevel '${tool.permissionLevel}'.`);
      }
      if (!Number.isInteger(tool.timeout) || tool.timeout < 1) {
        errors.push(`Tool '${name}' has invalid timeout '${tool.timeout}'.`);
      }
      categories.add(tool.executionCategory);
    }

    if (errors.length > 0) {
      throw new Error(`ToolRegistry startup validation failed: ${errors.join('; ')}`);
    }

    return {
      valid: true,
      toolCount: this.#tools.size,
      categories: [...categories].sort(),
      errors: [],
    };
  }

  get size() {
    return this.#tools.size;
  }
}

export { DynamicToolRegistry as ToolRegistry };
