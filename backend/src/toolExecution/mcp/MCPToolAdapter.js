/**
 * @module toolExecution/mcp/MCPToolAdapter
 * @description Bidirectional adapter converting between Model Context Protocol (MCP)
 * tool definitions/results and Chanakya's ToolDefinition / SchemaValidator format.
 */

import { SchemaValidator, isPlainObject, z } from '../validation/SchemaValidator.js';
import { ToolDefinition, PERMISSION_LEVELS } from '../registry/ToolDefinition.js';
import { ToolHandlerError } from '../errors/ToolErrors.js';

export class MCPToolAdapter {
  /**
   * Convert an MCP tool descriptor (`{ name, description, inputSchema }`) from `tools/list`
   * into a Chanakya `ToolDefinition`.
   *
   * @param {Object} mcpTool - Raw MCP tool descriptor.
   * @param {Object} options
   * @param {string} options.serverId - Identifier of the MCP server.
   * @param {Function} options.invokeMcpTool - Function `(toolName, args, context) => Promise<Object>`
   * @param {string} [options.permissionLevel='READ'] - Assigned permission level.
   * @param {number} [options.timeout=30000] - Execution timeout in ms.
   * @param {boolean} [options.confirmationRequired=false]
   * @param {string} [options.registeredName] - Optional override name (defaults to `mcp.<serverId>.<toolName>`).
   * @returns {ToolDefinition}
   */
  static toToolDefinition(
    mcpTool,
    {
      serverId,
      invokeMcpTool,
      permissionLevel = PERMISSION_LEVELS.READ,
      timeout = 30000,
      confirmationRequired = false,
      registeredName,
    },
  ) {
    if (!mcpTool || typeof mcpTool.name !== 'string' || !mcpTool.name.trim()) {
      throw new Error('Invalid MCP tool descriptor: missing tool name.');
    }
    const cleanServerId = String(serverId || 'default').replace(/[^A-Za-z0-9_-]/g, '_');
    const cleanToolName = mcpTool.name.trim().replace(/[^A-Za-z0-9_.-]/g, '_');
    const fullToolName = registeredName || `mcp.${cleanServerId}.${cleanToolName}`;

    const jsonSchema = isPlainObject(mcpTool.inputSchema)
      ? {
          type: 'object',
          properties: mcpTool.inputSchema.properties || {},
          required: Array.isArray(mcpTool.inputSchema.required)
            ? mcpTool.inputSchema.required
            : [],
          additionalProperties: false,
        }
      : { type: 'object', properties: {}, required: [], additionalProperties: false };

    const compiledInput = SchemaValidator.compile(jsonSchema, { strict: true });

    const outputSchema = z.object(
      {
        serverId: z.string(),
        mcpTool: z.string(),
        content: z.any(),
        text: z.string().optional(),
        structured: z.any().optional(),
      },
      { strict: false },
    );

    return new ToolDefinition({
      name: fullToolName,
      description:
        mcpTool.description || `MCP tool '${mcpTool.name}' from server '${cleanServerId}'.`,
      executionCategory: `mcp.${cleanServerId}`,
      permissionLevel,
      timeout,
      confirmationRequired,
      inputSchema: compiledInput,
      outputSchema,
      mcpExposed: true,
      serverId: cleanServerId,
      handler: async (validatedParams, context) => {
        const rawMcpResponse = await invokeMcpTool(mcpTool.name, validatedParams, context);
        return MCPToolAdapter.normalizeMcpResult(cleanServerId, mcpTool.name, rawMcpResponse);
      },
    });
  }

  /**
   * Convert a Chanakya `ToolDefinition` into an MCP `tools/list` entry.
   *
   * @param {ToolDefinition} toolDef
   * @returns {{ name: string, description: string, inputSchema: Object }}
   */
  static toMcpToolDescriptor(toolDef) {
    return {
      name: toolDef.name,
      description: toolDef.description,
      inputSchema: toolDef.jsonInputSchema || SchemaValidator.toJSONSchema(toolDef.inputSchema),
    };
  }

  /**
   * Normalize an MCP `tools/call` response (`{ content: [...], isError?: boolean }`)
   * into a consistent structured result object.
   *
   * @param {string} serverId
   * @param {string} mcpToolName
   * @param {*} rawResult
   * @returns {Object}
   */
  static normalizeMcpResult(serverId, mcpToolName, rawResult) {
    if (!rawResult || typeof rawResult !== 'object') {
      return {
        serverId,
        mcpTool: mcpToolName,
        content: [{ type: 'text', text: String(rawResult ?? '') }],
        text: String(rawResult ?? ''),
        structured: rawResult ?? null,
      };
    }

    if (rawResult.isError === true) {
      const errText = Array.isArray(rawResult.content)
        ? rawResult.content
            .map((c) => (typeof c?.text === 'string' ? c.text : ''))
            .filter(Boolean)
            .join('\n')
        : rawResult.error?.message || 'MCP tool execution returned an error';
      throw new ToolHandlerError(`mcp.${serverId}.${mcpToolName}`, errText || 'MCP tool failed');
    }

    const contentArray = Array.isArray(rawResult.content)
      ? rawResult.content
      : [{ type: 'text', text: JSON.stringify(rawResult) }];

    const combinedText = contentArray
      .map((item) => (typeof item?.text === 'string' ? item.text : ''))
      .filter(Boolean)
      .join('\n');

    let structured = rawResult.structuredContent ?? null;
    if (!structured && combinedText) {
      try {
        structured = JSON.parse(combinedText);
      } catch {
        structured = null;
      }
    }

    return {
      serverId,
      mcpTool: mcpToolName,
      content: contentArray,
      text: combinedText,
      structured,
    };
  }
}
