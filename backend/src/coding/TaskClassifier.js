/**
 * Task classifier: a fast, deterministic first pass over the user's request plus the project
 * scan. The Qwen3 planner may refine taskType, but the required checks below are server-owned.
 */

const RULES = [
  [
    'tests',
    /\b(?:write|add|create|generate|improve)\b.{0,40}\b(?:unit|integration|e2e)?\s*tests?\b|\btest coverage\b/i,
  ],
  [
    'bugfix',
    /\b(?:fix|bug|broken|crash(?:es|ing)?|error|exception|failing|fails?|doesn'?t work|not working|issue)\b/i,
  ],
  ['refactor', /\b(?:refactor|clean ?up|restructure|reorganize|rename|extract|simplify|split)\b/i],
  ['api', /\b(?:api|endpoint|route|rest|graphql|controller|crud)\b/i],
  [
    'database',
    /\b(?:sql|query|queries|schema|migration|table|mongodb|mongoose|collection|database|sqlite|postgres)\b/i,
  ],
  ['build', /\b(?:build errors?|lint|type ?check|tsc|compile errors?)\b/i],
  ['feature', /\b(?:add|implement|create|build|develop|support|integrate|feature)\b/i],
];

const STACKS = [
  ['React', /\breact\b|\bjsx\b|\bvite\b/i],
  ['Electron', /\belectron\b/i],
  ['Express', /\bexpress\b|\bnode(?:\.js)?\s+(?:api|server|backend)\b/i],
  ['TypeScript', /\btypescript\b|\b\.tsx?\b/i],
  ['Python', /\bpython\b|\bdjango\b|\bflask\b|\bfastapi\b|\.py\b/i],
  ['SQL', /\bsql\b|\bsqlite\b|\bpostgres|\bmysql\b/i],
  ['ASP.NET', /\basp\.?net\b|\bc#|\bdotnet\b|\.net\b/i],
  ['Java', /\bjava\b(?!script)|\bspring\b|\bmaven\b|\bgradle\b/i],
  ['MongoDB', /\bmongo(?:db|ose)?\b/i],
];

/**
 * @returns {{taskType:string, scope:'new_project'|'existing_project', stacks:string[],
 *   multiFile:boolean, checks:string[], complexity:'small'|'medium'|'large'}}
 */
export function classifyCodingTask(goal, scan = null) {
  const text = String(goal || '');
  const emptyProject = !scan || scan.empty;
  const scope =
    emptyProject ||
    /\b(?:new|from scratch)\b.{0,40}\b(?:project|app|application|website|service)\b/i.test(text)
      ? 'new_project'
      : 'existing_project';
  let taskType = RULES.find(([, pattern]) => pattern.test(text))?.[0] || 'feature';
  if (scope === 'new_project' && ['feature', 'api', 'database'].includes(taskType))
    taskType = 'new_project';
  const stacks = [
    ...new Set([
      ...STACKS.filter(([, pattern]) => pattern.test(text)).map(([name]) => name),
      ...(scan?.frameworks || []).filter((name) =>
        [
          'React',
          'Electron',
          'Express',
          'TypeScript',
          'ASP.NET Core',
          'Spring Boot',
          'MongoDB',
        ].includes(name),
      ),
    ]),
  ];
  const multiFile =
    scope === 'new_project' ||
    /\b(?:full[ -]?stack|frontend and backend|multiple files|across|all files|module|feature)\b/i.test(
      text,
    ) ||
    text.length > 400;
  const checks = [];
  const has = (kind) => (scan?.commands?.[kind] || []).length > 0;
  if (!/\b(?:do not|don't|never|without)\s+(?:run|test|build)/i.test(text)) {
    if (has('test') || ['tests', 'bugfix'].includes(taskType) || /\btests?\b/i.test(text))
      checks.push('tests');
    if (has('build') || /\bbuild\b/i.test(text)) checks.push('build');
    if (has('lint') && /\blint\b/i.test(text)) checks.push('lint');
    if (has('typecheck') && (stacks.includes('TypeScript') || /\btype ?check\b/i.test(text)))
      checks.push('typecheck');
  }
  const complexity =
    multiFile && (scope === 'new_project' || text.length > 600)
      ? 'large'
      : multiFile || text.length > 200
        ? 'medium'
        : 'small';
  return { taskType, scope, stacks, multiFile, checks, complexity };
}
