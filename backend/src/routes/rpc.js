/**
 * @module routes/rpc
 * @description Authenticated Express routes for JSON-RPC 2.0 Tool Dispatch,
 * Tool Discovery, Human Approval Confirmation, Request Cancellation,
 * MCP Bridge Protocol, and Performance Metrics.
 */

import { Router } from 'express';
import { requireAuth, requireAdmin } from '../middleware/auth.js';
import { executionRequestSignal } from '../orchestrator/requestSignal.js';
import { getDefaultToolExecutionSystem } from '../toolExecution/index.js';

export const rpcRouter = Router();

/**
 * POST /api/rpc
 * Standard JSON-RPC 2.0 endpoint supporting single requests, notifications, and batch arrays.
 * Restricted to Admin accounts because RPC invokes host-level tool pipelines.
 */
rpcRouter.post('/', requireAuth, requireAdmin, async (request, response) => {
  const { dispatcher } = getDefaultToolExecutionSystem();
  const signal = executionRequestSignal(request, response);

  const result = await dispatcher.dispatch(request.body, {
    correlationId: request.id,
    userId: request.userId,
    scope: `backend:${request.userId}`,
    authenticated: true,
    // Never trust a client-controlled header to escalate to operator origin.
    origin: 'model',
    modelRoute: 'windows',
    signal,
  });

  if (result === null) {
    return response.status(204).end();
  }
  return response.status(200).json(result);
});

/**
 * POST /api/rpc/confirm
 * Human confirmation endpoint for operations that returned CONFIRMATION_REQUIRED.
 */
rpcRouter.post('/confirm', requireAuth, requireAdmin, async (request, response) => {
  const { confirmationId, id = 1, method, params } = request.body || {};
  if (typeof confirmationId !== 'string' || !confirmationId.trim()) {
    return response.status(400).json({ error: 'confirmationId is required.' });
  }

  const { dispatcher, approvalManager } = getDefaultToolExecutionSystem();
  const record = approvalManager.getRecord(confirmationId);
  if (!record || (record.userId && record.userId !== request.userId)) {
    return response.status(404).json({ error: 'Confirmation record not found.' });
  }
  const targetMethod = method || record.tool;
  const targetParams = params !== undefined ? params : record.params;

  if (!targetMethod) {
    return response.status(404).json({ error: 'Confirmation record not found.' });
  }

  const signal = executionRequestSignal(request, response);
  const rpcResponse = await dispatcher.dispatch(
    {
      jsonrpc: '2.0',
      id,
      method: targetMethod,
      params: targetParams,
      meta: { confirmationId },
    },
    {
      correlationId: request.id,
      userId: request.userId,
      scope: `backend:${request.userId}`,
      taskId: record?.taskId || request.id,
      authenticated: true,
      origin: record?.origin || 'model',
      modelRoute: record?.modelRoute || 'windows',
      humanApproved: true,
      confirmationId,
      signal,
    },
  );

  return response.status(200).json(rpcResponse);
});

/**
 * POST /api/rpc/cancel
 * Cancel an active JSON-RPC tool execution owned by the calling user.
 */
rpcRouter.post('/cancel', requireAuth, (request, response) => {
  const { requestId } = request.body || {};
  if (requestId === undefined || requestId === null) {
    return response.status(400).json({ error: 'requestId is required.' });
  }
  const { dispatcher } = getDefaultToolExecutionSystem();
  const cancelled = dispatcher.cancelRequest(requestId, request.userId);
  return response.status(200).json({ cancelled, requestId });
});

/**
 * GET /api/rpc/tools
 * Discover registered tools, metadata, and LLM tool schemas.
 */
rpcRouter.get('/tools', requireAuth, (request, response) => {
  const { registry, discovery } = getDefaultToolExecutionSystem();
  const { category, query, permissionLevel, format } = request.query || {};

  if (format === 'llm') {
    const tools = discovery.discoverForLLM({ category, query, permissionLevel });
    return response.status(200).json({ tools, count: tools.length });
  }

  const matched = discovery
    .discover({ category, query, permissionLevel, enabledOnly: false, excludeCritical: false })
    .map((t) => t.toMetadata());

  return response.status(200).json({
    tools: matched,
    count: matched.length,
    categories: discovery.listCategories(),
    totalRegistered: registry.size,
  });
});

/**
 * GET /api/rpc/metrics
 * Inspect live dispatch metrics and recent redacted execution logs (Admin only).
 */
rpcRouter.get('/metrics', requireAuth, requireAdmin, (_request, response) => {
  const { metrics, logger } = getDefaultToolExecutionSystem();
  return response.status(200).json({
    metrics: metrics.snapshot(),
    recentLogs: logger.getRecentEntries({ limit: 50, includeInternal: false }),
  });
});

/**
 * POST /api/rpc/mcp
 * Standard MCP JSON-RPC 2.0 endpoint routed through the central MCPBridge & PermissionEngine.
 */
rpcRouter.post('/mcp', requireAuth, requireAdmin, async (request, response) => {
  const { mcpBridge } = getDefaultToolExecutionSystem();
  const signal = executionRequestSignal(request, response);
  const result = await mcpBridge.handleMcpServerMessage(request.body, {
    correlationId: request.id,
    userId: request.userId,
    scope: `backend:${request.userId}`,
    authenticated: true,
    signal,
  });
  if (result === null) {
    return response.status(202).end();
  }
  return response.status(200).json(result);
});

/**
 * GET /api/rpc/mcp/servers
 * Inspect registered MCP servers and their connection statuses (Admin only).
 */
rpcRouter.get('/mcp/servers', requireAuth, requireAdmin, (_request, response) => {
  const { mcpBridge } = getDefaultToolExecutionSystem();
  return response.status(200).json({
    servers: mcpBridge.listServerStatuses(),
  });
});
