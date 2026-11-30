/**
 * @module toolExecution/registry/ToolDiscovery
 * @description Discovery and query engine over the DynamicToolRegistry for
 * intent-based tool filtering, category browsing, and LLM prompt injection.
 */

import { PERMISSION_LEVELS, PERMISSION_RANK } from './ToolDefinition.js';

export class ToolDiscovery {
  /**
   * @param {import('./ToolRegistry.js').DynamicToolRegistry} registry
   */
  constructor(registry) {
    this.registry = registry;
  }

  /**
   * Discover tools matching filter criteria.
   *
   * @param {Object} [criteria={}]
   * @param {string} [criteria.query] - Substring or keyword search across name/description/category.
   * @param {string} [criteria.category] - Exact executionCategory filter.
   * @param {string} [criteria.permissionLevel] - Exact permissionLevel filter.
   * @param {string} [criteria.maxPermissionLevel] - Maximum permission level allowed (inclusive).
   * @param {boolean} [criteria.enabledOnly=true] - Only return enabled tools.
   * @param {boolean} [criteria.mcpOnly=false] - Only return MCP-exposed tools.
   * @param {boolean} [criteria.excludeCritical=true] - Exclude CRITICAL operations.
   * @returns {import('./ToolDefinition.js').ToolDefinition[]}
   */
  discover({
    query,
    category,
    permissionLevel,
    maxPermissionLevel,
    enabledOnly = true,
    mcpOnly = false,
    excludeCritical = true,
  } = {}) {
    const maxRank = maxPermissionLevel ? PERMISSION_RANK[maxPermissionLevel] ?? 6 : 6;
    const normalizedQuery = typeof query === 'string' ? query.trim().toLowerCase() : '';
    const tokens = normalizedQuery ? normalizedQuery.split(/\s+/).filter(Boolean) : [];

    return this.registry.list({ enabledOnly }).filter((tool) => {
      if (excludeCritical && tool.permissionLevel === PERMISSION_LEVELS.CRITICAL) {
        return false;
      }
      if (excludeCritical && tool.transport === 'BLOCKED') {
        return false;
      }
      if (category && tool.executionCategory !== category) {
        return false;
      }
      if (permissionLevel && tool.permissionLevel !== permissionLevel) {
        return false;
      }
      if ((PERMISSION_RANK[tool.permissionLevel] ?? 6) > maxRank) {
        return false;
      }
      if (mcpOnly && !tool.mcpExposed) {
        return false;
      }
      if (tokens.length > 0) {
        const haystack = `${tool.name} ${tool.executionCategory} ${tool.description}`.toLowerCase();
        if (!tokens.every((tok) => haystack.includes(tok))) {
          return false;
        }
      }
      return true;
    });
  }

  /**
   * Discover tools formatted for the Ollama/Qwen LLM tool selection prompt.
   *
   * @param {Object} [criteria={}]
   * @returns {Array<Object>}
   */
  discoverForLLM(criteria = {}) {
    return this.discover({ ...criteria, enabledOnly: true, excludeCritical: true }).map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.jsonInputSchema,
      requiredParameters: t.jsonInputSchema.required || [],
      permissionLevel: t.permissionLevel,
      confirmationRequired: t.confirmationRequired,
      executionCategory: t.executionCategory,
      ollamaTool: t.toLLMToolSchema(),
    }));
  }

  /**
   * List all unique execution categories currently registered.
   *
   * @returns {string[]}
   */
  listCategories() {
    const categories = new Set();
    for (const tool of this.registry.list({ enabledOnly: true })) {
      categories.add(tool.executionCategory);
    }
    return [...categories].sort();
  }
}
