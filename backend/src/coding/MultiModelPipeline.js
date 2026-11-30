import { config } from '../config.js';
import { discoverCodingModels } from './CodingModelAdapter.js';
import { resolveModelRoles } from './ModelRoles.js';
import { ReasoningAgent, tail } from './ReasoningAgent.js';
import { describeScan, scanProject } from './ProjectScanner.js';
import { classifyCodingTask } from './TaskClassifier.js';
import { digest, fail } from './contracts.js';

/**
 * Multi-model coding pipeline layered on the existing CodingAgentService loop:
 *
 *   request → scan → classify → PLAN (reasoner) → IMPLEMENT/PATCH (coder, existing tool loop)
 *   → REVIEW (reasoner) → TEST (existing validation) → ANALYSE (reasoner) → CORRECT (coder)
 *   → … bounded … → FINAL VERIFICATION (existing server-side verify()).
 *
 * The reasoner is advisory: if it is missing, slow or fails, the task continues single-model
 * and says so. Success is never claimed here; verify() decides from executed results only.
 */

export const STAGES = [
  ['scan', 'Project scan', 'system'],
  ['classify', 'Task classification', 'system'],
  ['plan', 'Plan', 'reasoner'],
  ['implement', 'Implement & patch', 'coder'],
  ['review', 'Code review', 'reasoner'],
  ['test', 'Tests & build', 'system'],
  ['analyse', 'Failure analysis', 'reasoner'],
  ['verify', 'Final verification', 'system'],
];
const SKIPPED_FAILURES = new Set(['ISOLATION_UNAVAILABLE', 'NO_TESTS_DISCOVERED']);
const now = () => new Date().toISOString();
const revision = (task) => digest(task.changes.map(({ path, version }) => ({ path, version })));

export class MultiModelPipeline {
  constructor({
    reasoner = new ReasoningAgent(),
    discover = discoverCodingModels,
    scan = scanProject,
    classify = classifyCodingTask,
    maxCorrections = config.codingMaxCorrections || 3,
    maxReviews = 1,
    preferredReasoner = config.codingReasonerModel,
    preferredCoder = config.codingModel,
  } = {}) {
    Object.assign(this, {
      reasoner,
      discover,
      scan,
      classify,
      maxCorrections,
      maxReviews,
      preferredReasoner,
      preferredCoder,
    });
  }

  init(task, { reasonerModel = 'auto', maxCorrections } = {}) {
    task.pipeline = {
      version: 1,
      mode: 'pending',
      requestedReasoner: reasonerModel,
      reasoner: null,
      coder: task.model,
      maxCorrections: maxCorrections || this.maxCorrections,
      corrections: 0,
      reviewRounds: 0,
      stages: STAGES.map(([id, label, role]) => ({ id, label, role, status: 'pending' })),
      scan: null,
      classification: null,
      plan: null,
      analyses: [],
      reviews: [],
      notes: [],
      metrics: [],
    };
    return task.pipeline;
  }

  stage(task, id, status, extra = {}) {
    const stage = task.pipeline?.stages.find((item) => item.id === id);
    if (!stage) return;
    if (status === 'running' && !stage.startedAt) stage.startedAt = now();
    if (['done', 'failed', 'skipped'].includes(status)) stage.endedAt = now();
    Object.assign(stage, { status, ...extra });
  }

  note(task, message) {
    task.pipeline.notes = [...task.pipeline.notes, { message, at: now() }].slice(-20);
    task.events.push({ type: 'pipeline', message, at: now() });
  }

