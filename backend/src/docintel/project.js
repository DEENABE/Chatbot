import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { summarizeProject } from '../coding/ProjectScanner.js';
import { DocIntelError } from './errors.js';
import { formatNumber } from './analysis.js';

/**
 * Folder / project analysis (read-only). Walks a folder with hard limits, types and
 * sizes every file, finds duplicate files by content hash, detects the project stack
 * generically (manifests + file languages, via the coding agent's ProjectScanner),
 * maps the module structure and produces a report spec. Nothing is written, moved,
 * executed or followed outside the folder (symlinks are skipped). Credential files are
 * listed by name only — their contents are never read.
 */

export const PROJECT_LIMITS = Object.freeze({
  maxFiles: Number(process.env.PROJECT_SCAN_MAX_FILES || 20_000),
  maxDepth: 14,
  maxHashBytes: 8 * 1024 * 1024,
  maxLocBytes: 1024 * 1024,
  timeoutMs: 120_000,
});

const SKIP_DIRS =
  /^(?:node_modules|\.git|\.hg|\.svn|\.ssh|\.aws|\.azure|\.gnupg|\.kube|\.codex|\.agents|\.chanakya-.*|dist|build|out|release|bin|obj|target|\.venv|venv|env|__pycache__|\.next|\.nuxt|\.cache|coverage|\.idea|\.vs|\.vscode|\.gradle|\.terraform|vendor|\.pytest_cache|\.mypy_cache)$/i;
const SENSITIVE =
  /^(?:\.env(?:\..*)?|.*\.(?:pem|key|pfx|p12|kdbx|jks|keystore)|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|credentials?(?:\..*)?|secrets?(?:\..*)?|tokens?(?:\..*)?|vault(?:\..*)?|password-reset-token\.txt|db\.sqlite(?:-wal|-shm)?|db_store\.json|confirmations\.json|local state|login data|cookies|logins\.json)$/i;

const CATEGORIES = [
  ['Code', /\.(?:js|mjs|cjs|jsx|ts|tsx|py|cs|java|kt|kts|go|rs|c|cc|cpp|h|hpp|php|rb|swift|scala|dart|lua|r|m|vue|svelte|ps1|sh|bat|sql)$/i],
  ['Web', /\.(?:html?|css|scss|sass|less)$/i],
  ['Config', /\.(?:json|ya?ml|toml|ini|cfg|conf|xml|env|properties|lock|editorconfig|gitignore|npmrc|nvmrc|csproj|sln|gradle)$|(?:^|\/)(?:Dockerfile|Makefile|Procfile)$/i],
  ['Docs', /\.(?:md|markdown|rst|txt|adoc|pdf|docx?|rtf|pptx?)$/i],
  ['Data', /\.(?:csv|tsv|xlsx?|xlsm|jsonl|ndjson|parquet|db|sqlite)$/i],
  ['Images', /\.(?:png|jpe?g|gif|svg|ico|webp|bmp|tiff?)$/i],
  ['Media', /\.(?:mp3|wav|mp4|mov|avi|mkv|webm)$/i],
  ['Archives', /\.(?:zip|rar|7z|tar|gz|tgz)$/i],
];
const LANG = [
  ['JavaScript', /\.(?:js|mjs|cjs|jsx)$/i],
  ['TypeScript', /\.(?:ts|tsx|mts|cts)$/i],
  ['Python', /\.py$/i],
  ['C#', /\.(?:cs|cshtml|razor)$/i],
  ['Java', /\.java$/i],
  ['Kotlin', /\.kts?$/i],
  ['Go', /\.go$/i],
  ['Rust', /\.rs$/i],
  ['C/C++', /\.(?:c|cc|cpp|h|hpp)$/i],
  ['PHP', /\.php$/i],
  ['Ruby', /\.rb$/i],
  ['SQL', /\.sql$/i],
  ['HTML', /\.html?$/i],
  ['CSS', /\.(?:css|scss|sass|less)$/i],
  ['PowerShell', /\.ps1$/i],
  ['Shell', /\.(?:sh|bat|cmd)$/i],
  ['Vue/Svelte', /\.(?:vue|svelte)$/i],
];
const ENTRY =
  /(?:^|\/)(?:main|index|app|server|program|manage|wsgi|asgi|cli)\.(?:js|mjs|cjs|ts|tsx|py|cs|go|rs|java)$|(?:^|\/)Program\.cs$|(?:^|\/)main\.go$|(?:^|\/)src\/main\.rs$/i;
