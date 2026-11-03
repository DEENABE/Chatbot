#!/usr/bin/env node
/**
 * Live smoke test for the multi-model coding agent against YOUR local Ollama.
 * Run on the Windows machine with Ollama started:
 *
 *   node backend/scripts/multimodel-smoke.mjs
 *
 * It (1) lists installed models via /api/tags + /api/show, (2) resolves the planner/coder
 * roles, (3) asks the reasoning model for a real plan, (4) a real failure analysis and
 * (5) a real code review. Nothing is written to any project and no command is executed.
 * Exit code 0 = every live step returned schema-valid output.
 */
import { discoverCodingModels } from '../src/coding/CodingModelAdapter.js';
import { resolveModelRoles } from '../src/coding/ModelRoles.js';
import { ReasoningAgent } from '../src/coding/ReasoningAgent.js';
import { summarizeProject, describeScan } from '../src/coding/ProjectScanner.js';
import { classifyCodingTask } from '../src/coding/TaskClassifier.js';
import { config } from '../src/config.js';

const step = async (label, fn) => {
  const started = Date.now();
  process.stdout.write(`• ${label} … `);
  try {
    const value = await fn();
    console.log(`ok (${((Date.now() - started) / 1000).toFixed(1)}s)`);
    return value;
  } catch (error) {
    console.log(`FAILED: ${error.code || ''} ${error.message}`);
    process.exitCode = 1;
    return null;
  }
};

const discovery = await step('Discover installed Ollama models', async () => {
  const result = await discoverCodingModels();
  if (!result.connected) throw new Error(result.error || 'Ollama is not reachable');
  return result;
});
if (!discovery) process.exit(1);
console.log(
  `  installed (tools-capable): ${discovery.models.map((m) => m.id).join(', ') || 'none'}`,
);

const roles = resolveModelRoles(discovery.models, {
  preferredCoder: config.codingModel,
  preferredReasoner: config.codingReasonerModel,
});
console.log(`  mode: ${roles.mode}`);
console.log(`  planner/reasoner: ${roles.reasoner?.id || '(none)'}`);
console.log(`  coder: ${roles.coder?.id || '(none)'}`);
for (const reason of roles.reasons) console.log(`  note: ${reason}`);
if (roles.mode !== 'dual') {
  console.log('\nInstall the reasoning model with:  ollama pull qwen3:8b');
  process.exit(roles.mode === 'unavailable' ? 1 : 0);
}

const reasoner = new ReasoningAgent();
const scan = summarizeProject(
  [
    { path: 'package.json', type: 'file' },
    { path: 'src/server.js', type: 'file' },
    { path: 'src/routes/users.js', type: 'file' },
    { path: 'test/users.test.js', type: 'file' },
  ],
  {
    'package.json': {
      scripts: { test: 'node --test', start: 'node src/server.js' },
      dependencies: { express: '^4.21.0' },
    },
  },
);
const goal =
  'Add a GET /api/users/:id endpoint that returns 404 when the user is missing, with tests.';
const plan = await step(`Plan with ${roles.reasoner.id}`, () =>
  reasoner.plan({
    model: roles.reasoner.id,
    counterpart: roles.coder.id,
    goal,
    scan: describeScan(scan),
    classification: classifyCodingTask(goal, scan),
  }),
);
if (plan) {
  console.log(`  ${plan.plan.taskType}: ${plan.plan.summary}`);
  plan.plan.steps.forEach((s, i) => console.log(`   ${i + 1}. ${s}`));
}

const analysis = await step(`Failure analysis with ${roles.reasoner.id}`, () =>
  reasoner.analyseFailure({
    model: roles.reasoner.id,
    counterpart: roles.coder.id,
    goal,
    plan: plan?.plan,
    failure: {
      command: 'npm test',
      exitCode: 1,
      stdout: 'not ok 1 - returns 404 for a missing user',
      stderr:
        'AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n200 !== 404\n    at test/users.test.js:14:10',
    },
    changes: ['src/routes/users.js', 'test/users.test.js'],
    iteration: 1,
    maxIterations: 3,
  }),
);
if (analysis)
  console.log(
    `  ${analysis.analysis.category} → ${analysis.analysis.action}: ${analysis.analysis.rootCause}`,
  );

const review = await step(`Code review with ${roles.reasoner.id}`, () =>
  reasoner.review({
    model: roles.reasoner.id,
    counterpart: roles.coder.id,
    goal,
    plan: plan?.plan,
    diffs: [
      {
        path: 'src/routes/users.js',
        diff: "+router.get('/:id', (req, res) => {\n+  const user = users.find((u) => u.id === req.params.id);\n+  res.json(user);\n+});",
      },
    ],
  }),
);
if (review) {
  console.log(`  verdict: ${review.review.verdict}`);
  for (const issue of review.review.issues) console.log(`   [${issue.severity}] ${issue.message}`);
}
console.log(
  process.exitCode
    ? '\nSmoke test FAILED.'
    : '\nSmoke test passed: live planner, analyst and reviewer work.',
);
