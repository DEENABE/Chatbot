/**
 * Dynamic tool registry for the context engine.
 *
 * A tool names a CAPABILITY (what a plan step needs: "chart.render", "rag.retrieve", "document.convert", ...), the
 * EXISTING service that provides it, and a JSON schema for its arguments. The planner discovers tools by capability,
 * so adding a capability later is a registerTool() call (or a new intent whose pipeline names it) — no planner change.
 *
 * Routes describe who executes the step inside the existing chat request lifecycle (routes/chat.js); this module
 * never executes anything itself and never grants computer tools (that stays with ComputerTaskPolicy).
 *   model          the chat model's streamed answer (routes/chat.js → services/ollamaService.streamChat)
 *   deterministic  computed by the app (intelligence/deterministic.js)
 *   rag            docqa/retrieve.retrieveDocumentContext (per-user LanceDB + FTS5)
 *   docintel       docintel/agent.runDocumentIntelligence (conversion, export, generation)
 *   memory         memory/MemoryRetriever + context/state/store (cross-chat)
 *   desktop        orchestrator/ComputerTaskPolicy + the desktop planners (unchanged)
 *   internal       context engine stages (resolve, select, validate)
 */
import { validate } from './nlu/schema.js';

const DEFAULT_TOOLS = [
  {
    id: 'context.resolver',
    capabilities: ['context.resolve', 'context.apply'],
    route: 'internal',
    service: 'context/resolver.js',
  },
  {
    id: 'context.builder',
    capabilities: ['context.select'],
    route: 'internal',
    service: 'context/builder.js + optimization/ContextSelector.js',
  },
  {
    id: 'context.state',
    capabilities: ['context.reset'],
    route: 'internal',
    service: 'context/state/store.js',
  },
  {
    id: 'chat.model',
    capabilities: ['chat.answer', 'chat.explain', 'coding.answer', 'translation.run'],
    route: 'model',
    service: 'services/ollamaService.streamChat (routed model)',
    argsSchema: {
      type: 'object',
      properties: {
        language: { type: ['string', 'null'] },
        refinements: { type: ['array', 'null'] },
      },
    },
  },
  {
    id: 'data.retriever',
    capabilities: ['data.retrieve'],
    route: 'rag-or-model',
    service:
      'docqa/retrieve.js when documents are in scope; otherwise the model with estimates labelled',
    argsSchema: {
      type: 'object',
      properties: { topic: { type: ['string', 'null'] }, date_range: { type: ['object', 'null'] } },
    },
  },
  {
    id: 'data.validator',
    capabilities: ['data.validate', 'chart.validate', 'answer.validate', 'file.validate'],
    route: 'internal',
    service: 'context/validator.js',
  },
  {
    id: 'chart.inline',
    capabilities: ['chart.render'],
    route: 'model',
    service:
      '```chart block in the answer, validated by docintel/charts.normalizeChart, drawn by frontend ChatChart.jsx',
    argsSchema: {
      type: 'object',
      properties: {
        chart_type: {
          type: ['string', 'null'],
          enum: ['bar', 'line', 'pie', 'area', 'scatter', 'histogram', 'table', null],
        },
        date_range: { type: ['object', 'null'] },
      },
    },
  },
  {
    id: 'documents.scope',
    capabilities: ['documents.resolve'],
    route: 'internal',
    service: 'services/documentsStore.js (+ earlierChats.recallUploads across chats)',
  },
  {
    id: 'rag.docqa',
    capabilities: ['rag.retrieve'],
    route: 'rag',
    service: 'docqa/retrieve.retrieveDocumentContext',
  },
  {
    id: 'docintel.agent',
    capabilities: ['document.convert', 'document.generate'],
    route: 'docintel',
    service: 'docintel/agent.runDocumentIntelligence',
    argsSchema: {
      type: 'object',
      properties: {
        target_format: { type: ['string', 'null'] },
        output_format: { type: ['string', 'null'] },
      },
    },
  },
  {
    id: 'math.deterministic',
    capabilities: ['math.evaluate'],
    route: 'deterministic',
    service: 'intelligence/deterministic.evaluateExpression',
    argsSchema: {
      type: 'object',
      required: ['expression'],
      properties: { expression: { type: 'string', minLength: 1, maxLength: 200 } },
    },
  },
  {
    id: 'memory.longTerm',
    capabilities: ['memory.retrieve'],
    route: 'memory',
    service: 'memory/MemoryRetriever (profile + long-term facts)',
  },
  {
    id: 'memory.crossChat',
    capabilities: ['memory.crossChat'],
    route: 'memory',
    service: 'context/state/store.searchMemories + services/earlierChats',
  },
  {
    id: 'desktop.orchestrator',
    capabilities: ['desktop.delegate'],
    route: 'desktop',
    service: 'orchestrator/ComputerTaskPolicy + desktop planners',
  },
];

export function createToolRegistry(initial = DEFAULT_TOOLS) {
  const tools = new Map();
  const register = (tool) => {
    if (!tool?.id || !/^[a-z][a-zA-Z0-9_.-]{1,60}$/.test(tool.id))
      throw new Error('tool.id is required (lowercase, dotted)');
    if (!Array.isArray(tool.capabilities) || !tool.capabilities.length)
      throw new Error(`tool ${tool.id} needs capabilities`);
    tools.set(tool.id, Object.freeze({ route: 'model', argsSchema: { type: 'object' }, ...tool }));
    return tools.get(tool.id);
  };
  initial.forEach(register);
  return {
    register,
    unregister: (id) => tools.delete(id),
    get: (id) => tools.get(id) || null,
    list: () => [...tools.values()],
    /** The tool providing a capability; the most recently registered wins, so a new tool can override a default. */
    discover(capability) {
      const all = [...tools.values()].filter((tool) => tool.capabilities.includes(capability));
      return all.at(-1) || null;
    },
    validateArgs(tool, args) {
      return validate(args ?? {}, tool.argsSchema || { type: 'object' });
    },
  };
}

let shared = null;
export function toolRegistry() {
  if (!shared) shared = createToolRegistry();
  return shared;
}
export function resetToolRegistry() {
  shared = null;
}