const TEST =
  /(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.(?:py|go)|[^/]+\.(?:test|spec)\.[cm]?[jt]sx?|[^/]+Tests?\.(?:cs|java))$|(?:^|\/)(?:tests?|__tests__|spec)\//i;
const LAYERS = [
  ['Frontend / UI', /^(?:frontend|client|web|ui|app|public|src\/(?:components|pages|views|ui)|components|pages|views)(?:\/|$)/i],
  ['Backend / API', /^(?:backend|server|api|services?|src\/(?:routes|controllers|api|server))(?:\/|$)/i],
  ['Data / models', /^(?:db|database|models?|schemas?|migrations?|src\/(?:models?|db|schemas?))(?:\/|$)/i],
  ['Tests', /^(?:tests?|__tests__|spec|e2e)(?:\/|$)/i],
  ['Docs', /^(?:docs?|documentation)(?:\/|$)/i],
  ['Scripts / tooling', /^(?:scripts?|tools?|bin|ci|\.github)(?:\/|$)/i],
  ['Config', /^(?:config|conf|settings)(?:\/|$)/i],
];

const within = (root, target) => {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/**
 * Path checks before anything is read: absolute, existing directory, not a drive root,
 * not a Windows/system folder, not the user profile root, not the assistant's own data.
 */
export async function assertReadableProjectRoot(input, { protectedRoots = [], home = process.env.USERPROFILE || process.env.HOME } = {}) {
  const raw = String(input || '').trim().replace(/^["']|["']$/g, '');
  if (!raw || !path.isAbsolute(raw))
    throw new DocIntelError('INVALID_PATH', 'Give the full folder path, for example D:\\projects\\my-app.');
  if (/[\x00-\x1f<>|?*]/.test(raw.slice(2)))
    throw new DocIntelError('INVALID_PATH', 'The folder path contains characters that are not allowed.');
  const resolved = path.resolve(raw);
  if (path.parse(resolved).root === resolved)
    throw new DocIntelError('PATH_NOT_ALLOWED', 'Choose a project folder, not a whole drive.');
  const sys = [process.env.SystemRoot || 'C:\\Windows', process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramData].filter(Boolean);
  for (const p of sys)
    if (within(path.resolve(p), resolved))
      throw new DocIntelError('PATH_NOT_ALLOWED', 'System folders (Windows, Program Files, ProgramData) are not analysed.');
  if (home && path.resolve(home).toLowerCase() === resolved.toLowerCase())
    throw new DocIntelError('PATH_NOT_ALLOWED', 'Choose a folder inside your profile, not the whole profile.');
  for (const p of protectedRoots)
    if (p && within(path.resolve(p), resolved))
      throw new DocIntelError('PATH_NOT_ALLOWED', "This folder holds the assistant's own data. Choose a project folder.");
  let stat;
  try {
    stat = await fs.stat(resolved);
  } catch {
    throw new DocIntelError('NOT_FOUND', `The folder "${resolved}" was not found.`, { status: 404 });
  }
  if (!stat.isDirectory()) throw new DocIntelError('INVALID_PATH', `"${resolved}" is not a folder.`);
  return resolved;
}

async function hashFile(file) {
  const hash = crypto.createHash('sha256');
  await new Promise((resolve, reject) => {
    fsSync.createReadStream(file).on('data', (c) => hash.update(c)).on('error', reject).on('end', resolve);
  });
  return hash.digest('hex');
}

async function countLines(file) {
  const buf = await fs.readFile(file);
  if (buf.includes(0)) return 0;
  let n = buf.length ? 1 : 0;
  for (const b of buf) if (b === 10) n++;
  return n;
}

const categoryOf = (rel) => CATEGORIES.find(([, re]) => re.test(rel))?.[0] || 'Other';
const languageOf = (rel) => LANG.find(([, re]) => re.test(rel))?.[0] || null;

/** Read-only scan of a folder. Returns facts only (no file contents beyond manifests). */
export async function scanFolderTree(
  root,
  { signal, limits = PROJECT_LIMITS, status, protectedRoots = [] } = {},
) {
  const started = Date.now();
  const realRoot = await fs.realpath(root).catch(() => path.resolve(root));
  const blockedDirs = (protectedRoots || [])
    .filter(Boolean)
    .map((p) => path.resolve(p).toLowerCase());
  const isProtected = (candidate) => {
    const norm = path.resolve(candidate).toLowerCase();
    return blockedDirs.some(
      (b) => norm === b || norm.startsWith(b + path.sep),
    );
  };
  const files = [];
  const skippedDirs = new Map();
  const sensitive = [];
  let truncated = false;
  let unreadable = 0;
  async function walk(dir, rel, depth) {
    if (truncated) return;
    if (signal?.aborted) throw new DocIntelError('CANCELLED', 'Cancelled.', { status: 499 });
    if (Date.now() - started > limits.timeoutMs) {
      truncated = true;
      return;
    }
    if (isProtected(dir)) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      unreadable++;
      return;
    }
    for (const e of entries) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) continue;
      const fullChild = path.join(dir, e.name);
      if (isProtected(fullChild)) continue;
      if (e.isDirectory()) {
        if (SKIP_DIRS.test(e.name)) {
          skippedDirs.set(e.name, (skippedDirs.get(e.name) || 0) + 1);
          continue;
        }
        if (depth >= limits.maxDepth) continue;
        await walk(fullChild, childRel, depth + 1);
      } else if (e.isFile()) {
        if (files.length >= limits.maxFiles) {
          truncated = true;
          return;
        }
        let st;
        try {
          st = await fs.lstat(fullChild);
        } catch {
          unreadable++;
          continue;
        }
        // Reject symlinks, NTFS hardlinks (which can escape the workspace), and reparse redirects.
        if (st.isSymbolicLink() || (st.nlink !== undefined && st.nlink > 1)) continue;
        try {
          const realChild = await fs.realpath(fullChild);
          if (!within(realRoot, realChild)) continue;
        } catch {
          unreadable++;
          continue;
        }
        const f = { rel: childRel, name: e.name, ext: path.extname(e.name).toLowerCase(), size: st.size, modified: st.mtime.toISOString().slice(0, 10) };
        if (SENSITIVE.test(e.name)) {
          f.sensitive = true;
          sensitive.push(childRel);
        }
        files.push(f);
        if (files.length % 2000 === 0) status?.(`Scanned ${files.length.toLocaleString('en-IN')} files`);
      }
    }
  }
  await walk(root, '', 0);
  // Duplicates: hash only files that share a size.
  const bySize = new Map();
  for (const f of files) if (f.size > 0 && !f.sensitive && f.size <= limits.maxHashBytes) {
    if (!bySize.has(f.size)) bySize.set(f.size, []);
    bySize.get(f.size).push(f);
  }
  const byHash = new Map();
  for (const group of bySize.values()) {
    if (group.length < 2) continue;
    for (const f of group) {
      try {
        f.hash = await hashFile(path.join(root, ...f.rel.split('/')));
      } catch {
        continue;
      }
      if (!byHash.has(f.hash)) byHash.set(f.hash, []);
      byHash.get(f.hash).push(f);
    }
  }
  const duplicates = [...byHash.values()].filter((g) => g.length > 1).map((g) => ({ size: g[0].size, files: g.map((f) => f.rel) }));
  // Lines of code for code files.
  for (const f of files)
    if (!f.sensitive && f.size <= limits.maxLocBytes && languageOf(f.rel)) {
      try {
        f.lines = await countLines(path.join(root, ...f.rel.split('/')));
      } catch {
        f.lines = 0;
      }
    }
  // Manifests for stack detection (bounded reads, parsed as data only).
  const manifests = {};
  for (const name of ['package.json', 'requirements.txt', 'pyproject.toml', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'go.mod', 'Cargo.toml']) {
    const f = files.find((x) => x.rel === name);
    if (!f || f.size > 200_000) continue;
    try {
      const text = await fs.readFile(path.join(root, name), 'utf8');
      manifests[name] = name.endsWith('.json') ? JSON.parse(text) : text;
    } catch {
      /* unreadable or invalid manifest: stack detection works from file types */
    }
  }
  const csproj = files.find((f) => /\.csproj$/i.test(f.rel) && f.size < 200_000);
  if (csproj)
    try {
      manifests[csproj.rel] = await fs.readFile(path.join(root, ...csproj.rel.split('/')), 'utf8');
    } catch {
      /* ignore */
    }
  return { root, name: path.basename(root), files, skippedDirs: [...skippedDirs.entries()], sensitive, duplicates, truncated, unreadable, manifests, ms: Date.now() - started };
}

