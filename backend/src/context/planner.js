/**
 * Task Planner: turns a resolution into an ordered, validated plan of capability steps.
 *
 * The steps come from the task type's pipeline in intents.json (configuration), with the follow-up operation
 * applied first ("context.apply:UPDATE_DATE_RANGE"). Each step is bound to a tool discovered in the tool registry
 * by capability and its arguments (taken from the task slots) are validated against the tool's schema before
 * anything runs. Missing required slots are reported so the orchestrator can ask instead of guessing.
 */
const OUTPUT_FOR_OPERATION = { EXPORT: 'file' };
// Operations that answer about the task instead of producing its result again.
const ANSWER_ONLY = {
  QUERY_OUTPUT: 'text',
  SUPPRESS_TOPIC: 'none',
  RECALL: 'text',
  CLARIFY: 'none',
};
const ANSWER_PIPELINE = ['context.select', 'chat.answer', 'answer.validate'];

export function planTurn(resolution, { registry, tools }) {
  const errors = [];
  const taskType = resolution.appliedIntent || resolution.taskIntent;
  const intent = registry.get(taskType) || registry.get(registry.fallbackIntent);
  const slots = resolution.task?.slots || {};
  const answerOnly = ANSWER_ONLY[resolution.operation];
  const pipeline = answerOnly ? [...ANSWER_PIPELINE] : [...intent.pipeline];
  if (
    resolution.dialogueAct === 'FOLLOW_UP' &&
    resolution.operation &&
    !['QUERY_OUTPUT'].includes(resolution.operation)
  )
    pipeline.unshift(`context.apply:${resolution.operation}`);
  if (resolution.references?.documents?.length && !pipeline.includes('documents.resolve'))
    pipeline.unshift('documents.resolve');
  if (resolution.needs?.crossChat && !pipeline.includes('memory.crossChat'))
    pipeline.unshift('memory.crossChat');

  const steps = pipeline.map((entry) => {
    const [capability, detail] = entry.split(':');
    const tool = tools.discover(capability);
    if (!tool) {
      errors.push(`no tool provides ${capability}`);
      return {
        capability,
        detail: detail || null,
        tool: null,
        route: null,
        args: {},
        status: 'unavailable',
      };
    }
    const args = {};
    for (const key of Object.keys(tool.argsSchema?.properties || {}))
      if (slots[key] !== undefined) args[key] = slots[key];
    if (capability === 'math.evaluate' && resolution.math)
      args.expression = resolution.math.expression;
    const check = tools.validateArgs(tool, args);
    if (!check.valid) errors.push(`${tool.id}: ${check.errors.join('; ')}`);
    return {
      capability,
      detail: detail || null,
      tool: tool.id,
      route: tool.route,
      args,
      status: check.valid ? 'pending' : 'invalid',
    };
  });

  const missing = (intent.required || []).filter((name) => {
    const value = slots[name];
    return (
      value === undefined ||
      value === null ||
      value === '' ||
      (Array.isArray(value) && !value.length)
    );
  });
  return {
    intent: taskType,
    operation: resolution.operation,
    task: resolution.task?.title || null,
    steps,
    expects: answerOnly || OUTPUT_FOR_OPERATION[resolution.operation] || intent.outputKind,
    missing,
    valid: errors.length === 0,
    errors,
  };
}

/** Compact plan for logs and the client (no internals beyond step names). */
export const publicPlanSteps = (plan) =>
  plan.steps.map((step) => (step.detail ? `${step.capability}:${step.detail}` : step.capability));
