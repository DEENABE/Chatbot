import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import Database from 'better-sqlite3';

import { getDefaultToolExecutionSystem } from '../src/toolExecution/index.js';
import { blocksToHtml } from '../src/docintel/generation.js';
import { toHtml } from '../src/fileagent/documents.js';
import { toCsv } from '../src/fileagent/writers.js';
import { classifyCommand } from '../src/agent/dangerClassifier.js';
import { CODING_TOOLS, codingRisk } from '../src/coding/contracts.js';
import {
  cmakeCommand,
  compilerCommand,
  makeCommand,
  psqlCommand,
} from '../src/coding/ToolchainCommands.js';
import { isPrivateAddress } from '../src/orchestration/webRetrieval.js';
import { isBlockedBrowserHost } from '../../frontend/tools/browser/BrowserPolicy.js';
import { isAppActivelyWorking, isAppBusy } from '../../frontend/src/hooks/idlePolicy.js';
import { migrateAudit } from '../../doc-chat-rag/backend/src/db/auditMigration.js';
import {
  recordAuditEvent,
  verifyAuditChain,
} from '../../doc-chat-rag/backend/src/services/auditService.js';

test('CRIT-01: default JSON-RPC tool system fails closed on file tools and hides them from MCP', async () => {
  const sys = getDefaultToolExecutionSystem();
  const readTool = sys.registry.get('file.read');
  const listTool = sys.registry.get('file.list');
  const docGenTool = sys.registry.get('document.generate');

  assert.equal(readTool.mcpExposed, false);
  assert.equal(listTool.mcpExposed, false);
  assert.equal(docGenTool.mcpExposed, false);

  const response = await sys.dispatcher.dispatch(
    {
      jsonrpc: '2.0',
      id: 'sec-1',
      method: 'file.read',
      params: { path: path.resolve('package.json') },
    },
    { userId: 'test-user', role: 'Admin', origin: 'user' },
  );
  assert.ok(response.error, 'file.read without explicit roots must be denied');
});

test('CRIT-02: Developer Studio build manifests are DANGEROUS and toolchain escapes are blocked', () => {
  const fsWrite = CODING_TOOLS.find((t) => t.name === 'fs.write');
  for (const manifest of [
    'build.gradle',
    'build.gradle.kts',
    'pom.xml',
    'conanfile.py',
    'conanfile.txt',
    'App.csproj',
    'Directory.Build.props',
    'CMakeLists.txt',
    'Makefile',
    'go.mod',
    'vcpkg.json',
    'requirements.txt',
    'setup.py',
  ]) {
    assert.equal(
      codingRisk(fsWrite, { path: manifest }),
      'DANGEROUS',
      `${manifest} must be classified as DANGEROUS`,
    );
  }

  assert.throws(
    () => psqlCommand(['-c', '\\set x `calc`']),
    /meta-command|disallowed|not allowed/i,
  );
  assert.throws(
    () => psqlCommand(['-f', 'a.sql', '-f', 'b.sql']),
    /only one -f/i,
  );
  assert.throws(
    () => compilerCommand(['-include', 'C:\\Windows\\win.ini', 'a.c']),
    /not allowed|inside the project/i,
  );
  assert.throws(
    () => compilerCommand(['--prefix', 'C:\\evil', 'a.c']),
    /other programs|not allowed/i,
  );
  assert.throws(
    () => compilerCommand(['-fplugin=evil.so', 'a.c']),
    /not allowed/i,
  );
  assert.throws(
    () => makeCommand(['SHELL=cmd.exe', 'all']),
    /cannot override|not allowed|variable/i,
  );
  assert.throws(
    () => cmakeCommand(['-DCMAKE_C_COMPILER=evil.exe', '-S', '.', '-B', 'build']),
    /not allowed/i,
  );
});

test('CRIT-03: PDF HTML templates prevent <style> breakout and enforce strict offline CSP', () => {
  const html = blocksToHtml({
    title: 'Report',
    header: 'x";}</style><script>alert(1)</script><style>',
    blocks: [{ type: 'paragraph', text: 'Hello' }],
  });
  assert.ok(html.includes('Content-Security-Policy'), 'blocksToHtml must emit CSP meta');
  assert.ok(html.includes("default-src 'none'"), 'CSP must deny external loads and scripts');
  assert.ok(!html.includes('<script>'), 'header must not break out of <style> tag');

  const simpleHtml = toHtml({ title: 'Report', blocks: [{ type: 'paragraph', text: 'Hi' }] });
  assert.ok(simpleHtml.includes("default-src 'none'"), 'toHtml must emit strict CSP meta');
});