/** Facts about a scan: totals, types, languages, structure, stack, entry points, dependencies. */
export function summarizeScan(scan) {
  const totalBytes = scan.files.reduce((n, f) => n + f.size, 0);
  const tally = (key) => {
    const m = new Map();
    for (const f of scan.files) {
      const k = key(f);
      if (!k) continue;
      const e = m.get(k) || { name: k, files: 0, bytes: 0, lines: 0 };
      e.files++;
      e.bytes += f.size;
      e.lines += f.lines || 0;
      m.set(k, e);
    }
    return [...m.values()].sort((a, b) => b.files - a.files || a.name.localeCompare(b.name));
  };
  const categories = tally((f) => categoryOf(f.rel));
  const languages = tally((f) => languageOf(f.rel)).sort((a, b) => b.lines - a.lines || b.files - a.files);
  const extensions = tally((f) => f.ext || '(none)').slice(0, 25);
  const top = tally((f) => (f.rel.includes('/') ? f.rel.split('/')[0] : '(root files)'));
  const stack = summarizeProject(scan.files.map((f) => ({ path: f.rel, type: 'file' })), scan.manifests);
  const pkg = scan.manifests['package.json'];
  const dependencies = pkg && typeof pkg === 'object'
    ? [
        ...Object.entries(pkg.dependencies || {}).map(([n, v]) => [n, String(v), 'runtime']),
        ...Object.entries(pkg.devDependencies || {}).map(([n, v]) => [n, String(v), 'development']),
      ]
    : [];
  const pyDeps = typeof scan.manifests['requirements.txt'] === 'string'
    ? scan.manifests['requirements.txt'].split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => [l.split(/[=<>~!\s]/)[0], l.slice(l.split(/[=<>~!\s]/)[0].length).trim() || '-', 'python'])
    : [];
  const workspaces = Array.isArray(pkg?.workspaces) ? pkg.workspaces : [];
  const layers = LAYERS.map(([name, re]) => ({ name, folders: [...new Set(scan.files.filter((f) => re.test(f.rel)).map((f) => f.rel.split('/').slice(0, f.rel.startsWith('src/') ? 2 : 1).join('/')))] })).filter((l) => l.folders.length);
  const entryPoints = [
    ...(pkg?.main ? [`${pkg.main} (package.json "main")`] : []),
    ...Object.entries(pkg?.scripts || {}).filter(([k]) => /^(?:start|dev|serve)$/.test(k)).map(([k, v]) => `npm run ${k} → ${String(v).slice(0, 80)}`),
    ...scan.files.filter((f) => ENTRY.test(f.rel) && f.rel.split('/').length <= 3).map((f) => f.rel),
  ].slice(0, 20);
  const tests = scan.files.filter((f) => TEST.test(f.rel));
  return {
    name: scan.name,
    files: scan.files.length,
    totalBytes,
    totalLines: scan.files.reduce((n, f) => n + (f.lines || 0), 0),
    categories,
    languages,
    extensions,
    folders: top,
    stack,
    dependencies: [...dependencies, ...pyDeps].slice(0, 200),
    workspaces,
    layers,
    entryPoints,
    tests: tests.length,
    largest: [...scan.files].sort((a, b) => b.size - a.size).slice(0, 12).map((f) => [f.rel, f.size, f.modified]),
    duplicates: scan.duplicates,
    sensitive: scan.sensitive,
    skippedDirs: scan.skippedDirs,
    truncated: scan.truncated,
    unreadable: scan.unreadable,
  };
}

