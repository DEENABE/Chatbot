/**
 * @module optimization/IntentTaxonomy
 * @description Bridges Chanakya AI's existing cascading Hybrid Intent Router
 * (Heuristic -> TF-IDF + LinearSVC -> Lightweight LLM Classifier), DocQA Query Router,
 * Intelligence Query Classifier, and ComputerTaskPolicy into the 15 canonical intents
 * used by TokenBudgetManager, ContextSelector, MemoryRouter, ToolRouter, and ModelRouter.
 */
import { resolveRoleFromModels } from '../intelligence/modelRoles.js';
import { discoverModels, resolveGeneralModel } from '../services/modelRouter.js';
import { getOptimizationConfig } from './config.js';

export const CANONICAL_INTENTS = Object.freeze({
  GENERAL_QA: 'GENERAL_QA',
  CONVERSATION: 'CONVERSATION',
  MEMORY_QA: 'MEMORY_QA',
  DOCUMENT_QA: 'DOCUMENT_QA',
  DOCUMENT_SUMMARY: 'DOCUMENT_SUMMARY',
  DOCUMENT_TRANSFORM: 'DOCUMENT_TRANSFORM',
  DOCUMENT_GENERATION: 'DOCUMENT_GENERATION',
  CODING: 'CODING',
  WINDOWS_ACTION: 'WINDOWS_ACTION',
  WINDOWS_REPAIR: 'WINDOWS_REPAIR',
  FILE_OPERATION: 'FILE_OPERATION',
  TRANSLATION: 'TRANSLATION',
  CALCULATION: 'CALCULATION',
  KNOWLEDGE_QA: 'KNOWLEDGE_QA',
  MULTI_STEP_REASONING: 'MULTI_STEP_REASONING',
});

const I = CANONICAL_INTENTS;

const MEMORY_LOOKUP_RE =
  /\b(?:what\s+is\s+my\s+(?:name|role|job|email|preference|favorite|favourite|language|stack|project)|who\s+am\s+i|what\s+do\s+you\s+(?:know|remember)\s+about\s+me|do\s+you\s+remember\s+my|remind\s+me\s+(?:what|about)\s+my|remember\s+that\s+my)\b/i;

const DOC_SUMMARY_RE =
  /\b(?:summari[sz]e|summary|summarise|tl;?dr|overview|key\s+(?:points|takeaways|risks|highlights)|briefing|executive\s+summary)\b/i;

const DOC_TRANSFORM_RE =
  /\b(?:convert|transform|reformat|export|clean\s+up|merge|combine|extract\s+(?:table|rows|columns|entities))\b[^.?!]{0,60}\b(?:pdf|docx|word|excel|xlsx|csv|pptx|powerpoint|json|markdown|table)\b/i;

const DOC_GENERATE_RE =
  /\b(?:create|generate|write|prepare|draft|make|build|save\s+(?:this|it)\s+as)\b[^.?!]{0,50}\b(?:pdf|word\s+doc(?:ument)?|docx|excel|spreadsheet|powerpoint|pptx|report|presentation|slides)\b/i;

const TRANSLATION_RE =
  /\b(?:translate|translation|how\s+do\s+you\s+say|in\s+(?:tamil|hindi|telugu|kannada|malayalam|bengali|marathi|gujarati|french|spanish|german|japanese|chinese|arabic|tanglish))\b/i;

