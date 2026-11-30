/**
 * @module optimization/ToolRouter
 * @description Dynamic tool category routing and safety-preserving tool schema compression.
 *
 * Instead of sending 65–100+ Windows/file/browser/desktop tool JSON schemas (~5,000–12,000 tokens)
 * to Ollama on every tool-enabled request:
 *   User Query -> Intent -> Tool Categories -> Relevant Top-K Tools -> Compact Schemas -> LLM
 *
 * Security & Safety Invariant:
 *   Schema compression NEVER strips:
 *   - confirmation requirements ([CONFIRM])
 *   - destructive/dangerous warnings ([DESTRUCTIVE])
 *   - admin/UAC elevation requirements ([ADMIN])
 *   - parameter types, enums, required arrays, or additionalProperties: false
 */
import { estimateTokens } from '../lib/chunking/index.js';
import { CANONICAL_INTENTS as I } from './IntentTaxonomy.js';

const CATEGORY_PATTERNS = [
  {
    category: 'app',
    re: /\b(?:open|launch|start|close|focus|switch\s+to|installed\s+apps?|app(?:lication)?s?|chrome|edge|firefox|notepad|calc(?:ulator)?|vlc|spotify|code|vscode|word|excel|powerpoint|outlook|teams|slack|discord|zoom)\b/i,
  },
  {
    category: 'process',
    re: /\b(?:process(?:es)?|task\s*manager|pid|kill|terminate|high\s+cpu|using\s+(?:the\s+)?most\s+(?:cpu|ram|memory)|hung|not\s+responding|running\s+programs?)\b/i,
  },
  {
    category: 'hardware',
    re: /\b(?:cpu|ram|memory|disk|storage|drive\s+space|free\s+space|gpu|graphics|battery|charge|system\s+info|hardware|specs?|hostname|os\s+version|adapters?)\b/i,
  },
  {
    category: 'network',
    re: /\b(?:network|wi-?fi|internet|ip\s*config|ip\s+address|ping|dns|traceroute|netstat|ports?|connection|latency|speed\s*test|ethernet|offline|disconnect)\b/i,
  },
  {
    category: 'services',
    re: /\b(?:service(?:s)?|spooler|daemon|background\s+service|windows\s+update\s+service|bthserv|restart\s+service|start\s+service|stop\s+service)\b/i,
  },
  {
    category: 'systemSettings',
    re: /\b(?:settings?|dark\s+mode|light\s+mode|brightness|volume|mute|unmute|mic(?:rophone)?|bluetooth|wi-?fi|airplane|firewall|sleep|screen\s+timeout|power\s+mode|mouse|pointer|keyboard|taskbar|clipboard|notifications?|camera|location|gps|webcam|remote\s+desktop|hibernate|fast\s+startup|wsl|hyper-v|sandbox|display|sound)\b/i,
  },
  {
    category: 'file',
    re: /\b(?:file(?:s)?|folder(?:s)?|director(?:y|ies)|read\s+file|write\s+file|delete\s+file|move\s+file|copy\s+file|rename|search\s+files?|create\s+(?:a\s+)?(?:folder|file|directory)|path)\b/i,
  },
  {
    category: 'explorer',
    re: /\b(?:explorer|file\s+explorer|drives?|folder\s+size|disk\s+usage|desktop\s+folder|downloads?\s+folder|documents?\s+folder)\b/i,
  },
  {
    category: 'browser',
    re: /\b(?:browser|website|url|http|https|google|youtube|search\s+(?:the\s+)?web|tab|bookmark|navigate|webpage|page)\b/i,
  },
  {
    category: 'desktop',
    re: /\b(?:click|double[- ]click|type\s+in|press|hotkey|shortcut|scroll|window|screen|ui|button|menu|save\s+as|dialog|observe)\b/i,
  },
  {
    category: 'uiAutomation',
    re: /\b(?:calculator|calculate|notepad|control|accessibility|window)\b/i,
  },
  {
    category: 'software',
    re: /\b(?:install|uninstall|download|upgrade|update|reinstall|winget|package|installer|setup)\b/i,
  },
  {
    category: 'registry',
    re: /\b(?:registry|regedit|hklm|hkcu|registry\s+key|reg\s+value)\b/i,
  },
  {
    category: 'windowsRepair',
    re: /\b(?:repair|spooler|print(?:er|ing)|fix\s+windows|troubleshoot|diagnos(?:e|is))\b/i,
  },
];

