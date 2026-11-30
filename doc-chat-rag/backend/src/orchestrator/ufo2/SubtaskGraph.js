/**
 * HostAgent task decomposition: a validated dependency graph of subtasks, each owned by one agent.
 *
 * Concept adapted from Microsoft UFO² HostAgent (ASSIGN → AppAgent → FINISH/CONTINUE in
 * `ufo/agents/states/host_agent_state.py`) and UFO³ Galaxy's TaskConstellation DAG
 * (`galaxy/constellation/task_constellation.py`, TaskStar nodes / TaskStarLine edges),
 * MIT License, Copyright (c) Microsoft Corporation. Re-implemented for Chanakya; no UFO code copied.
 *
 * The graph only decides *what may run next*. Each subtask still executes through the existing
 * ExecutionController / AgentState admission path for its agent.
 */

/** Chanakya's existing specialist agents (see docs/UFO2_INTEGRATION/05_HOSTAGENT_DESIGN.md). */
export const AGENTS = Object.freeze({
  app: 'AppAgent (desktop app control: AppLaunchTask / GenericDesktopTask / AstraRunner)',
  repair: 'Windows repair (WindowsRepairCapability / DiagnosticRepair)',
  software: 'Software install/inventory (SoftwareRunner)',
  browser: 'Browser (BrowserTask)',
  files: 'File explorer (ExplorerTask)',
  document: 'Document intelligence (docintel/agent.js)',
  coding: 'Coding agent (coding/CodingAgentService.js)',
  system: 'Read-only diagnostics (OrchestratorPlanner system_diagnostics)',
});

export const SUBTASK_STATUS = Object.freeze([
  'pending',
  'running',
  'done',
  'failed',
  'skipped',
  'cancelled',
]);
const ID = /^[a-z][a-z0-9_-]{0,31}$/;
const fail = (code, message) => Object.assign(new Error(message), { code });

/**
 * @param {object[]} subtasks [{id, agent, goal, app?, dependsOn?: string[]}]
 * @returns {{nodes: object[], order: string[][]}} order = topological layers (parallel-safe groups)
 */
export function buildSubtaskGraph(
  subtasks,
  { maxSubtasks = 12, agents = Object.keys(AGENTS) } = {},
) {
  if (!Array.isArray(subtasks) || !subtasks.length) throw fail('SUBTASKS_EMPTY', 'No subtasks');
  if (subtasks.length > maxSubtasks)
    throw fail('SUBTASKS_TOO_MANY', `At most ${maxSubtasks} subtasks`);
  const nodes = [];
  const ids = new Set();
  for (const s of subtasks) {
    if (!s || !ID.test(String(s.id))) throw fail('SUBTASK_ID', `Invalid subtask id: ${s?.id}`);
    if (ids.has(s.id)) throw fail('SUBTASK_DUPLICATE', `Duplicate subtask id: ${s.id}`);
    ids.add(s.id);
    if (!agents.includes(s.agent))
      throw fail('SUBTASK_AGENT', `Unknown agent for ${s.id}: ${s.agent}`);
    const goal = String(s.goal || '').trim();
    if (!goal || goal.length > 500)
      throw fail('SUBTASK_GOAL', `Subtask ${s.id} needs a goal (<=500 chars)`);
    const dependsOn = [...new Set(Array.isArray(s.dependsOn) ? s.dependsOn : [])];
    nodes.push({
      id: s.id,
      agent: s.agent,
      goal,
      app: typeof s.app === 'string' && s.app.trim() ? s.app.trim().slice(0, 200) : null,
      dependsOn,
      status: 'pending',
    });
  }
  for (const n of nodes)
    for (const d of n.dependsOn) {
      if (!ids.has(d)) throw fail('SUBTASK_DEPENDENCY', `${n.id} depends on unknown ${d}`);
      if (d === n.id) throw fail('SUBTASK_CYCLE', `${n.id} depends on itself`);
    }
  // Kahn's algorithm, layer by layer; leftover nodes mean a cycle.
  const indegree = new Map(nodes.map((n) => [n.id, n.dependsOn.length]));
  const order = [];
  let frontier = nodes.filter((n) => !n.dependsOn.length).map((n) => n.id);
  let placed = 0;
  while (frontier.length) {
    order.push(frontier);
    placed += frontier.length;
    const next = [];
    for (const n of nodes)
      if (indegree.get(n.id) > 0 && n.dependsOn.some((d) => frontier.includes(d))) {
        indegree.set(
          n.id,
          indegree.get(n.id) - n.dependsOn.filter((d) => frontier.includes(d)).length,
        );
        if (indegree.get(n.id) === 0) next.push(n.id);
      }
    frontier = next;
  }
  if (placed !== nodes.length) throw fail('SUBTASK_CYCLE', 'Subtask dependencies contain a cycle');
  return { nodes, order };
}

/** Subtasks whose dependencies are all done and which have not started. Desktop UI is single-focus,
 * so by default only one `app` subtask is released at a time even when the graph allows more. */
export function nextRunnable(graph, { singleDesktopFocus = true } = {}) {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const ready = graph.nodes.filter(
    (n) => n.status === 'pending' && n.dependsOn.every((d) => byId.get(d)?.status === 'done'),
  );
  if (!singleDesktopFocus) return ready;
  if (graph.nodes.some((n) => n.status === 'running' && n.agent === 'app'))
    return ready.filter((n) => n.agent !== 'app');
  const firstApp = ready.find((n) => n.agent === 'app');
  return ready.filter((n) => n.agent !== 'app' || n === firstApp);
}

/** Returns a new graph. A failed subtask skips everything that (transitively) depends on it. */
export function markSubtask(graph, id, status) {
  if (!SUBTASK_STATUS.includes(status)) throw fail('SUBTASK_STATUS', `Invalid status ${status}`);
  if (!graph.nodes.some((n) => n.id === id)) throw fail('SUBTASK_ID', `Unknown subtask ${id}`);
  let nodes = graph.nodes.map((n) => (n.id === id ? { ...n, status } : { ...n }));
  if (status === 'failed' || status === 'cancelled') {
    const blocked = new Set([id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const n of nodes)
        if (!blocked.has(n.id) && n.dependsOn.some((d) => blocked.has(d))) {
          blocked.add(n.id);
          grew = true;
        }
    }
    nodes = nodes.map((n) =>
      n.id !== id && blocked.has(n.id) && n.status === 'pending' ? { ...n, status: 'skipped' } : n,
    );
  }
  return { ...graph, nodes };
}

export function graphOutcome(graph) {
  const s = graph.nodes.map((n) => n.status);
  if (s.every((x) => x === 'done')) return 'done';
  if (s.some((x) => x === 'pending' || x === 'running')) return 'in_progress';
  if (s.some((x) => x === 'cancelled')) return 'cancelled';
  return 'failed';
}