  /** Scan, classify, route models and plan. Never throws for reasoner problems. */
  async prepare(job, save = () => {}) {
    const { task } = job;
    const pipe = task.pipeline || this.init(task);
    const signal = job.controller.signal;
    this.stage(task, 'scan', 'running');
    save();
    const scanned = await this.scan(job.context.files, { signal });
    job.existingPaths = new Set(scanned.paths || []);
    const { paths: _paths, ...scanSummary } = scanned;
    pipe.scan = scanSummary;
    const runtimes = installedRuntimes(job.task);
    pipe.runtimes = runtimes;
    const missing = missingRuntimes(task.goal, runtimes);
    for (const item of missing)
      this.note(
        task,
        `${item.label} is not installed on this PC. Building/running needs it: install it first (${item.hint}), or approve the agent's install request. Code files can still be written.`,
      );
    this.stage(task, 'scan', pipe.scan.error ? 'failed' : 'done', {
      detail: pipe.scan.error || `${pipe.scan.fileCount} files`,
    });
    pipe.classification = this.classify(task.goal, pipe.scan);
    this.stage(task, 'classify', 'done', {
      detail: `${pipe.classification.taskType} · ${pipe.classification.scope.replace('_', ' ')}`,
    });
    save();

    let roles;
    try {
      const discovered = await this.discover({ signal });
      roles = resolveModelRoles(discovered.models || [], {
        coder: task.model,
        reasoner: pipe.requestedReasoner,
        preferredCoder: this.preferredCoder,
        preferredReasoner: this.preferredReasoner,
      });
    } catch (error) {
      if (signal.aborted) throw error;
      roles = { mode: 'single', reasoner: null, reasons: ['Model discovery failed.'] };
    }
    pipe.mode = roles.mode === 'dual' ? 'dual' : 'single';
    pipe.reasoner = roles.reasoner?.id || null;
    for (const reason of roles.reasons || []) this.note(task, reason);

    if (pipe.mode === 'dual') {
      this.stage(task, 'plan', 'running', { model: pipe.reasoner });
      save();
      try {
        const { plan, metrics } = await this.reasoner.plan({
          model: pipe.reasoner,
          counterpart: task.model,
          goal: task.goal,
          scan: describeScan(pipe.scan),
          classification: pipe.classification,
          runtimes,
          conversation: task.conversation || [],
          signal,
        });
        // The planner only sees a summary; the server knows which files really exist.
        for (const file of plan.files)
          if (file.action === 'create' && job.existingPaths?.has(file.path)) {
            file.action = 'modify';
            file.exists = true;
          } else if (
            file.action !== 'create' &&
            job.existingPaths &&
            !job.existingPaths.has(file.path) &&
            file.action !== 'delete'
          ) {
            file.action = 'create';
          }
        pipe.plan = plan;
        pipe.metrics.push(metrics);
        if (plan.steps.length) task.plan = plan.steps;
        this.stage(task, 'plan', 'done', {
          detail: `${plan.steps.length} steps · ${plan.files.length} files`,
        });
      } catch (error) {
        if (signal.aborted) throw error;
        this.degrade(task, 'plan', error);
      }
    } else this.stage(task, 'plan', 'skipped', { detail: 'No reasoning model' });
    this.stage(task, 'implement', 'running', { model: task.model });
    save();
  }

  degrade(task, stageId, error) {
    const pipe = task.pipeline;
    this.stage(task, stageId, 'failed', {
      detail: String(error.code || error.message).slice(0, 120),
    });
    this.note(
      task,
      `Reasoning model ${pipe.reasoner} failed (${error.code || 'error'}); continuing with ${task.model} only.`,
    );
    pipe.mode = 'single';
  }

  /** Compact pipeline state for the coder's observation history. */
  historyEntry(job) {
    const pipe = job.task.pipeline;
    if (!pipe) return {};
    // The plan travels in the task text (always in the prompt); history keeps only feedback.
    const entry = {};
    const analysis = pipe.analyses.at(-1);
    if (analysis && !analysis.resolved)
      entry.failureAnalysis = {
        attempt: `${pipe.corrections}/${pipe.maxCorrections}`,
        rootCause: analysis.rootCause,
        action: analysis.action,
        instructions: analysis.instructions,
        files: analysis.files,
      };
    const review = pipe.reviews.at(-1);
    if (review?.verdict === 'request_changes' && !review.resolved)
      entry.reviewFindings = {
        issues: review.issues.filter((i) => i.severity !== 'minor'),
        instructions: review.instructions,
      };
    return entry;
  }