const DESTRUCTIVE_QUERY_RE =
  /\b(?:delete|remove|kill|terminate|stop|close|restart|uninstall|wipe|overwrite|move|modify|set|change|disable|turn\s+off)\b/i;

const DESTRUCTIVE_TOOL_RE =
  /(?:delete|kill|stop|close|restart|uninstall|remove|write|move|setValue|deleteValue|startSpooler|submit)/i;

const CONFIRM_DESC_RE = /\b(?:confirm(?:ation)?|approval|uac|explicit)\b/i;
const DESTRUCTIVE_DESC_RE = /\b(?:destructive|permanently|terminate|delete|kill|stop)\b/i;
const ADMIN_DESC_RE = /\b(?:admin(?:istrator)?|uac|elevat(?:ed|ion))\b/i;

/** Infer canonical tool category from tool name (`service_action` or `service.action`). */
export function toolCategory(toolName) {
  const name = String(toolName || '');
  const sep = name.includes('_') ? '_' : '.';
  const prefix = name.split(sep)[0];
  if (prefix === 'winget' || prefix === 'webInstall') return 'software';
  if (prefix === 'inspector') return 'desktop';
  if (prefix === 'windows') return name.includes('service') ? 'services' : 'windowsRepair';
  return prefix || 'general';
}

/** Determine the ranked relevant tool categories for a query + intent. */
export function inferToolCategories(query = '', intent = I.WINDOWS_ACTION) {
  const text = String(query || '');
  const matched = [];
  for (const { category, re } of CATEGORY_PATTERNS) {
    if (re.test(text)) matched.push(category);
  }

  // Pair closely coupled categories when one is clearly implicated
  if (matched.includes('process') && !matched.includes('hardware')) matched.push('hardware');
  if (matched.includes('network') && !matched.includes('hardware')) matched.push('hardware');
  if (matched.includes('file') && !matched.includes('explorer')) matched.push('explorer');
  if (matched.includes('windowsRepair') && !matched.includes('services')) matched.push('services');

  if (!matched.length) {
    if (intent === I.FILE_OPERATION) return ['file', 'explorer'];
    if (intent === I.WINDOWS_REPAIR) return ['windowsRepair', 'services', 'network', 'hardware'];
    return ['app', 'systemSettings', 'hardware', 'process'];
  }
  return [...new Set(matched)].slice(0, 4);
}

/**
 * Compress a verbose tool description while preserving safety/confirmation/admin requirements.
 */
export function compressDescription(description = '', toolName = '') {
  const raw = String(description || '').replace(/\s+/g, ' ').trim();
  if (!raw) return toolName || 'Execute tool.';

  const tags = [];
  if (DESTRUCTIVE_DESC_RE.test(raw) || DESTRUCTIVE_TOOL_RE.test(toolName)) tags.push('[DESTRUCTIVE]');
  if (CONFIRM_DESC_RE.test(raw)) tags.push('[CONFIRM]');
  if (ADMIN_DESC_RE.test(raw)) tags.push('[ADMIN]');

  // Keep the first concise sentence/clause, remove redundant filler phrasing
  let core = raw
    .split(/(?<=[.!])\s+/)[0]
    .replace(/\b(?:currently running|all discovered|all supported|on this host machine|inside an approved directory path)\b/gi, (m) =>
      /approved/i.test(m) ? 'in approved path' : '',
    )
    .replace(/\s+/g, ' ')
    .trim();

  const maxCoreLen = Math.max(40, 108 - tags.join(' ').length);
  if (core.length > maxCoreLen) {
    core = `${core.slice(0, maxCoreLen - 1).trim()}…`;
  }
  return tags.length ? `${core} ${tags.join(' ')}` : core;
}

