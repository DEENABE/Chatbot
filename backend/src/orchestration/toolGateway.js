/**
 * @module orchestration/toolGateway
 * @description The only way an orchestrated workflow can touch a tool. A planner may *propose* a tool step as
 * structured JSON ({tool, args}); it is never parsed out of free model text. Every step passes:
 *
 *   permission check → schema validation → execution (existing JSON-RPC 2.0 dispatcher) → result validation → errors
 *
 * Risk categories (mapped from the existing toolExecution PERMISSION_LEVELS):
 *   SAFE       READ                       read-only diagnostics       → may run automatically
 *   MODERATE   SAFE / WRITE / SAFE_WRITE  reversible changes          → never automatic here
 *   DANGEROUS  MODIFY / DANGEROUS         system configuration        → never automatic, needs explicit approval
 *   CRITICAL   CRITICAL                   destructive                 → never automatic, needs explicit approval
 * Non-SAFE steps are returned as proposals; the existing approval flow (/api/rpc/confirm, Windows Agent tool calls
 * with user confirmation) stays the only way to execute them. Diagnose-first behaviour is unchanged.
 */

export const RISK_BY_LEVEL = Object.freeze({
  READ: 'SAFE',
  SAFE: 'MODERATE',
  SAFE_WRITE: 'MODERATE',
  WRITE: 'MODERATE',
  MODIFY: 'DANGEROUS',
  DANGEROUS: 'DANGEROUS',
  CRITICAL: 'CRITICAL',
});

const TOOL_NAME = /^[A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z_][A-Za-z0-9_-]*)+$/;
const MAX_ARGS_CHARS = 4000;
const MAX_RESULT_CHARS = 6000;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

/**
 * @param {object} deps
 * @param {(name:string)=>string|null} deps.permissionOf existing permission level for a tool, null if unknown
 * @param {(request:object, context:object)=>Promise<object>} deps.dispatch JSON-RPC dispatcher
 * @param {()=>Array<{name:string, description?:string, permissionLevel?:string}>} [deps.list]
 * @param {number} [deps.timeoutMs]
 */
export function createToolGateway({ permissionOf, dispatch, list = () => [], timeoutMs = 20_000 } = {}) {
  let sequence = 0;
  const available = typeof permissionOf === 'function' && typeof dispatch === 'function';

  /** Tools the planner may propose for automatic execution (read-only only). */
  function autoExecutableTools() {
    if (!available) return [];
    return list()
      .filter((t) => RISK_BY_LEVEL[String(t.permissionLevel || '').toUpperCase()] === 'SAFE')
      .map((t) => ({ name: t.name, description: String(t.description || '').slice(0, 160) }));
  }

  async function execute(step, context = {}) {
    const record = { tool: step?.tool || null, args: null, permission: null, risk: null, ok: false, status: 'rejected', result: null, error: null, ms: 0 };
    const started = Date.now();
    if (!available) return { ...record, error: 'Tools are not available in this context.' };
    // 1. schema of the proposal itself
    if (typeof step?.tool !== 'string' || !TOOL_NAME.test(step.tool)) return { ...record, error: 'Invalid tool name.' };
    const args = step.args === undefined ? {} : step.args;
    if (!isPlainObject(args)) return { ...record, error: 'Tool arguments must be a JSON object.' };
    let serialized;
    try {
      serialized = JSON.stringify(args);
    } catch {
      return { ...record, error: 'Tool arguments are not serialisable.' };
    }
    if (serialized.length > MAX_ARGS_CHARS) return { ...record, error: 'Tool arguments are too large.' };
    record.args = args;
    // 2. permission check
    const level = permissionOf(step.tool);
    if (!level) return { ...record, error: `Unknown tool ${step.tool}.` };
    record.permission = String(level).toUpperCase();
    record.risk = RISK_BY_LEVEL[record.permission] || 'CRITICAL';
    if (record.risk !== 'SAFE')
      return {
        ...record,
        status: 'confirmation_required',
        error: `${step.tool} is a ${record.risk.toLowerCase()} operation and needs your explicit approval; it was not run.`,
      };
    // 3. execution through the existing dispatcher (which re-validates input schema and permission itself)
    const id = `orch-${Date.now()}-${++sequence}`;
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = context.signal ? AbortSignal.any([context.signal, timeout]) : timeout;
    let response;
    try {
      response = await dispatch(
        { jsonrpc: '2.0', id, method: step.tool, params: args },
        { ...context, signal, origin: 'model', modelRoute: 'orchestrator', authenticated: true },
      );
    } catch (error) {
      return { ...record, status: 'error', error: String(error?.message || error).slice(0, 200), ms: Date.now() - started };
    }
    // 4. result validation
    if (!response || response.jsonrpc !== '2.0' || response.id !== id)
      return { ...record, status: 'error', error: 'Malformed tool response.', ms: Date.now() - started };
    if (response.error)
      return {
        ...record,
        status: /confirm/i.test(String(response.error?.data?.code || response.error?.message)) ? 'confirmation_required' : 'error',
        error: String(response.error.message || 'Tool failed').slice(0, 200),
        ms: Date.now() - started,
      };
    let text;
    try {
      text = typeof response.result === 'string' ? response.result : JSON.stringify(response.result);
    } catch {
      text = String(response.result);
    }
    return { ...record, ok: true, status: 'executed', result: text.slice(0, MAX_RESULT_CHARS), ms: Date.now() - started };
  }

  return { available, execute, autoExecutableTools };
}