  /** Request + compact plan. The task text is never trimmed by the coder's context budget. */
  taskText(job) {
    const { task } = job;
    const plan = task.pipeline?.plan;
    if (!plan || (!plan.steps.length && !plan.files.length)) return task.goal;
    const lines = [`Plan from ${task.pipeline.reasoner} (follow in order):`];
    plan.steps.slice(0, 8).forEach((step, i) => lines.push(`${i + 1}. ${step.slice(0, 140)}`));
    if (plan.files.length)
      lines.push(
        'Files: ' +
          plan.files
            .slice(0, 12)
            .map((f) =>
              f.action === 'modify'
                ? `${f.path} (EXISTS: fs.read, then fs.write with its version)`
                : f.action === 'delete'
                  ? `${f.path} (delete)`
                  : `${f.path} (new)`,
            )
            .join('; '),
      );
    if (plan.acceptance.length) lines.push(`Done when: ${plan.acceptance.slice(0, 3).join('; ')}`);
    return `${task.goal}\n\n${lines.join('\n').slice(0, 1400)}`;
  }

  guidance(job) {
    const pipe = job.task.pipeline;
    if (!pipe || (!pipe.plan && !pipe.analyses.length && !pipe.reviews.length)) return '';
    return 'Multi-model: follow plannerPlan from the reasoning model step by step. Files marked EXISTS are already in the project: never write them with expectedVersion "new"; fs.read then fs.write with the observed version, or fs.patch. When failureAnalysis or reviewFindings is present, apply its instructions first, then re-run the failed check. ';
  }

  /**
   * Called before each coder step: a new failed check starts the correction loop.
   * Throws CORRECTION_LIMIT when the bounded loop is exhausted.
   */
  async observe(job, save = () => {}) {
    const { task } = job;
    const pipe = task.pipeline;
    if (!pipe) return;
    const seen = job.pipelineSeen || 0;
    const fresh = task.validation.slice(seen);
    job.pipelineSeen = task.validation.length;
    if (!fresh.length) return;
    if (fresh.some((v) => v.status === 'passed'))
      this.stage(task, 'test', 'running', {
        detail: `${task.validation.filter((v) => v.status === 'passed').length} passed`,
      });
    const failed = fresh
      .filter((v) => v.status === 'failed' && !SKIPPED_FAILURES.has(v.code))
      .at(-1);
    if (!failed) {
      if (pipe.analyses.length) pipe.analyses.at(-1).resolved = true;
      return;
    }
    const command = [failed.executable, ...(failed.args || [])].join(' ');
    this.stage(task, 'test', 'failed', { detail: `${command} → exit ${failed.exitCode ?? '?'}` });
    pipe.corrections += 1;
    if (pipe.corrections > pipe.maxCorrections) {
      this.stage(task, 'analyse', 'failed', { detail: 'Correction limit reached' });
      throw fail(
        'CORRECTION_LIMIT',
        `Stopped after ${pipe.maxCorrections} correction attempts; the last check still fails: ${command} (exit ${failed.exitCode ?? 'unknown'}). ${tail(failed.stderr || failed.message || '', 300)} Changes are kept and can be rolled back from the checkpoint.`,
        409,
      );
    }
    this.stage(task, 'analyse', 'running', {
      model: pipe.mode === 'dual' ? pipe.reasoner : null,
      detail: `Attempt ${pipe.corrections}/${pipe.maxCorrections}`,
    });
    save();
    const failure = {
      command,
      exitCode: failed.exitCode,
      stdout: failed.stdout,
      stderr: failed.stderr || failed.message || '',
      code: failed.code,
    };
    let analysis;
    if (pipe.mode === 'dual') {
      try {
        const result = await this.reasoner.analyseFailure({
          model: pipe.reasoner,
          counterpart: task.model,
          goal: task.goal,
          plan: pipe.plan,
          failure,
          changes: task.changes.map((c) => c.path),
          iteration: pipe.corrections,
          maxIterations: pipe.maxCorrections,
          previous: pipe.analyses,
          signal: job.controller.signal,
        });
        analysis = { ...result.analysis, by: pipe.reasoner };
        pipe.metrics.push(result.metrics);
      } catch (error) {
        if (job.controller.signal.aborted) throw error;
        this.degrade(task, 'analyse', error);
      }
    }
    analysis ||= heuristicAnalysis(failure);
    pipe.analyses.push({ ...analysis, command, exitCode: failure.exitCode, at: now() });
    this.stage(task, 'analyse', 'done', {
      detail: `${analysis.category}: ${analysis.action.replace('_', ' ')}`,
    });
    this.note(
      task,
      `Failure analysis (${analysis.by || 'rules'}): ${analysis.rootCause} → ${analysis.action}`,
    );
    if (analysis.action === 'stop')
      throw fail(
        'CORRECTION_STOPPED',
        `The failure cannot be fixed by changing code: ${analysis.rootCause}`,
        409,
      );
    job.verificationFeedback =
      `${analysis.rootCause} Next: ${analysis.instructions.join(' ')}`.slice(0, 1500);
    this.stage(task, 'implement', 'running', { detail: `Correction ${pipe.corrections}` });
    save();
  }