function compressParameters(params) {
  if (!params || typeof params !== 'object') return { type: 'object', properties: {}, required: [] };
  const props = params.properties && typeof params.properties === 'object' ? params.properties : {};
  const compactProps = {};

  for (const [key, spec] of Object.entries(props)) {
    if (!spec || typeof spec !== 'object') continue;
    const out = { type: spec.type || 'string' };
    if (Array.isArray(spec.enum) && spec.enum.length) out.enum = spec.enum;
    if (spec.properties) {
      const nested = compressParameters(spec);
      out.properties = nested.properties;
      if (nested.required?.length) out.required = nested.required;
      if (spec.additionalProperties === false) out.additionalProperties = false;
    }
    if (spec.items) out.items = spec.items;
    // Keep parameter description ONLY if it adds real constraint info beyond the param name
    const desc = String(spec.description || '').trim();
    if (
      desc &&
      !/^parameter\s+\w+$/i.test(desc) &&
      desc.toLowerCase() !== key.toLowerCase() &&
      (!out.enum || desc.length <= 42)
    ) {
      out.description = desc.length > 48 ? `${desc.slice(0, 47)}…` : desc;
    }
    compactProps[key] = out;
  }

  return {
    type: 'object',
    properties: compactProps,
    ...(Array.isArray(params.required) && params.required.length ? { required: params.required } : {}),
    ...(params.additionalProperties === false ? { additionalProperties: false } : {}),
  };
}

/**
 * Compress one Ollama tool definition into a minimal, safety-preserving schema.
 */
export function compressToolSchema(tool) {
  if (!tool?.function?.name) return tool;
  const fn = tool.function;
  return {
    type: tool.type || 'function',
    function: {
      name: fn.name,
      description: compressDescription(fn.description, fn.name),
      parameters: compressParameters(fn.parameters),
    },
  };
}

const queryWords = (text) =>
  [
    ...new Set(
      (String(text || '').toLowerCase().match(/[a-z0-9]{2,}/g) || []).filter(
        (w) => !['the', 'and', 'for', 'with', 'from', 'that', 'this', 'what', 'which', 'are', 'how', 'can', 'you', 'please', 'check', 'show', 'get'].includes(w),
      ),
    ),
  ];

/**
 * Route and compress Ollama-format tool schemas for a specific user query.
 *
 * @param {object} args
 * @param {string} args.query
 * @param {Array} args.tools - full array of Ollama tool schemas
 * @param {string} [args.intent='WINDOWS_ACTION']
 * @param {Array} [args.history=[]] - recent history (any tools already invoked stay included)
 * @param {number} [args.maxTools=6]
 * @param {number} [args.toolSchemaBudget=1100]
 * @param {boolean} [args.compress=true]
 */