const GREETING_RE =
  /^(?:hi|hello|hey|good\s+(?:morning|afternoon|evening)|how\s+are\s+you|thanks?|thank\s+you|ok(?:ay)?|bye|vanakkam|namaste|what'?s\s+up)[!.?\s]*$/i;

const MULTI_STEP_RE =
  /\b(?:compare\b[\s\S]{1,120}\b(?:trade-?offs?|pros\s+and\s+cons|versus|vs\.?)|step[- ]by[- ]step\s+(?:plan|strategy|design|architecture)|root\s+cause\s+analysis|design\s+an?\s+(?:architecture|system|pipeline))\b/i;

const FILE_OP_RE =
  /\b(?:create|move|copy|rename|delete|find|search|list|organi[sz]e|compress|zip|unzip|extract)\b[^.?!]{0,40}\b(?:files?|folders?|director(?:y|ies)|desktop|downloads?|drive)\b/i;

/**
 * Resolve the canonical intent using existing routers' outputs (zero extra LLM calls).
 *
 * @param {object} ctx
 * @returns {{
 *   intent: string,
 *   subIntent: string|null,
 *   confidence: number,
 *   source: string,
 *   requiresDocuments: boolean,
 *   requiresTools: boolean,
 *   requiresMemory: boolean,
 * }}
 */
export function resolveCanonicalIntent({
  message = '',
  hybridTurn = null,
  legacyClassification = null,
  intelligencePlan = null,
  queryRoute = null,
  computerRequest = null,
  hasAttachments = false,
  wantsKnowledge = false,
} = {}) {
  const text = String(message || '').trim();
  const hybrid = hybridTurn?.result || null;
  const intel = intelligencePlan?.classification || null;
  const hybridAccepted = hybrid?.decision === 'accepted';
  const hybridIntent = hybridAccepted ? hybrid.intent : null;
  const hybridSub = hybridAccepted ? hybrid.subIntent : null;
  const hybridConf = hybridAccepted ? Number(hybrid.confidence || 0.7) : 0;

  // 1. Computer / Windows actions & file operations (admission policy is authoritative)
  if (computerRequest) {
    if (computerRequest.explorer || hybridIntent === 'FILE_MANAGEMENT' || FILE_OP_RE.test(text)) {
      return {
        intent: I.FILE_OPERATION,
        subIntent: hybridSub || 'EXPLORER',
        confidence: Math.max(0.88, hybridConf),
        source: 'admission:file',
        requiresDocuments: false,
        requiresTools: true,
        requiresMemory: false,
      };
    }
    if (legacyClassification?.intent === 'windows_repair' || hybridIntent === 'WINDOWS_REPAIR') {
      return {
        intent: I.WINDOWS_REPAIR,
        subIntent: hybridSub || 'DIAGNOSE',
        confidence: Math.max(0.85, hybridConf),
        source: 'admission:repair',
        requiresDocuments: false,
        requiresTools: true,
        requiresMemory: false,
      };
    }
    return {
      intent: I.WINDOWS_ACTION,
      subIntent: hybridSub || legacyClassification?.intent?.toUpperCase() || 'ACTION',
      confidence: Math.max(0.9, hybridConf),
      source: 'admission:windows',
      requiresDocuments: false,
      requiresTools: true,
      requiresMemory: false,
    };
  }

  // 2. Document / Knowledge base tasks
  if (hasAttachments || queryRoute?.useDocuments) {
    if (DOC_TRANSFORM_RE.test(text)) {
      return {
        intent: I.DOCUMENT_TRANSFORM,
        subIntent: 'CONVERT',
        confidence: 0.9,
        source: 'doc-rules:transform',
        requiresDocuments: true,
        requiresTools: false,
        requiresMemory: false,
      };
    }
    if (DOC_GENERATE_RE.test(text)) {
      return {
        intent: I.DOCUMENT_GENERATION,
        subIntent: 'GENERATE',
        confidence: 0.9,
        source: 'doc-rules:generate',
        requiresDocuments: true,
        requiresTools: false,
        requiresMemory: false,
      };
    }
    if (DOC_SUMMARY_RE.test(text) || intel?.summarization) {
      return {
        intent: I.DOCUMENT_SUMMARY,
        subIntent: 'SUMMARIZE',
        confidence: 0.88,
        source: 'doc-rules:summary',
        requiresDocuments: true,
        requiresTools: false,
        requiresMemory: false,
      };
    }
    return {
      intent: I.DOCUMENT_QA,
      subIntent: queryRoute?.mode?.toUpperCase() || 'READ',
      confidence: Math.max(0.82, queryRoute?.confidence || 0.82),
      source: `document-router:${queryRoute?.basis || 'attachments'}`,
      requiresDocuments: true,
      requiresTools: false,
      requiresMemory: false,
    };
  }

  if (wantsKnowledge) {
    return {
      intent: I.KNOWLEDGE_QA,
      subIntent: 'WORKSPACE',
      confidence: 0.82,
      source: 'rules:knowledge-base',
      requiresDocuments: true,
      requiresTools: false,
      requiresMemory: true,
    };
  }

  // 3. Deterministic calculation / conversion
  if (intel?.category === 'CALCULATION_QUERY' || intel?.computed?.kind === 'calculation') {
    return {
      intent: I.CALCULATION,
      subIntent: 'ARITHMETIC',
      confidence: 0.95,
      source: 'intelligence:deterministic',
      requiresDocuments: false,
      requiresTools: false,
      requiresMemory: false,
    };
  }

  // 4. Direct user/project memory questions
  if (MEMORY_LOOKUP_RE.test(text) || hybridIntent === 'MEMORY' || intel?.category === 'KNOWLEDGE_QUERY') {
    return {
      intent: I.MEMORY_QA,
      subIntent: hybridSub || 'RECALL',
      confidence: Math.max(0.85, hybridConf, intel?.confidence || 0),
      source: hybridIntent === 'MEMORY' ? `hybrid:${hybrid.source}` : 'rules:memory',
      requiresDocuments: false,
      requiresTools: false,
      requiresMemory: true,
    };
  }

  // 5. Coding
  if (intel?.category === 'CODING_QUERY' || hybridIntent === 'CODING') {
    return {
      intent: I.CODING,
      subIntent: hybridSub || 'WRITE_CODE',
      confidence: Math.max(0.8, hybridConf, intel?.confidence || 0),
      source: hybridIntent === 'CODING' ? `hybrid:${hybrid.source}` : `intelligence:${intel?.basis || 'coding'}`,
      requiresDocuments: false,
      requiresTools: false,
      requiresMemory: true,
    };
  }

  // 6. Windows repair (advisory / tool-free)
  if (legacyClassification?.agentId === 'windows-repair' || hybridIntent === 'WINDOWS_REPAIR') {
    return {
      intent: I.WINDOWS_REPAIR,
      subIntent: hybridSub || 'TROUBLESHOOT',
      confidence: Math.max(0.78, hybridConf, legacyClassification?.confidence || 0),
      source: hybridIntent === 'WINDOWS_REPAIR' ? `hybrid:${hybrid.source}` : 'legacy:repair',
      requiresDocuments: false,
      requiresTools: false,
      requiresMemory: false,
    };
  }

  // 7. Translation
  if (hybridIntent === 'TRANSLATION' || TRANSLATION_RE.test(text)) {
    return {
      intent: I.TRANSLATION,
      subIntent: hybridSub || 'TRANSLATE_TEXT',
      confidence: Math.max(0.82, hybridConf),
      source: hybridIntent === 'TRANSLATION' ? `hybrid:${hybrid.source}` : 'rules:translation',
      requiresDocuments: false,
      requiresTools: false,
      requiresMemory: false,
    };
  }

  // 8. Document generation without attachment ("create a PDF report about ...")
  if (DOC_GENERATE_RE.test(text)) {
    return {
      intent: I.DOCUMENT_GENERATION,
      subIntent: 'GENERATE',
      confidence: 0.82,
      source: 'rules:doc-generation',
      requiresDocuments: false,
      requiresTools: false,
      requiresMemory: false,
    };
  }

  // 9. File operation (advisory/non-admitted)
  if (hybridIntent === 'FILE_MANAGEMENT' || FILE_OP_RE.test(text)) {
    return {
      intent: I.FILE_OPERATION,
      subIntent: hybridSub || 'FILE',
      confidence: Math.max(0.75, hybridConf),
      source: hybridIntent === 'FILE_MANAGEMENT' ? `hybrid:${hybrid.source}` : 'rules:file',
      requiresDocuments: false,
      requiresTools: false,
      requiresMemory: false,
    };
  }

  // 10. Multi-step reasoning / complex trade-off analysis
  if (hybrid?.requiresPlanning || MULTI_STEP_RE.test(text)) {
    return {
      intent: I.MULTI_STEP_REASONING,
      subIntent: 'ANALYSIS',
      confidence: Math.max(0.8, hybridConf),
      source: hybrid?.requiresPlanning ? `hybrid:${hybrid.source}` : 'rules:multi-step',
      requiresDocuments: false,
      requiresTools: false,
      requiresMemory: false,
    };
  }

  // 11. Conversational small talk / greetings
  if (GREETING_RE.test(text) || (hybridIntent === 'GENERAL_CHAT' && ['GREETING', 'SMALL_TALK', 'THANKS'].includes(hybridSub))) {
    return {
      intent: I.CONVERSATION,
      subIntent: hybridSub || 'GREETING',
      confidence: Math.max(0.85, hybridConf),
      source: hybridIntent === 'GENERAL_CHAT' ? `hybrid:${hybrid.source}` : 'rules:greeting',
      requiresDocuments: false,
      requiresTools: false,
      requiresMemory: false,
    };
  }

  // 12. Knowledge / factual QA vs general conversation
  if (hybridIntent === 'GENERAL_KNOWLEDGE' || intel?.category === 'TEACHING_QUERY' || /\?$/.test(text)) {
    return {
      intent: I.GENERAL_QA,
      subIntent: hybridSub || intel?.category || 'FACT',
      confidence: Math.max(0.72, hybridConf, intel?.confidence || 0.65),
      source: hybridAccepted ? `hybrid:${hybrid.source}` : `intelligence:${intel?.basis || 'default'}`,
      requiresDocuments: false,
      requiresTools: false,
      requiresMemory: false,
    };
  }

  return {
    intent: I.GENERAL_QA,
    subIntent: hybridSub || null,
    confidence: Math.max(0.55, hybridConf),
    source: hybridAccepted ? `hybrid:${hybrid.source}` : 'default',
    requiresDocuments: false,
    requiresTools: false,
    requiresMemory: false,
  };
}

/**
 * Prefer a lightweight installed classifier model (e.g., phi4-mini or smallest non-coder completion model)
 * for uncertain hybrid-router LLM fallbacks instead of loading a large 9B/14B model just to classify intent.
 * Gracefully falls back to `resolveGeneralModel` when only one model is installed.
 */
export async function resolveFastClassifierModel({
  configuredModel = '',
  userId = null,
  discover = discoverModels,
  resolveGeneral = resolveGeneralModel,
} = {}) {
  try {
    const models = await discover();
    const eligible = (Array.isArray(models) ? models : []).filter(
      (m) => !m.remote && Array.isArray(m.capabilities) && m.capabilities.includes('completion'),
    );
    if (eligible.length > 1) {
      const cfg = getOptimizationConfig();
      // 1. Prefer configured lightweight classifier tag (e.g. phi4-mini)
      const roleModel = resolveRoleFromModels('classifier', eligible);
      if (roleModel) return roleModel;
      const wanted = String(cfg.models.classifier || '').toLowerCase();
      if (wanted) {
        const direct = eligible.find(
          (m) => m.id.toLowerCase() === wanted || m.id.toLowerCase().startsWith(`${wanted}:`),
        );
        if (direct) return direct.id;
      }
      // 2. Otherwise pick the smallest fast non-coder local model <= 3.5 GB
      const smallFast = eligible
        .filter((m) => m.size > 0 && m.size <= 3.6e9 && !/coder|embed/i.test(m.id))
        .sort((a, b) => a.size - b.size)[0];
      if (smallFast) return smallFast.id;
    }
  } catch {
    // Fall through to standard general model resolver
  }
  return resolveGeneral({ configured: configuredModel || '', userId });
}