  /** Reviewer pass before final verification. Returns 'continue' when the coder must fix issues. */
  async review(job, save = () => {}) {
    const { task } = job;
    const pipe = task.pipeline;
    if (!pipe || pipe.mode !== 'dual' || !task.changes.length) return 'skip';
    const rev = revision(task);
    if (pipe.reviews.some((r) => r.revision === rev) || pipe.reviewRounds >= this.maxReviews) {
      if (!pipe.reviews.some((r) => r.revision === rev))
        this.stage(task, 'review', 'skipped', { detail: 'Review limit reached' });
      return 'skip';
    }
    pipe.reviewRounds += 1;
    this.stage(task, 'implement', 'done');
    this.stage(task, 'review', 'running', { model: pipe.reasoner });
    save();
    let budget = 14000;
    const diffs = [];
    for (const change of task.changes.slice(0, 20)) {
      const diff = tail(change.diff || (change.deleted ? '(deleted)' : '(no diff recorded)'), 3500);
      if (budget - diff.length < 0) break;
      budget -= diff.length;
      diffs.push({ path: change.path, diff });
    }
    try {
      const { review, metrics } = await this.reasoner.review({
        model: pipe.reasoner,
        counterpart: task.model,
        goal: task.goal,
        plan: pipe.plan,
        diffs,
        validation: task.validation.map(({ kind, status, exitCode }) => ({
          kind,
          status,
          exitCode,
        })),
        signal: job.controller.signal,
      });
      pipe.metrics.push(metrics);
      pipe.reviews.push({ ...review, revision: rev, by: pipe.reasoner, at: now() });
      this.stage(task, 'review', 'done', {
        detail:
          review.verdict === 'approve'
            ? `Approved${review.issues.length ? ` · ${review.issues.length} minor notes` : ''}`
            : `${review.issues.filter((i) => i.severity !== 'minor').length} issues to fix`,
      });
      if (review.verdict === 'request_changes') {
        job.verificationFeedback = `Code review found issues: ${review.issues
          .filter((i) => i.severity !== 'minor')
          .map((i) => `${i.path ? `${i.path}: ` : ''}${i.message}`)
          .join('; ')}`.slice(0, 1500);
        this.note(task, 'Code review requested changes; the coder is fixing them.');
        this.stage(task, 'implement', 'running', { detail: 'Review fixes' });
        save();
        return 'continue';
      }
    } catch (error) {
      if (job.controller.signal.aborted) throw error;
      this.degrade(task, 'review', error);
    }
    save();
    return 'skip';
  }

