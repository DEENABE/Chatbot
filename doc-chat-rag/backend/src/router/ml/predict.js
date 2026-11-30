#!/usr/bin/env node
/**
 * Command-line prediction with the active model (loaded once, reused for every line).
 *   node src/router/ml/predict.js "open calculator" "fix my wifi"
 *   echo "translate hello to tamil" | node src/router/ml/predict.js
 * Add --fallback to let uncertain queries use the local model via Ollama (INTENT_ROUTER_QWEN_MODEL or the
 * General model of the default user).
 */
import readline from 'node:readline';
import { createHybridRouter } from '../services/hybridRouter.js';
import { routerConfig } from '../config.js';
import { resolveGeneralModel } from '../../services/modelRouter.js';

const args = process.argv.slice(2);
const allowFallback = args.includes('--fallback');
const queries = args.filter((arg) => arg !== '--fallback');
const router = createHybridRouter({
  config: () => ({ ...routerConfig(), qwen: { ...routerConfig().qwen, enabled: allowFallback } }),
});
const show = async (text) => {
  const r = await router.route(text, {
    allowFallback,
    resolveModel: () => resolveGeneralModel({}),
  });
  console.log(
    JSON.stringify({
      query: text,
      intent: r.intent,
      subIntent: r.subIntent,
      confidence: r.confidence,
      source: r.source,
      decision: r.decision,
      requiresPlanning: r.requiresPlanning,
      steps: r.steps,
      entities: r.entities,
      candidates: r.candidates,
      reasons: r.reasons,
      modelVersion: r.modelVersion,
      latencyMs: r.latencyMs,
    }),
  );
};
if (queries.length) for (const query of queries) await show(query);
else
  for await (const line of readline.createInterface({ input: process.stdin }))
    if (line.trim()) await show(line);
process.exit(0);
