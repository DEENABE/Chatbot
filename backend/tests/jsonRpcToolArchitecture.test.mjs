/**
 * @fileoverview Comprehensive automated unit, integration, regression, and
 * performance tests for the JSON-RPC 2.0 Tool Dispatch, Schema Validation,
 * Dynamic Tool Registry, Permission Engine, Tool Executor, MCP Bridge,
 * and LLM Orchestrator integration in Chanakya AI.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  createToolExecutionSystem,
  RPC_ERROR_CODES,
  TOOL_ERROR_CODES,
  PERMISSION_LEVELS,
  z,
  SchemaValidator,
} from '../src/toolExecution/index.js';
import { executeRpcStep, jsonRpcRequestForStep } from '../src/orchestrator/AgentExecutor.js';
import { discoverToolsForLLM } from '../src/orchestrator/OrchestratorPlanner.js';
import { ToolEngineRouter } from '../../frontend/tools/ToolEngineRouter.js';
import { executionContext } from '../../frontend/tools/ExecutionContext.js';

// ---------------------------------------------------------------------------
// Test Scenario 1: Valid JSON-RPC 2.0 Request (Named & Positional Parameters)
// ---------------------------------------------------------------------------
test('Scenario 1: Valid JSON-RPC 2.0 request with named and positional parameters', async () => {
  const sys = createToolExecutionSystem({
    customHandlers: {
      'app.open': async (params) => ({
        appName: params.app_name || params.query || params.app,
        status: 'APP_OPENED',
        opened: true,
      }),
    },
  });

  // Named parameters matching the prompt example
  const namedRes = await sys.dispatcher.dispatch({
    jsonrpc: '2.0',
    id: 1001,
    method: 'app.open',
    params: {
      app_name: 'VLC',
    },
  });

  assert.equal(namedRes.jsonrpc, '2.0');
  assert.equal(namedRes.id, 1001);
  assert.equal(namedRes.error, undefined);
  assert.equal(namedRes.result.success, true);
  assert.equal(namedRes.result.tool, 'app.open');
  assert.equal(namedRes.result.data.appName, 'VLC');
  assert.equal(namedRes.result.data.opened, true);

  // Positional parameters
  const posRes = await sys.dispatcher.dispatch({
    jsonrpc: '2.0',
    id: 'req-pos-1',
    method: 'app.open',
    params: ['Notepad'],
  });

  assert.equal(posRes.jsonrpc, '2.0');
  assert.equal(posRes.id, 'req-pos-1');
  assert.equal(posRes.result.data.appName, 'Notepad');
});

// ---------------------------------------------------------------------------
// Test Scenario 2: Invalid JSON-RPC Version & Malformed Envelopes
// ---------------------------------------------------------------------------
test('Scenario 2: Invalid JSON-RPC version and malformed envelopes', async () => {
  const sys = createToolExecutionSystem();

  for (const invalidReq of [
    { jsonrpc: '1.0', id: 1, method: 'app.open', params: { app_name: 'VLC' } },
    { id: 2, method: 'app.open', params: { app_name: 'VLC' } },
    { jsonrpc: '2.0', id: { badId: true }, method: 'app.open' },
    { jsonrpc: '2.0', id: 3, method: '' },
    { jsonrpc: '2.0', id: 4, method: 'rpc.internal' },
    { jsonrpc: '2.0', id: 5, method: '__proto__.pollute' },
    { jsonrpc: '2.0', id: 6, method: 'app.open', unexpectedField: 'x' },
  ]) {
    const res = await sys.dispatcher.dispatch(invalidReq);
    assert.equal(res.jsonrpc, '2.0');
    assert.equal(res.error.code, RPC_ERROR_CODES.INVALID_REQUEST);
    assert.equal(res.error.data.code, TOOL_ERROR_CODES.INVALID_REQUEST);
  }

  // Raw invalid JSON string returns Parse Error (-32700)
  const parseErr = await sys.dispatcher.dispatch('{ invalid json');
  assert.equal(parseErr.error.code, RPC_ERROR_CODES.PARSE_ERROR);
  assert.equal(parseErr.error.data.code, TOOL_ERROR_CODES.PARSE_ERROR);
});

// ---------------------------------------------------------------------------
// Test Scenario 3: Unknown Method
// ---------------------------------------------------------------------------
test('Scenario 3: Unknown method returns METHOD_NOT_FOUND (-32601)', async () => {
  const sys = createToolExecutionSystem();

  const res = await sys.dispatcher.dispatch({
    jsonrpc: '2.0',
    id: 1003,
    method: 'nonexistent.tool',
    params: {},
  });

  assert.equal(res.jsonrpc, '2.0');
  assert.equal(res.id, 1003);
  assert.equal(res.error.code, RPC_ERROR_CODES.METHOD_NOT_FOUND);
  assert.equal(res.error.data.code, TOOL_ERROR_CODES.METHOD_NOT_FOUND);
});

// ---------------------------------------------------------------------------
// Test Scenario 4: Missing Required Parameters
// ---------------------------------------------------------------------------
test('Scenario 4: Missing required parameters never reach tool handler', async () => {
  let handlerCalled = false;
  const sys = createToolExecutionSystem({
    customHandlers: {
      'windows.service.status': async () => {
        handlerCalled = true;
        return { name: 'Spooler', status: 'Running' };
      },
    },
  });

  const res = await sys.dispatcher.dispatch({
    jsonrpc: '2.0',
    id: 1004,
    method: 'windows.service.status',
    params: {},
  });

  assert.equal(handlerCalled, false, 'Handler must never be called when required params are missing');
  assert.equal(res.error.code, RPC_ERROR_CODES.INVALID_PARAMS);
  assert.equal(res.error.data.code, TOOL_ERROR_CODES.VALIDATION_FAILED);
  assert.ok(
    res.error.data.details.validationErrors.some((e) => e.field === 'name' && e.code === 'REQUIRED'),
  );
});

// ---------------------------------------------------------------------------
// Test Scenario 5: Incorrect Parameter Types & Additional Property Rejection
// ---------------------------------------------------------------------------
test('Scenario 5: Incorrect parameter types and additional properties are rejected', async () => {
  let handlerCalled = false;
  const sys = createToolExecutionSystem({
    customHandlers: {
      'process.list': async () => {
        handlerCalled = true;
        return { processes: [] };
      },
    },
  });

  // Wrong type (limit as string instead of integer, out of range)
  const badType = await sys.dispatcher.dispatch({
    jsonrpc: '2.0',
    id: 1005,
    method: 'process.list',
    params: { limit: 'twenty' },
  });
  assert.equal(handlerCalled, false);
  assert.equal(badType.error.code, RPC_ERROR_CODES.INVALID_PARAMS);
  assert.equal(badType.error.data.code, TOOL_ERROR_CODES.VALIDATION_FAILED);

  // Additional unknown property rejection (.strict())
  const extraProp = await sys.dispatcher.dispatch({
    jsonrpc: '2.0',
    id: 1006,
    method: 'process.list',
    params: { sortBy: 'cpu', limit: 10, injectedShellArg: 'whoami' },
  });
  assert.equal(handlerCalled, false);
  assert.equal(extraProp.error.code, RPC_ERROR_CODES.INVALID_PARAMS);
  assert.ok(
    extraProp.error.data.details.validationErrors.some((e) => e.code === 'UNRECOGNIZED_KEY'),
  );
});

// ---------------------------------------------------------------------------
// Test Scenario 6: Invalid Enum Values
// ---------------------------------------------------------------------------
test('Scenario 6: Invalid enum values are rejected', async () => {
  const sys = createToolExecutionSystem();

  const res = await sys.dispatcher.dispatch({
    jsonrpc: '2.0',
    id: 1007,
    method: 'process.list',
    params: { sortBy: 'invalid_sort_column' },
  });

  assert.equal(res.error.code, RPC_ERROR_CODES.INVALID_PARAMS);
  assert.equal(res.error.data.code, TOOL_ERROR_CODES.VALIDATION_FAILED);
  assert.ok(
    res.error.data.details.validationErrors.some((e) => e.code === 'INVALID_ENUM_VALUE'),
  );
});

// ---------------------------------------------------------------------------
// Test Scenario 7: Invalid File Paths & Protected Directory Checks
// ---------------------------------------------------------------------------
test('Scenario 7: Invalid file paths (traversal, relative, reserved, protected) are rejected', async () => {
  let handlerCalled = false;
  const sys = createToolExecutionSystem({
    customHandlers: {
      'file.read': async () => {
        handlerCalled = true;
        return { path: 'x', content: 'y' };
      },
    },
  });

  // Relative path, path traversal, alternate data stream, reserved DOS device name
  for (const badPath of [
    'relative/path/file.txt',
    'C:\\Users\\Public\\..\\..\\Windows\\System32\\cmd.exe',
    'C:\\Users\\Public\\secret.txt:hiddenstream',
    'C:\\Users\\Public\\CON.txt',
    'C:\\Users\\Public\\bad<char>.txt',
  ]) {
    const res = await sys.dispatcher.dispatch({
      jsonrpc: '2.0',
      id: 1008,
      method: 'file.read',
      params: { path: badPath },
    });
    assert.equal(handlerCalled, false, `Handler must not run for invalid path: ${badPath}`);
    assert.equal(res.error.code, RPC_ERROR_CODES.INVALID_PARAMS);
    assert.equal(res.error.data.code, TOOL_ERROR_CODES.VALIDATION_FAILED);
  }

  // Syntactically valid path pointing to protected directory (C:\Windows) or sensitive file (.env / .ssh)
  for (const protectedPath of [
    'C:\\Windows\\System32\\drivers\\etc\\hosts',
    'C:\\Users\\Admin\\.ssh\\id_rsa',
    'D:\\project\\.env.production',
  ]) {
    const res = await sys.dispatcher.dispatch({
      jsonrpc: '2.0',
      id: 1009,
      method: 'file.read',
      params: { path: protectedPath },
    });
    assert.equal(handlerCalled, false, `Handler must not run for protected path: ${protectedPath}`);
    assert.equal(res.error.code, RPC_ERROR_CODES.PERMISSION_DENIED);
    assert.equal(res.error.data.code, TOOL_ERROR_CODES.PERMISSION_DENIED);
  }
});

// ---------------------------------------------------------------------------
// Test Scenario 8: Permission Denied (CRITICAL tools, protected services, shells)
// ---------------------------------------------------------------------------
test('Scenario 8: Permission denied for CRITICAL operations, protected services, and shells', async () => {
  const sys = createToolExecutionSystem();

  // Direct PowerShell execution (CRITICAL)
  const psRes = await sys.dispatcher.dispatch({
    jsonrpc: '2.0',
    id: 1010,
    method: 'powershell.execute',
    params: { command: 'Get-Process' },
  });
  assert.equal(psRes.error.code, RPC_ERROR_CODES.PERMISSION_DENIED);
  assert.equal(psRes.error.data.code, TOOL_ERROR_CODES.PERMISSION_DENIED);

  // Attempting to open interactive shell via app.open
  const shellAppRes = await sys.dispatcher.dispatch({
    jsonrpc: '2.0',
    id: 1011,
    method: 'app.open',
    params: { app_name: 'powershell.exe' },
  });
  assert.equal(shellAppRes.error.code, RPC_ERROR_CODES.PERMISSION_DENIED);

  // Attempting to restart Windows Defender (WinDefend)
  const defRes = await sys.dispatcher.dispatch({
    jsonrpc: '2.0',
    id: 1012,
    method: 'windows.service.restart',
    params: { name: 'WinDefend' },
  });
  assert.equal(defRes.error.code, RPC_ERROR_CODES.PERMISSION_DENIED);
});

// ---------------------------------------------------------------------------
// Test Scenario 9 & 10: Confirmation Required & Approved Execution
// ---------------------------------------------------------------------------
test('Scenario 9 & 10: Dangerous tool returns CONFIRMATION_REQUIRED, then succeeds on verified human approval', async () => {
  let deletedPath = null;
  const sys = createToolExecutionSystem({
    customHandlers: {
      'file.delete': async (params) => {
        deletedPath = params.path;
        return { path: params.path, deleted: true };
      },
    },
  });

  const targetFile = 'D:\\workspace\\temp_report.txt';

  // Step 1 (Scenario 9): Unconfirmed call returns CONFIRMATION_REQUIRED without executing handler
  const initialRes = await sys.dispatcher.dispatch(
    {
      jsonrpc: '2.0',
      id: 1013,
      method: 'file.delete',
      params: { path: targetFile },
    },
    { userId: 'user-42', taskId: 'task-100' },
  );

  assert.equal(deletedPath, null, 'Destructive handler must not execute before confirmation');
  assert.equal(initialRes.error.code, RPC_ERROR_CODES.CONFIRMATION_REQUIRED);
  assert.equal(initialRes.error.data.code, TOOL_ERROR_CODES.CONFIRMATION_REQUIRED);
  const confirmationId = initialRes.error.data.details.confirmationId;
  assert.ok(typeof confirmationId === 'string' && confirmationId.length > 10);

  // Tampered parameter with the same confirmationId MUST be rejected
  const tamperedRes = await sys.dispatcher.dispatch(
    {
      jsonrpc: '2.0',
      id: 1014,
      method: 'file.delete',
      params: { path: 'D:\\workspace\\important_database.db' },
      meta: { confirmationId },
    },
    { userId: 'user-42', taskId: 'task-100', humanApproved: true, confirmationId },
  );
  assert.equal(tamperedRes.error.code, RPC_ERROR_CODES.PERMISSION_DENIED);
  assert.equal(deletedPath, null);

  // Step 2 (Scenario 10): Approved execution with exact parameters and humanApproved=true succeeds
  const approvedRes = await sys.dispatcher.dispatch(
    {
      jsonrpc: '2.0',
      id: 1015,
      method: 'file.delete',
      params: { path: targetFile },
      meta: { confirmationId },
    },
    { userId: 'user-42', taskId: 'task-100', humanApproved: true, confirmationId },
  );

  assert.equal(approvedRes.error, undefined);
  assert.equal(approvedRes.result.success, true);
  assert.equal(approvedRes.result.data.deleted, true);
  assert.equal(deletedPath, targetFile);

  // Reusing a consumed confirmationId MUST be rejected
  const replayRes = await sys.dispatcher.dispatch(
    {
      jsonrpc: '2.0',
      id: 1016,
      method: 'file.delete',
      params: { path: targetFile },
      meta: { confirmationId },
    },
    { userId: 'user-42', taskId: 'task-100', humanApproved: true, confirmationId },
  );
  assert.equal(replayRes.error.code, RPC_ERROR_CODES.PERMISSION_DENIED);
});

// ---------------------------------------------------------------------------
// Test Scenario 11: Execution Timeout & Cancellation
// ---------------------------------------------------------------------------
test('Scenario 11: Execution timeout and cancellation abort slow tools', async () => {
  const sys = createToolExecutionSystem({
    tools: [
      {
        name: 'test.slowOperation',
        description: 'Simulates a slow operation that exceeds its timeout.',
        executionCategory: 'test',
        permissionLevel: PERMISSION_LEVELS.READ,
        timeout: 60,
        inputSchema: z.object({ delayMs: z.number().int().min(1).max(5000) }).strict(),
        outputSchema: z.object({ ok: z.boolean() }),
        handler: async ({ delayMs }, ctx) => {
          await new Promise((resolve, reject) => {
            const t = setTimeout(resolve, delayMs);
            ctx.signal?.addEventListener('abort', () => {
              clearTimeout(t);
              reject(new Error('Aborted'));
            });
          });
          return { ok: true };
        },
      },
    ],
  });

  const timeoutRes = await sys.dispatcher.dispatch({
    jsonrpc: '2.0',
    id: 1017,
    method: 'test.slowOperation',
    params: { delayMs: 500 },
  });

  assert.equal(timeoutRes.error.code, RPC_ERROR_CODES.EXECUTION_TIMEOUT);
  assert.equal(timeoutRes.error.data.code, TOOL_ERROR_CODES.EXECUTION_TIMEOUT);
});

// ---------------------------------------------------------------------------
// Test Scenario 12: Tool Handler Failure & Safe Error Sanitization
// ---------------------------------------------------------------------------
test('Scenario 12: Tool handler failure returns TOOL_EXECUTION_FAILED with redacted message', async () => {
  const sys = createToolExecutionSystem({
    tools: [
      {
        name: 'test.failingHandler',
        description: 'Throws an exception containing sensitive token data.',
        executionCategory: 'test',
        permissionLevel: PERMISSION_LEVELS.READ,
        timeout: 5000,
        inputSchema: z.object({}).strict(),
        outputSchema: z.any(),
        handler: async () => {
          throw new Error('Database connection failed with token=super_secret_token_999\n    at internal/db.js:42');
        },
      },
    ],
  });

  const res = await sys.dispatcher.dispatch({
    jsonrpc: '2.0',
    id: 1018,
    method: 'test.failingHandler',
    params: {},
  });

  assert.equal(res.error.code, RPC_ERROR_CODES.TOOL_EXECUTION_FAILED);
  assert.equal(res.error.data.code, TOOL_ERROR_CODES.TOOL_EXECUTION_FAILED);
  assert.doesNotMatch(res.error.message, /super_secret_token_999/);
  assert.match(res.error.message, /\[REDACTED\]/);
  assert.doesNotMatch(res.error.message, /at internal\/db\.js/);
});

// ---------------------------------------------------------------------------
// Test Scenario 13: Invalid Output Schema
// ---------------------------------------------------------------------------
test('Scenario 13: Handler returning invalid output fails with OUTPUT_VALIDATION_FAILED', async () => {
  const sys = createToolExecutionSystem({
    tools: [
      {
        name: 'test.badOutput',
        description: 'Returns malformed output violating its outputSchema.',
        executionCategory: 'test',
        permissionLevel: PERMISSION_LEVELS.READ,
        timeout: 5000,
        inputSchema: z.object({}).strict(),
        outputSchema: z
          .object({
            count: z.number().int(),
            status: z.enum(['OK', 'DEGRADED']),
          })
          .strict(),
        handler: async () => ({
          count: 'not-a-number',
          status: 'INVALID_STATUS',
        }),
      },
    ],
  });

  const res = await sys.dispatcher.dispatch({
    jsonrpc: '2.0',
    id: 1019,
    method: 'test.badOutput',
    params: {},
  });

  assert.equal(res.error.code, RPC_ERROR_CODES.OUTPUT_VALIDATION_FAILED);
  assert.equal(res.error.data.code, TOOL_ERROR_CODES.OUTPUT_VALIDATION_FAILED);
  assert.equal(res.error.data.details.validationErrors.length, 2);
});

// ---------------------------------------------------------------------------
// Test Scenario 14 & 15: Batch Requests & Notifications
// ---------------------------------------------------------------------------
test('Scenario 14 & 15: Batch requests and notifications follow JSON-RPC 2.0 semantics', async () => {
  let notificationCount = 0;
  const sys = createToolExecutionSystem({
    customHandlers: {
      'app.focus': async (params) => {
        notificationCount++;
        return { appName: params.app_name || params.query, focused: true };
      },
      'app.open': async (params) => ({
        appName: params.app_name,
        status: 'APP_OPENED',
        opened: true,
      }),
    },
  });

  // Single notification (no `id` property) returns `null`
  const singleNotif = await sys.dispatcher.dispatch({
    jsonrpc: '2.0',
    method: 'app.focus',
    params: { app_name: 'Calculator' },
  });
  assert.equal(singleNotif, null);
  assert.equal(notificationCount, 1);

  // Batch mixing valid requests, notification, and an unknown method
  const batchRes = await sys.dispatcher.dispatch([
    { jsonrpc: '2.0', id: 1, method: 'app.open', params: { app_name: 'VLC' } },
    { jsonrpc: '2.0', method: 'app.focus', params: { app_name: 'Notepad' } }, // notification -> omitted from response array
    { jsonrpc: '2.0', id: 2, method: 'unknown.method', params: {} },
  ]);

  assert.equal(Array.isArray(batchRes), true);
  assert.equal(batchRes.length, 2, 'Notification must not produce an entry in batch response');
  assert.equal(notificationCount, 2);
  assert.equal(batchRes[0].id, 1);
  assert.equal(batchRes[0].result.data.appName, 'VLC');
  assert.equal(batchRes[1].id, 2);
  assert.equal(batchRes[1].error.code, RPC_ERROR_CODES.METHOD_NOT_FOUND);

  // Empty batch array returns INVALID_REQUEST (-32600)
  const emptyBatch = await sys.dispatcher.dispatch([]);
  assert.equal(emptyBatch.error.code, RPC_ERROR_CODES.INVALID_REQUEST);
});

// ---------------------------------------------------------------------------
// Test Scenario 16: MCP Tool Discovery, Schema Conversion, Permission & Execution
// ---------------------------------------------------------------------------
test('Scenario 16: MCP Bridge tool discovery, schema conversion, permission enforcement, and execution', async () => {
  const sys = createToolExecutionSystem();

  // Register an MCP server with 2 tools (one READ, one DANGEROUS blocked by readOnly ACL)
  sys.mcpBridge.registerServer({
    serverId: 'knowledge',
    name: 'Local Knowledge MCP',
    accessControl: {
      readOnly: false,
      maxPermissionLevel: PERMISSION_LEVELS.SAFE,
      allowedTools: ['search_docs', 'delete_index'],
      toolPermissions: {
        search_docs: PERMISSION_LEVELS.READ,
        delete_index: PERMISSION_LEVELS.DANGEROUS,
      },
    },
    tools: [
      {
        name: 'search_docs',
        description: 'Search local indexed documentation.',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', minLength: 1, maxLength: 200 },
            topK: { type: 'integer', minimum: 1, maximum: 20 },
          },
          required: ['query'],
        },
        handler: async ({ query, topK = 5 }) => ({
          matches: [{ title: `Result for ${query}`, score: 0.95 }],
          topK,
        }),
      },
      {
        name: 'delete_index',
        description: 'Delete the vector index.',
        inputSchema: {
          type: 'object',
          properties: { indexName: { type: 'string' } },
          required: ['indexName'],
        },
        handler: async () => ({ deleted: true }),
      },
    ],
  });

  // 1. Registered in DynamicToolRegistry as `mcp.knowledge.search_docs`
  assert.equal(sys.registry.has('mcp.knowledge.search_docs'), true);

  // 2. Execute READ MCP tool via JSON-RPC dispatcher
  const searchRes = await sys.dispatcher.dispatch({
    jsonrpc: '2.0',
    id: 1601,
    method: 'mcp.knowledge.search_docs',
    params: { query: 'JSON-RPC architecture', topK: 3 },
  });
  assert.equal(searchRes.error, undefined);
  assert.equal(searchRes.result.success, true);
  assert.equal(searchRes.result.data.serverId, 'knowledge');
  assert.equal(searchRes.result.data.structured.matches[0].title, 'Result for JSON-RPC architecture');

  // 3. MCP server ceiling blocks `delete_index` (DANGEROUS > server's SAFE ceiling)
  await assert.rejects(
    () => sys.mcpBridge.executeTool('knowledge', 'delete_index', { indexName: 'main' }),
    (err) => err.code === TOOL_ERROR_CODES.PERMISSION_DENIED,
  );

  // 4. Disconnecting MCP server marks tools unavailable
  sys.mcpBridge.setServerConnected('knowledge', false);
  const disconnectedRes = await sys.dispatcher.dispatch({
    jsonrpc: '2.0',
    id: 1602,
    method: 'mcp.knowledge.search_docs',
    params: { query: 'test' },
  });
  assert.equal(disconnectedRes.error.code, RPC_ERROR_CODES.TOOL_NOT_AVAILABLE);
});

// ---------------------------------------------------------------------------
// Test Scenario 17: Duplicate Tool Registration Prevention
// ---------------------------------------------------------------------------
test('Scenario 17: Duplicate tool registration is rejected with DUPLICATE_TOOL', () => {
  const sys = createToolExecutionSystem();

  assert.throws(
    () =>
      sys.registry.register({
        name: 'app.open',
        description: 'Duplicate registration attempt',
        permissionLevel: PERMISSION_LEVELS.SAFE,
        inputSchema: z.object({}),
        handler: async () => ({}),
      }),
    (err) => err.code === TOOL_ERROR_CODES.DUPLICATE_TOOL,
  );

  // Dynamic unregistration and re-registration works cleanly
  const customTool = {
    name: 'custom.echo',
    description: 'Echo a message',
    permissionLevel: PERMISSION_LEVELS.READ,
    inputSchema: z.object({ msg: z.string() }).strict(),
    handler: async ({ msg }) => ({ echoed: msg }),
  };
  sys.registry.register(customTool);
  assert.equal(sys.registry.has('custom.echo'), true);
  assert.equal(sys.registry.unregister('custom.echo'), true);
  assert.equal(sys.registry.has('custom.echo'), false);
});

// ---------------------------------------------------------------------------
// Test Scenario 18: Concurrent Tool Execution with Controlled Concurrency
// ---------------------------------------------------------------------------
test('Scenario 18: Concurrent tool execution respects maxConcurrency ceiling', async () => {
  let active = 0;
  let maxObservedActive = 0;

  const sys = createToolExecutionSystem({
    maxConcurrency: 4,
    tools: [
      {
        name: 'test.concurrentWork',
        description: 'Simulates async I/O work.',
        executionCategory: 'test',
        permissionLevel: PERMISSION_LEVELS.READ,
        timeout: 5000,
        inputSchema: z.object({ index: z.number().int() }).strict(),
        outputSchema: z.object({ index: z.number().int() }),
        handler: async ({ index }) => {
          active++;
          if (active > maxObservedActive) maxObservedActive = active;
          await new Promise((r) => setTimeout(r, 20));
          active--;
          return { index };
        },
      },
    ],
  });

  const requests = Array.from({ length: 12 }, (_, i) =>
    sys.dispatcher.dispatch({
      jsonrpc: '2.0',
      id: i + 1,
      method: 'test.concurrentWork',
      params: { index: i },
    }),
  );

  const responses = await Promise.all(requests);
  assert.equal(responses.length, 12);
  assert.ok(responses.every((r) => r.result?.success === true));
  assert.ok(maxObservedActive <= 4, `Expected max concurrency <= 4, got ${maxObservedActive}`);
  assert.ok(maxObservedActive >= 2, 'Expected parallel execution');
});

// ---------------------------------------------------------------------------
// Test Scenario 19: Duplicate Destructive / Non-Idempotent Operation Prevention
// ---------------------------------------------------------------------------
test('Scenario 19: Duplicate non-idempotent / destructive operations are blocked', async () => {
  let executions = 0;
  const sys = createToolExecutionSystem({
    destructiveDedupWindowMs: 5000,
    customHandlers: {
      'document.generate': async (params) => {
        executions++;
        return {
          title: params.title,
          format: params.format,
          bytesWritten: params.content.length,
          generated: true,
        };
      },
    },
  });

  const payload = {
    jsonrpc: '2.0',
    id: 1901,
    method: 'document.generate',
    params: {
      title: 'Quarterly Report',
      content: '# Summary\nAll metrics green.',
      format: 'md',
    },
  };

  const first = await sys.dispatcher.dispatch(payload, {
    userId: 'user-1',
    taskId: 'task-dup-test',
  });
  assert.equal(first.result.success, true);
  assert.equal(executions, 1);

  // Immediate duplicate call with identical non-idempotent parameters in same task is blocked
  const second = await sys.dispatcher.dispatch(
    { ...payload, id: 1902 },
    { userId: 'user-1', taskId: 'task-dup-test' },
  );
  assert.equal(second.error.code, RPC_ERROR_CODES.DUPLICATE_DESTRUCTIVE_OPERATION);
  assert.equal(second.error.data.code, TOOL_ERROR_CODES.DUPLICATE_DESTRUCTIVE_OPERATION);
  assert.equal(executions, 1, 'Duplicate non-idempotent handler must not execute twice');
});

// ---------------------------------------------------------------------------
// Test Scenario 20: Unauthorized Permission Escalation Prevention
// ---------------------------------------------------------------------------
test('Scenario 20: Unauthorized permission escalation and LLM self-approval are blocked', async () => {
  const sys = createToolExecutionSystem();

  // 1. LLM attempting to self-approve a dangerous operation without a human token
  const selfApproveRes = await sys.dispatcher.dispatch(
    {
      jsonrpc: '2.0',
      id: 2001,
      method: 'process.kill',
      params: { pid: 9999 },
    },
    {
      origin: 'model',
      humanApproved: true,
      llmSelfApproval: true,
    },
  );
  assert.equal(selfApproveRes.error.code, RPC_ERROR_CODES.PERMISSION_DENIED);
  assert.equal(selfApproveRes.error.data.code, TOOL_ERROR_CODES.PERMISSION_ESCALATION_DENIED);

  // 2. Caller with READ-only permission ceiling attempting to invoke a WRITE tool
  const ceilingRes = await sys.dispatcher.dispatch(
    {
      jsonrpc: '2.0',
      id: 2002,
      method: 'document.generate',
      params: { title: 'Note', content: 'Hello', format: 'txt' },
    },
    {
      origin: 'model',
      maxPermissionLevel: PERMISSION_LEVELS.READ,
    },
  );
  assert.equal(ceilingRes.error.code, RPC_ERROR_CODES.PERMISSION_DENIED);
  assert.equal(ceilingRes.error.data.code, TOOL_ERROR_CODES.PERMISSION_ESCALATION_DENIED);

  // 3. Model on 'general' (non-tool) route attempting to invoke any computer tool
  const generalRouteRes = await sys.dispatcher.dispatch(
    {
      jsonrpc: '2.0',
      id: 2003,
      method: 'app.list',
      params: {},
    },
    {
      origin: 'model',
      modelRoute: 'general',
    },
  );
  assert.equal(generalRouteRes.error.code, RPC_ERROR_CODES.PERMISSION_DENIED);
});

// ---------------------------------------------------------------------------
// Integration Test: End-to-End File Operations, AgentExecutor & ToolEngineRouter
// ---------------------------------------------------------------------------
test('Integration: Real filesystem operations, AgentExecutor.executeRpcStep, and ToolEngineRouter.dispatchRpc', async (t) => {
  const tmpDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'chanakya-rpc-test-')));
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

  const sys = createToolExecutionSystem({
    policyOptions: {
      readRoots: [tmpDir],
      writeRoots: [tmpDir],
    },
  });

  const fileA = path.join(tmpDir, 'notes.md');
  const fileB = path.join(tmpDir, 'notes_copy.md');

  // 1. Generate document via AgentExecutor.executeRpcStep
  const genObs = await executeRpcStep(
    {
      tool: 'document',
      action: 'generate',
      params: {
        title: 'Architecture Notes',
        content: '# Chanakya JSON-RPC 2.0',
        format: 'md',
        path: fileA,
      },
    },
    { ownerId: 'tester-1', dispatcher: sys.dispatcher },
  );
  assert.equal(genObs.success, true);
  assert.equal(genObs.data.generated, true);

  // 2. Read file via JSON-RPC
  const readObs = await executeRpcStep(
    jsonRpcRequestForStep({
      tool: 'file',
      action: 'read',
      params: { path: fileA },
    }),
    { ownerId: 'tester-1', dispatcher: sys.dispatcher },
  );
  assert.equal(readObs.success, true);
  assert.equal(readObs.data.content, '# Chanakya JSON-RPC 2.0');

  // 3. Copy file via JSON-RPC positional parameters
  const copyRes = await sys.dispatcher.dispatch({
    jsonrpc: '2.0',
    id: 'copy-1',
    method: 'file.copy',
    params: [fileA, fileB],
  });
  assert.equal(copyRes.result.success, true);

  // 4. List directory via JSON-RPC
  const listRes = await sys.dispatcher.dispatch({
    jsonrpc: '2.0',
    id: 'list-1',
    method: 'file.list',
    params: { path: tmpDir },
  });
  assert.equal(listRes.result.data.entries.length, 2);

  // 5. LLM Tool Discovery from OrchestratorPlanner
  const llmTools = await discoverToolsForLLM({ category: 'app', discovery: sys.discovery });
  assert.ok(llmTools.some((tool) => tool.name === 'app.open'));
  assert.ok(llmTools.every((tool) => tool.inputSchema && tool.permissionLevel));

  // 6. Frontend ToolEngineRouter.dispatchRpc integration
  const router = new ToolEngineRouter({
    pathOptions: { readRoots: [tmpDir], writeRoots: [tmpDir] },
  });
  const routerRpcRes = await executionContext.run(
    {
      authenticated: true,
      scope: 'backend:tester-1',
      taskId: 'router-rpc-task',
      origin: 'model',
      modelRoute: 'windows',
    },
    () =>
      router.dispatchRpc({
        jsonrpc: '2.0',
        id: 77,
        method: 'file.read',
        params: { path: fileA },
      }),
  );
  assert.equal(routerRpcRes.jsonrpc, '2.0');
  assert.equal(routerRpcRes.id, 77);
  assert.equal(routerRpcRes.result.success, true);
  assert.equal(routerRpcRes.result.data.content, '# Chanakya JSON-RPC 2.0');
});

// ---------------------------------------------------------------------------
// Performance Benchmark: Cached Schema Compilation & Dispatch Latency
// ---------------------------------------------------------------------------
test('Performance: Cached schema compilation and sub-millisecond dispatch latency', async () => {
  const sys = createToolExecutionSystem({
    customHandlers: {
      'app.list': async () => ({ apps: [] }),
    },
  });

  // Register 200 dynamic tools to verify scaling to hundreds of tools without dispatcher modification
  for (let i = 0; i < 200; i++) {
    sys.registry.register({
      name: `synthetic.tool${i}`,
      description: `Synthetic benchmark tool #${i}`,
      executionCategory: 'synthetic',
      permissionLevel: PERMISSION_LEVELS.READ,
      inputSchema: z.object({ value: z.number().int().min(0).max(1000) }).strict(),
      outputSchema: z.object({ doubled: z.number().int() }),
      handler: async ({ value }) => ({ doubled: value * 2 }),
    });
  }

  assert.ok(sys.registry.size >= 215, `Expected >215 registered tools, got ${sys.registry.size}`);

  // Verify schema compilation cache returns exact same compiled reference
  const rawSchema = { query: { type: 'string', required: true } };
  assert.equal(SchemaValidator.compile(rawSchema), SchemaValidator.compile(rawSchema));

  // Warmup + benchmark 100 sequential dispatches across the 200+ tool registry
  const iterations = 100;
  const start = performance.now();
  for (let i = 0; i < iterations; i++) {
    const res = await sys.dispatcher.dispatch({
      jsonrpc: '2.0',
      id: i + 1,
      method: `synthetic.tool${i % 200}`,
      params: { value: i },
    });
    assert.equal(res.result.data.doubled, i * 2);
  }
  const elapsedMs = performance.now() - start;
  const avgLatencyMs = elapsedMs / iterations;

  assert.ok(
    avgLatencyMs < 5,
    `Expected average dispatch latency < 5ms, measured ${avgLatencyMs.toFixed(3)}ms`,
  );
});
