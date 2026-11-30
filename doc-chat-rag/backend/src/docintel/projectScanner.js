/**
 * Project scanner: a bounded, read-only summary of an authorized workspace for the planner.
 * Uses the existing WorkspaceFiles service (same path guard, protected files and checkpoints);
 * it never executes project code. File contents are untrusted data, never instructions.
 */

const IGNORED =
  /(?:^|\/)(?:node_modules|\.git|dist|build|out|release[^/]*|bin|obj|target|\.venv|venv|__pycache__|\.next|\.cache|coverage|\.idea|\.vs)(?:\/|$)/i;

const LANGUAGES = [
  ['TypeScript', /\.(?:ts|tsx|mts|cts)$/i],
  ['JavaScript', /\.(?:js|jsx|mjs|cjs)$/i],
  ['Python', /\.py$/i],
  ['C#', /\.(?:cs|cshtml|razor)$/i],
  ['Java', /\.java$/i],
  ['Kotlin', /\.kts?$/i],
  ['SQL', /\.sql$/i],
  ['Go', /\.go$/i],
  ['Rust', /\.rs$/i],
  ['C/C++', /\.(?:c|cc|cpp|h|hpp)$/i],
  ['HTML', /\.html?$/i],
  ['CSS', /\.(?:css|scss|sass|less)$/i],
];

const MANIFESTS =
  /(?:^|\/)(?:package\.json|tsconfig\.json|requirements\.txt|pyproject\.toml|setup\.py|pytest\.ini|[^/]+\.csproj|[^/]+\.sln|pom\.xml|build\.gradle(?:\.kts)?|go\.mod|Cargo\.toml|docker-compose\.ya?ml|\.eslintrc(?:\.\w+)?|eslint\.config\.\w+|vite\.config\.\w+|electron-builder\.\w+|appsettings\.json)$/i;

const TEST_FILE =
  /(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.(?:py|go)|[^/]+\.(?:test|spec)\.[cm]?[jt]sx?|[^/]+Tests?\.(?:cs|java))$|(?:^|\/)(?:tests?|__tests__|spec)\//i;

const depsOf = (manifest) => ({
  ...(manifest?.dependencies || {}),
  ...(manifest?.devDependencies || {}),
  ...(manifest?.peerDependencies || {}),
});

/** Pure: derive stack facts from a file list plus a few manifest contents. */
export function summarizeProject(entries, manifests = {}) {
  const files = entries
    .filter((entry) => entry && entry.type !== 'directory' && entry.type !== 'dir')
    .map((entry) => String(entry.path || '').replaceAll('\\', '/'))
    .filter((file) => file && !IGNORED.test(file));
  const languages = {};
  for (const file of files)
    for (const [name, pattern] of LANGUAGES)
      if (pattern.test(file)) {
        languages[name] = (languages[name] || 0) + 1;
        break;
      }
  const frameworks = new Set();
  const commands = { test: [], build: [], lint: [], typecheck: [] };
  const pkg = manifests['package.json'];
  const deps = depsOf(pkg);
  const dep = (name) => Object.prototype.hasOwnProperty.call(deps, name);
  if (pkg) {
    if (dep('react')) frameworks.add('React');
    if (dep('electron')) frameworks.add('Electron');
    if (dep('express')) frameworks.add('Express');
    if (dep('vite')) frameworks.add('Vite');
    if (dep('next')) frameworks.add('Next.js');
    if (dep('typescript') || files.some((f) => /(?:^|\/)tsconfig\.json$/.test(f)))
      frameworks.add('TypeScript');
    if (dep('mongodb') || dep('mongoose')) frameworks.add('MongoDB');
    if (dep('better-sqlite3') || dep('sqlite3') || dep('pg') || dep('mysql2') || dep('knex'))
      frameworks.add('SQL database');
    if (dep('jest')) frameworks.add('Jest');
    if (dep('vitest')) frameworks.add('Vitest');
    if (dep('mocha')) frameworks.add('Mocha');
    const scripts = pkg.scripts || {};
    if (scripts.test && !/no test specified/i.test(scripts.test)) commands.test.push('npm test');
    if (scripts.build) commands.build.push('npm run build');
    if (scripts.lint) commands.lint.push('npm run lint');
    if (scripts.typecheck) commands.typecheck.push('npm run typecheck');
    else if (frameworks.has('TypeScript') && dep('typescript'))
      commands.typecheck.push('npx tsc --noEmit');
  }
  const py = [manifests['requirements.txt'], manifests['pyproject.toml']].join('\n');
  if (languages.Python) {
    if (/\bdjango\b/i.test(py)) frameworks.add('Django');
    if (/\bflask\b/i.test(py)) frameworks.add('Flask');
    if (/\bfastapi\b/i.test(py)) frameworks.add('FastAPI');
    if (/\bpymongo\b|\bmotor\b/i.test(py)) frameworks.add('MongoDB');
    if (/\bsqlalchemy\b/i.test(py)) frameworks.add('SQL database');
    const pytest = /\bpytest\b/i.test(py) || files.some((f) => /(?:^|\/)pytest\.ini$/.test(f));
    if (pytest) frameworks.add('pytest');
    commands.test.push(pytest ? 'python -m pytest' : 'python -m unittest discover');
  }
  const csproj = Object.entries(manifests).find(([name]) => /\.csproj$/i.test(name))?.[1] || '';
  if (files.some((f) => /\.(?:csproj|sln)$/i.test(f))) {
    frameworks.add(/Microsoft\.NET\.Sdk\.Web|AspNetCore/i.test(csproj) ? 'ASP.NET Core' : '.NET');
    if (/MongoDB\.Driver/i.test(csproj)) frameworks.add('MongoDB');
    if (/EntityFrameworkCore/i.test(csproj)) frameworks.add('SQL database');
    commands.build.push('dotnet build --no-restore');
    if (/xunit|nunit|MSTest/i.test(csproj) || files.some((f) => /Tests?\.cs$/.test(f)))
      commands.test.push('dotnet test --no-restore');
  }
  const pom = manifests['pom.xml'] || '';
  const gradle = manifests['build.gradle'] || manifests['build.gradle.kts'] || '';
  if (pom || gradle || languages.Java) {
    if (/spring-boot|org\.springframework/i.test(pom + gradle)) frameworks.add('Spring Boot');
    if (/mongodb/i.test(pom + gradle)) frameworks.add('MongoDB');
    if (pom) (commands.test.push('mvn test'), commands.build.push('mvn package'));
    else if (gradle) (commands.test.push('gradle test'), commands.build.push('gradle build'));
  }
  if (languages.SQL) frameworks.add('SQL scripts');
  const tests = files.filter((file) => TEST_FILE.test(file));
  const sortedLanguages = Object.entries(languages)
    .sort((a, b) => b[1] - a[1])
    .map(([name, count]) => ({ name, files: count }));
  return {
    empty: files.length === 0,
    fileCount: files.length,
    languages: sortedLanguages,
    frameworks: [...frameworks],
    manifests: files.filter((file) => MANIFESTS.test(file)).slice(0, 30),
    testFiles: tests.slice(0, 30),
    testFileCount: tests.length,
    commands,
    packageName: typeof pkg?.name === 'string' ? pkg.name.slice(0, 100) : null,
    scripts: pkg?.scripts ? Object.keys(pkg.scripts).slice(0, 20) : [],
    // A short, model-friendly file sample (shallow paths first).
    sample: files
      .slice()
      .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))
      .slice(0, 60),
  };
}