test('CRIT-04: PowerShell dangerClassifier catches backtick obfuscation, aliases, subexpressions, and secrets', () => {
  assert.equal(classifyCommand('R`emove-Item C:\\Windows -Recurse').level, 'blocked');
  assert.equal(classifyCommand('i`ex "calc"').level, 'blocked');
  assert.equal(classifyCommand('rm C:\\Windows\\System32 -Recurse').level, 'blocked');
  assert.equal(classifyCommand('Get-Content backend\\storage\\db.sqlite').level, 'blocked');
  assert.equal(classifyCommand('Get-ChildItem Env:').level, 'blocked');
  assert.notEqual(classifyCommand('Get-Date; $(Start-Process calc)').level, 'read');
  assert.notEqual(classifyCommand('Get-Date | Out-File C:\\tmp\\x.txt').level, 'read');
  assert.equal(classifyCommand('Get-Service').level, 'read');
});

test('HIGH-03 / M10: SSRF guards block full IPv6 private/mapped/NAT64/6to4 ranges and browser local hosts', () => {
  for (const addr of [
    '127.0.0.1',
    '10.1.2.3',
    '169.254.169.254',
    '172.16.0.1',
    '192.168.1.1',
    '::1',
    '::',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    'fe80::1',
    'fe81::1',
    'febf::1',
    'fc00::1',
    'fd12::1',
    'ff02::1',
    '64:ff9b::127.0.0.1',
    '2002:7f00:1::',
  ]) {
    assert.equal(isPrivateAddress(addr), true, `${addr} must be treated as private`);
  }
  assert.equal(isPrivateAddress('8.8.8.8'), false);
  assert.equal(isPrivateAddress('2606:4700:4700::1111'), false);

  for (const host of [
    'localhost',
    '127.0.0.1',
    '169.254.169.254',
    '10.0.0.1',
    '192.168.0.1',
    '[::1]',
    '[fe80::1]',
    '[::ffff:127.0.0.1]',
    'printer.local',
    'metadata.google.internal',
  ]) {
    assert.equal(isBlockedBrowserHost(host), true, `browser must block ${host}`);
  }
  assert.equal(isBlockedBrowserHost('example.com'), false);
});

test('L8: CSV writer neutralizes spreadsheet formula injection while preserving numbers', () => {
  const csv = toCsv({
    columns: ['Name', 'Formula', 'Negative'],
    rows: [
      ['Alice', '=CMD|" /C calc"!A0', '-42.5'],
      ['Bob', '+1+1', '100'],
      ['Carol', '@SUM(A1:A2)', '0'],
    ],
  }).toString('utf8');
  assert.ok(csv.includes("'=CMD|"), 'leading = must be neutralized');
  assert.ok(csv.includes("'+1+1"), 'leading + formula must be neutralized');
  assert.ok(csv.includes("'@SUM(A1:A2)"), 'leading @ formula must be neutralized');
  assert.ok(csv.includes(',-42.5\r\n'), 'pure negative numbers must remain intact');
});

test('L10: idle logout working check ignores unattended approval/choice modals', () => {
  assert.equal(isAppBusy({ pendingConfirmations: [{}] }), true);
  assert.equal(isAppActivelyWorking({ pendingConfirmations: [{}] }), false);
  assert.equal(isAppActivelyWorking({ pendingAppChoices: [{}] }), false);
  assert.equal(isAppActivelyWorking({ pendingSoftwareChoices: [{}] }), false);
  assert.equal(isAppActivelyWorking({ ocrScreenshot: 'data:image/png;base64,xx' }), false);
  assert.equal(isAppActivelyWorking({ isGenerating: true }), true);
  assert.equal(isAppActivelyWorking({ activeToolExecutions: 1 }), true);
});

test('M22: doc-chat-rag verifyAuditChain detects unrecorded leading-row deletion', () => {
  const db = new Database(':memory:');
  db.exec("CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'User');");
  migrateAudit(db);
  const e1 = recordAuditEvent({ category: 'auth', action: 'LOGIN_SUCCESS' }, db, { throwOnError: true });
  recordAuditEvent({ category: 'auth', action: 'LOGOUT' }, db, { throwOnError: true });
  db.prepare('DELETE FROM audit_logs WHERE id = ?').run(e1.id);

  const verdict = verifyAuditChain(db);
  assert.equal(verdict.valid, false);
  assert.equal(verdict.partialHistory, true);
  assert.match(verdict.reason, /truncation|without a recorded prune/i);
  db.close();
});
