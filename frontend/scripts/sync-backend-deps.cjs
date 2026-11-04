/**
 * Keeps the isolated backend runtime (frontend/backend-runtime) and the project's
 * node_modules in step with backend/package.json before a release build.
 *
 * - Nothing to do when every backend dependency is already installed: no network.
 * - Otherwise installs ONLY what is missing with the npm that ships with this Node
 *   (no global npm needed), preferring the local npm cache (--prefer-offline).
 * - Never removes packages; existing native modules (better-sqlite3, lancedb) are kept.
 * Skip with CHANAKYA_NO_DEP_SYNC=1.
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..', '..');
const backendPkgFile = path.join(root, 'backend', 'package.json');
const runtime = path.join(root, 'frontend', 'backend-runtime');
const runtimePkgFile = path.join(runtime, 'package.json');
const log = (m) => console.log(`[deps] ${m}`);

if (process.env.CHANAKYA_NO_DEP_SYNC === '1') {
  log('skipped (CHANAKYA_NO_DEP_SYNC=1)');
  process.exit(0);
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const backendPkg = readJson(backendPkgFile);
const wanted = backendPkg.dependencies || {};
const installed = (dir, name) => fs.existsSync(path.join(dir, 'node_modules', ...name.split('/'), 'package.json'));
const missingIn = (dir) => Object.keys(wanted).filter((name) => !installed(dir, name));
// Workspace installs may place a backend package in backend/node_modules instead of the root.
const missingInProject = () =>
  Object.keys(wanted).filter((name) => !installed(root, name) && !installed(path.join(root, 'backend'), name));

function npmCli() {
  const candidates = [
    process.env.CHANAKYA_NPM_CLI,
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(path.dirname(process.execPath), '..', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ].filter(Boolean);
  const found = candidates.find((c) => fs.existsSync(c));
  if (!found)
    throw new Error(
      `npm was not found next to ${process.execPath}. Install Node.js with npm, or set CHANAKYA_NPM_CLI to npm-cli.js.`,
    );
  return found;
}

function npmInstall(cwd, args, label) {
  log(`${label}: npm ${args.join(' ')}`);
  try {
    execFileSync(process.execPath, [npmCli(), ...args], { cwd, stdio: 'inherit', windowsHide: true });
  } catch {
    throw new Error(
      `${label}: npm install failed. Connect to the internet once (packages not in the local npm cache must be downloaded), then run rebuild.cmd again.`,
    );
  }
}

const sameDeps = (a = {}, b = {}) =>
  JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

try {
  // 1. Project node_modules (used by npm run dev / npm test).
  const missingRoot = missingInProject();
  if (missingRoot.length) {
    log(`project is missing: ${missingRoot.join(', ')}`);
    npmInstall(root, ['install', '--prefer-offline', '--no-audit', '--no-fund'], 'project');
  } else log('project dependencies OK');

  // 2. Isolated backend runtime packed into the installer.
  if (!fs.existsSync(runtime)) fs.mkdirSync(runtime, { recursive: true });
  const runtimePkg = fs.existsSync(runtimePkgFile) ? readJson(runtimePkgFile) : {};
  const missingRuntime = missingIn(runtime);
  if (!sameDeps(runtimePkg.dependencies, wanted) || missingRuntime.length) {
    if (fs.existsSync(runtimePkgFile))
      fs.copyFileSync(runtimePkgFile, `${runtimePkgFile}.before-sync`);
    // The build copies this same file into the runtime; matching it exactly is what the checks require.
    fs.copyFileSync(backendPkgFile, runtimePkgFile);
    if (missingRuntime.length) {
      log(`backend runtime is missing: ${missingRuntime.join(', ')}`);
      npmInstall(runtime, ['install', '--omit=dev', '--prefer-offline', '--no-audit', '--no-fund'], 'backend runtime');
    } else log('backend runtime package list updated (all packages were already installed)');
  } else log('backend runtime dependencies OK');

  const still = [...missingInProject().map((n) => `project:${n}`), ...missingIn(runtime).map((n) => `runtime:${n}`)];
  if (still.length) throw new Error(`still missing after install: ${still.join(', ')}`);
  log('all backend dependencies are installed');
} catch (error) {
  console.error(`[X] ${error.message}`);
  process.exit(1);
}