export function routeToolsForQuery({
  query = '',
  tools = [],
  intent = I.WINDOWS_ACTION,
  history = [],
  maxTools = 6,
  toolSchemaBudget = 1100,
  compress = true,
} = {}) {
  const list = Array.isArray(tools) ? tools : [];
  if (!list.length) {
    return {
      selectedTools: [],
      selectedCategories: [],
      stats: {
        totalTools: 0,
        selectedCount: 0,
        originalTokens: 0,
        selectedTokens: 0,
        reductionPct: 0,
      },
    };
  }

  const originalTokens = estimateTokens(JSON.stringify(list));
  const categories = inferToolCategories(query, intent);
  const qTokens = queryWords(query);
  const allowDestructiveBoost = DESTRUCTIVE_QUERY_RE.test(query);

  // Preserve any tool already referenced in the active conversation tool chain
  const activeToolNames = new Set();
  for (const m of Array.isArray(history) ? history.slice(-8) : []) {
    if (m?.role === 'tool' && typeof m.tool_name === 'string') activeToolNames.add(m.tool_name);
    if (Array.isArray(m?.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (tc?.function?.name) activeToolNames.add(tc.function.name);
      }
    }
  }

  // Always block critical unrestricted shell tools if accidentally passed
  const safePool = list.filter((t) => {
    const name = String(t?.function?.name || '');
    return !/^(?:powershell_execute|cmd_execute|registry_modifySystem)/i.test(name);
  });

  const scored = safePool.map((tool) => {
    const name = String(tool.function?.name || '');
    const cat = toolCategory(name);
    const catIdx = categories.indexOf(cat);
    const nameLower = name.toLowerCase().replace(/_/g, ' ');
    const descLower = String(tool.function?.description || '').toLowerCase();

    let score = 0;
    if (activeToolNames.has(name)) score += 40;
    if (catIdx === 0) score += 14;
    else if (catIdx === 1) score += 9;
    else if (catIdx > 1) score += 5;

    for (const tok of qTokens) {
      if (nameLower.includes(tok)) score += 5;
      else if (descLower.includes(tok)) score += 2;
    }

    // Prefer read-only / safe actions over destructive ones unless user asked to mutate
    if (DESTRUCTIVE_TOOL_RE.test(name) && !allowDestructiveBoost) {
      score -= 3;
    }

    return { tool, name, cat, score };
  });

  scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));

  // Take top tools up to maxTools and toolSchemaBudget (always keeping at least 2 tools if available)
  const cap = Math.max(2, Math.min(Number(maxTools) || 6, scored.length));
  const selected = [];
  let usedTokens = 0;

  for (const entry of scored) {
    if (selected.length >= cap) break;
    // Skip zero-score unrelated tools once we already have strong matches
    if (selected.length >= 2 && entry.score <= 0) break;
    const projected = compress ? compressToolSchema(entry.tool) : entry.tool;
    const cost = estimateTokens(JSON.stringify(projected));
    if (selected.length >= 2 && usedTokens + cost > toolSchemaBudget) continue;
    selected.push(projected);
    usedTokens += cost;
  }

  const selectedCategories = [...new Set(selected.map((t) => toolCategory(t.function?.name)))];
  const selectedTokens = selected.length ? estimateTokens(JSON.stringify(selected)) : 0;
  const reductionPct =
    originalTokens > 0
      ? Number((((originalTokens - selectedTokens) / originalTokens) * 100).toFixed(1))
      : 0;

  return {
    selectedTools: selected,
    selectedCategories,
    stats: {
      totalTools: list.length,
      selectedCount: selected.length,
      originalTokens,
      selectedTokens,
      reductionPct,
    },
  };
}

/**
 * Filter OrchestratorPlanner's static ALLOWED_ACTIONS manifest down to only the relevant
 * categories for a given task (used when LLM planning is invoked).
 */
export function filterOrchestratorActions(actions = [], task = '', { maxActions = 14 } = {}) {
  if (!Array.isArray(actions) || actions.length <= maxActions) return actions;
  const categories = inferToolCategories(task, I.WINDOWS_ACTION);
  const qTokens = queryWords(task);
  const scored = actions.map((a) => {
    const cat = toolCategory(`${a.tool}.${a.action}`);
    const catIdx = categories.indexOf(cat);
    const text = `${a.tool} ${a.action} ${a.description || ''}`.toLowerCase();
    let score = catIdx === 0 ? 12 : catIdx === 1 ? 8 : catIdx > 1 ? 4 : 0;
    for (const tok of qTokens) if (text.includes(tok)) score += 3;
    return { action: a, score };
  });
  scored.sort((a, b) => b.score - a.score);
  const top = scored.filter((s) => s.score > 0).slice(0, maxActions);
  return (top.length >= 3 ? top : scored.slice(0, maxActions)).map((s) => s.action);
}