const size = (n) => (n >= 1073741824 ? `${(n / 1073741824).toFixed(2)} GB` : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** Project / folder architecture report spec (for PDF, Word, PowerPoint, Excel). */
export function projectSpec(s, { insights = [] } = {}) {
  const isProject = s.stack.frameworks.length > 0 || s.languages.length > 0 || s.stack.manifests.length > 0;
  const facts = [
    `${s.files.toLocaleString('en-IN')} files, ${size(s.totalBytes)} in total${s.truncated ? ' (scan stopped at the file limit)' : ''}.`,
    ...(s.languages.length ? [`Main language: ${s.languages[0].name} (${s.languages[0].files} files, ${s.languages[0].lines.toLocaleString('en-IN')} lines).`] : []),
    ...(s.stack.frameworks.length ? [`Detected stack: ${s.stack.frameworks.join(', ')}.`] : []),
    `${s.folders.length} top-level folder(s); ${s.tests} test file(s).`,
    ...(s.duplicates.length ? [`${s.duplicates.length} group(s) of identical files (${s.duplicates.reduce((n, d) => n + d.files.length - 1, 0)} redundant copies).`] : []),
  ];
  const charts = [];
  const sections = [{ heading: 'Overview', text: facts.join('\n\n') }];
  if (s.stack.frameworks.length || s.workspaces.length || s.stack.commands)
    sections.push({
      heading: 'Technology stack',
      bullets: [
        ...s.stack.frameworks.map((f) => `Framework / tool: ${f}`),
        ...s.languages.slice(0, 6).map((l) => `${l.name}: ${l.files} files, ${l.lines.toLocaleString('en-IN')} lines`),
        ...(s.workspaces.length ? [`Workspaces: ${s.workspaces.join(', ')}`] : []),
        ...Object.entries(s.stack.commands || {}).filter(([, v]) => v.length).map(([k, v]) => `${k} command: ${v.join(', ')}`),
      ],
    });
  if (s.layers.length)
    sections.push({ heading: 'Architecture layers', bullets: s.layers.map((l) => `${l.name}: ${l.folders.slice(0, 8).join(', ')}`) });
  const tables = [
    { name: 'Structure', columns: ['Folder', 'Files', 'Size (KB)', 'Lines of code'], rows: s.folders.slice(0, 40).map((f) => [f.name, f.files, Math.round(f.bytes / 1024), f.lines]), totals: ['Files', 'Size (KB)', 'Lines of code'] },
    { name: 'File types', columns: ['Category', 'Files', 'Size (KB)'], rows: s.categories.map((c) => [c.name, c.files, Math.round(c.bytes / 1024)]), totals: ['Files', 'Size (KB)'] },
    { name: 'Largest files', columns: ['File', 'Size (KB)', 'Modified'], rows: s.largest.map(([f, b, m]) => [f, Math.round(b / 1024), m]) },
  ];
  sections.push({ heading: 'Folder structure', table: 'Structure' });
  if (s.languages.length) {
    tables.push({ name: 'Languages', columns: ['Language', 'Files', 'Lines of code'], rows: s.languages.map((l) => [l.name, l.files, l.lines]), totals: ['Files', 'Lines of code'] });
    charts.push({ chartType: 'bar', title: 'Lines of code by language', labels: s.languages.slice(0, 12).map((l) => l.name), series: [{ name: 'Lines of code', values: s.languages.slice(0, 12).map((l) => l.lines) }], xTitle: 'Language', yTitle: 'Lines' });
    sections.push({ heading: 'Languages', table: 'Languages', chart: charts.length - 1 });
  }
  if (s.categories.length >= 2) {
    charts.push({ chartType: 'pie', title: 'Files by type', labels: s.categories.slice(0, 8).map((c) => c.name), series: [{ name: 'Files', values: s.categories.slice(0, 8).map((c) => c.files) }] });
    sections.push({ heading: 'File types', table: 'File types', chart: charts.length - 1 });
  } else sections.push({ heading: 'File types', table: 'File types' });
  if (s.entryPoints.length) sections.push({ heading: 'Entry points', bullets: s.entryPoints });
  if (s.dependencies.length) {
    tables.push({ name: 'Dependencies', columns: ['Package', 'Version', 'Kind'], rows: s.dependencies });
    sections.push({ heading: `Dependencies (${s.dependencies.length})`, table: 'Dependencies' });
  }
  sections.push({ heading: 'Largest files', table: 'Largest files' });
  if (s.duplicates.length) {
    tables.push({ name: 'Duplicate files', columns: ['Size (KB)', 'Identical files'], rows: s.duplicates.slice(0, 100).map((d) => [Math.round(d.size / 1024), d.files.join('; ')]) });
    sections.push({ heading: 'Duplicate files', text: 'These files have exactly the same content (SHA-256). Nothing was deleted.', table: 'Duplicate files' });
  }
  const notes = [
    ...(s.sensitive.length ? [`${s.sensitive.length} credential-like file(s) were listed by name only and never read (e.g. ${s.sensitive.slice(0, 3).join(', ')}).`] : []),
    ...(s.skippedDirs.length ? [`Skipped generated/vendor folders: ${s.skippedDirs.map(([n, c]) => `${n}${c > 1 ? ` ×${c}` : ''}`).join(', ')}.`] : []),
    ...(s.unreadable ? [`${s.unreadable} folder(s) could not be read (permissions).`] : []),
    ...(s.truncated ? ['The scan stopped at the file/time limit; totals cover the scanned part only.'] : []),
  ];
  if (notes.length) sections.push({ heading: 'Scan notes', bullets: notes });
  if (insights.length)
    sections.push({ heading: 'Observations', text: '_Written by the local model from the scan facts above; every number was checked against them._', bullets: insights });
  return {
    type: 'report',
    title: `${s.name} — ${isProject ? 'architecture report' : 'folder report'}`,
    subtitle: `${s.files.toLocaleString('en-IN')} files · ${size(s.totalBytes)}${s.languages.length ? ` · ${s.languages.slice(0, 3).map((l) => l.name).join(', ')}` : ''}`,
    sections,
    tables,
    charts,
    metrics: [
      { label: 'Files', value: s.files },
      { label: 'Total size (MB)', value: Math.round((s.totalBytes / 1048576) * 100) / 100 },
      { label: 'Lines of code', value: s.totalLines },
      { label: 'Languages', value: s.languages.length },
      { label: 'Test files', value: s.tests },
      { label: 'Duplicate groups', value: s.duplicates.length },
    ],
    sourceFiles: [s.name],
    analysis: { facts },
  };
}

/** Bounded text search inside a scanned folder (for the coder agent and chat). */
export async function searchFolder(
  root,
  query,
  { scan, signal, protectedRoots = [], maxHits = 100, maxFileBytes = 1024 * 1024 } = {},
) {
  const q = String(query || '').trim().toLowerCase();
  if (q.length < 2) throw new DocIntelError('INVALID_QUERY', 'Search for at least two characters.');
  const s = scan || (await scanFolderTree(root, { signal, protectedRoots }));
  const hits = [];
  for (const f of s.files) {
    if (signal?.aborted) throw new DocIntelError('CANCELLED', 'Cancelled.', { status: 499 });
    if (hits.length >= maxHits) break;
    if (f.sensitive || f.size > maxFileBytes || !/^(?:Code|Web|Config|Docs)$/.test(categoryOf(f.rel)) || /\.(?:pdf|docx?|pptx?)$/i.test(f.rel)) continue;
    let text;
    try {
      const target = path.join(root, ...f.rel.split('/'));
      const st = await fs.lstat(target);
      if (st.isSymbolicLink() || (st.nlink !== undefined && st.nlink > 1)) continue;
      text = await fs.readFile(target, 'utf8');
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length && hits.length < maxHits; i++)
      if (lines[i].toLowerCase().includes(q)) hits.push({ file: f.rel, line: i + 1, text: lines[i].trim().slice(0, 200) });
  }
  return { query, hits, truncated: hits.length >= maxHits };
}

export { formatNumber };