const READ_MANIFESTS = [
  'package.json',
  'requirements.txt',
  'pyproject.toml',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
];

/** Scan through the authorized WorkspaceFiles instance. Never throws for unreadable parts. */
export async function scanProject(files, { signal, maxEntries = 3000 } = {}) {
  let entries = [];
  let truncated = false;
  try {
    const listing = await files.list({ path: '', recursive: true, maxEntries }, { signal });
    entries = Array.isArray(listing?.entries) ? listing.entries : [];
    truncated = Boolean(listing?.truncated);
  } catch (error) {
    if (signal?.aborted) throw error;
    return { ...summarizeProject([]), error: String(error.code || error.message).slice(0, 120) };
  }
  const manifests = {};
  const names = new Set(entries.map((entry) => String(entry.path || '').replaceAll('\\', '/')));
  const csproj = [...names].find((name) => /\.csproj$/i.test(name) && !IGNORED.test(name));
  for (const name of [...READ_MANIFESTS, ...(csproj ? [csproj] : [])]) {
    if (!names.has(name)) continue;
    try {
      const { content } = await files.read({ path: name }, { signal });
      const text = String(content || '').slice(0, 20000);
      manifests[name] = name.endsWith('.json') ? JSON.parse(text) : text;
    } catch (error) {
      if (signal?.aborted) throw error;
    }
  }
  const paths = [...names].filter((name) => name && !IGNORED.test(name)).slice(0, maxEntries);
  // `paths` is for in-memory checks only (create vs modify); callers must not persist it.
  return { ...summarizeProject(entries, manifests), truncated, paths };
}

/** Compact text for model prompts (bounded). */
export function describeScan(scan) {
  if (!scan) return 'Project scan unavailable.';
  if (scan.empty) return 'Empty project folder: create every file from scratch.';
  const parts = [
    `${scan.fileCount} source files${scan.truncated ? ' (listing truncated)' : ''}`,
    scan.languages.length &&
      `languages: ${scan.languages.map((l) => `${l.name}(${l.files})`).join(', ')}`,
    scan.frameworks.length && `stack: ${scan.frameworks.join(', ')}`,
    scan.scripts.length && `npm scripts: ${scan.scripts.join(', ')}`,
    scan.testFileCount && `${scan.testFileCount} test files`,
    Object.entries(scan.commands)
      .filter(([, list]) => list.length)
      .map(([kind, list]) => `${kind}: ${list.join(' | ')}`)
      .join('; '),
    scan.sample.length && `files: ${scan.sample.slice(0, 40).join(', ')}`,
  ];
  return parts.filter(Boolean).join('. ').slice(0, 3500);
}