  /** Final verification passed (server-side). Records the outcome; never upgrades it. */
  finalize(job, summary) {
    const { task } = job;
    const pipe = task.pipeline;
    if (!pipe) return summary;
    for (const review of pipe.reviews) review.resolved = true;
    for (const analysis of pipe.analyses) analysis.resolved = true;
    for (const id of ['implement', 'test'])
      if (['running', 'pending'].includes(pipe.stages.find((s) => s.id === id)?.status))
        this.stage(task, id, id === 'test' && !task.validation.length ? 'skipped' : 'done');
    for (const id of ['review', 'analyse'])
      if (pipe.stages.find((s) => s.id === id)?.status === 'pending')
        this.stage(task, id, 'skipped');
    this.stage(task, 'verify', 'done', { detail: 'Server-verified' });
    const passed = task.validation.filter((v) => v.status === 'passed').length;
    const parts = [
      pipe.mode === 'dual'
        ? `Planned by ${pipe.reasoner}, implemented by ${task.model}.`
        : `Single-model run with ${task.model}.`,
      pipe.corrections
        ? `${pipe.corrections} correction${pipe.corrections === 1 ? '' : 's'} after failed checks.`
        : '',
      pipe.reviews.length ? `Code review: ${pipe.reviews.at(-1).verdict.replace('_', ' ')}.` : '',
      !passed && task.changes.length ? 'Not tested: no test or build command was executed.' : '',
    ];
    return `${summary} ${parts.filter(Boolean).join(' ')}`.trim();
  }

  abort(task, code) {
    const pipe = task.pipeline;
    if (!pipe) return;
    for (const stage of pipe.stages)
      if (stage.status === 'running') this.stage(task, stage.id, 'failed', { detail: code });
  }
}

/** Runtime availability from the task's own runtime.inspect observation (no extra probing). */
export function installedRuntimes(task) {
  const inspected = (task.state?.state?.attempts || [])
    .filter((a) => a.request?.tool === 'runtime' && a.request?.action === 'inspect')
    .at(-1)?.observation?.data;
  if (!inspected) return null;
  const result = {
    node: inspected.node?.available === true,
    python: inspected.python?.available === true,
  };
  for (const [name, info] of Object.entries(inspected.toolchains || {}))
    result[name] = info?.available === true;
  return result;
}

const RUNTIME_NEEDS = [
  [
    'dotnet',
    '.NET SDK',
    /\basp\.?net\b|\bc#|\bdotnet\b|\.net\b|\bblazor\b/i,
    'winget install Microsoft.DotNet.SDK.8',
  ],
  [
    'java',
    'Java JDK',
    /\bjava\b(?!script)|\bspring\b|\bmaven\b|\bgradle\b/i,
    'winget install Microsoft.OpenJDK.21',
  ],
  ['go', 'Go', /\bgolang\b|\bgo (?:app|program|api|server|module)\b/i, 'winget install GoLang.Go'],
  ['rust', 'Rust', /\brust\b|\bcargo\b/i, 'winget install Rustlang.Rustup'],
];
export function missingRuntimes(goal, runtimes) {
  if (!runtimes) return [];
  return RUNTIME_NEEDS.filter(
    ([name, , pattern]) => pattern.test(goal) && runtimes[name] === false,
  ).map(([name, label, , hint]) => ({ name, label, hint }));
}

/** Rules-based fallback when no reasoning model is available. */
export function heuristicAnalysis(failure) {
  const out = `${failure.stderr || ''}\n${failure.stdout || ''}`;
  const line =
    out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => /error|failed|exception|cannot|not found|assert/i.test(l)) ||
    out.trim().split(/\r?\n/)[0] ||
    `exit code ${failure.exitCode}`;
  const missing = out.match(
    /Cannot find module '([^']+)'|ModuleNotFoundError: No module named '([^']+)'/,
  );
  const category = missing
    ? 'dependency'
    : /SyntaxError|Unexpected token|IndentationError/i.test(out)
      ? 'syntax'
      : /error TS\d+|TypeError/i.test(out)
        ? 'type_error'
        : /assert|expected|FAIL|failing/i.test(out)
          ? 'test_failure'
          : /ENOENT|not recognized|command not found|is not installed/i.test(out)
            ? 'environment'
            : 'unknown';
  const relative = missing && /^[.]/.test(missing[1] || '');
  return {
    rootCause: line.slice(0, 400),
    category,
    action: category === 'dependency' && !relative ? 'install_dependency' : 'fix_code',
    confidence: null,
    instructions: [
      category === 'dependency' && !relative
        ? `Install the missing package ${missing[1] || missing[2]} with deps.install, then re-run ${failure.command}.`
        : `Read the failing output of ${failure.command}, fix the cause in the source files, then re-run it.`,
    ],
    files: [],
    by: null,
  };
}
