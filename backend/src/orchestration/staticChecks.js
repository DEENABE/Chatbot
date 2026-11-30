/**
 * @module orchestration/staticChecks
 * @description Deterministic static checks for code produced or supplied in a coding workflow. Nothing is executed:
 * JavaScript is parsed with `node --check` (parse only, in a temp file that is removed), JSON with JSON.parse, and
 * other languages get a bracket/quote balance check. Test execution is NOT done here — running code needs the
 * Developer Studio's one-use approval.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const FENCE = /```([\w+#.-]*)[^\n]*\n([\s\S]*?)```/g;

export function extractCodeBlocks(text, { max = 6 } = {}) {
  const blocks = [];
  for (const m of String(text || '').matchAll(FENCE)) {
    const code = m[2].replace(/\s+$/, '');
    if (code.trim()) blocks.push({ lang: (m[1] || '').toLowerCase(), code });
    if (blocks.length >= max) break;
  }
  return blocks;
}

const JS_LANGS = new Set(['js', 'javascript', 'mjs', 'cjs', 'node', 'nodejs']);

export function bracketBalance(code) {
  const pairs = { ')': '(', ']': '[', '}': '{' };
  const stack = [];
  let quote = null;
  let lineComment = false;
  let blockComment = false;
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    const next = code[i + 1];
    if (lineComment) {
      if (ch === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (ch === '*' && next === '/') {
        blockComment = false;
        i++;
      }
      continue;
    }
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote || (ch === '\n' && quote !== '`' && quote !== '"""')) quote = null;
      continue;
    }
    if ((ch === '/' && next === '/') || ch === '#') {
      lineComment = true;
      continue;
    }
    if (ch === '/' && next === '*') {
      blockComment = true;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if ('([{'.includes(ch)) stack.push(ch);
    else if (pairs[ch]) {
      if (stack.pop() !== pairs[ch]) return { ok: false, detail: `unbalanced '${ch}' near character ${i}` };
    }
  }
  return stack.length ? { ok: false, detail: `${stack.length} unclosed bracket(s)` } : { ok: true, detail: 'brackets balanced' };
}

function nodeCheck(code, { timeoutMs = 8000, module = true } = {}) {
  return new Promise(async (resolve) => {
    const file = path.join(os.tmpdir(), `chanakya-check-${randomUUID()}.${module ? 'mjs' : 'cjs'}`);
    try {
      await fs.writeFile(file, code, 'utf8');
    } catch (error) {
      resolve({ ok: null, detail: `could not stage check: ${error.message}` });
      return;
    }
    const child = spawn(process.execPath, ['--check', file], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stderr.on('data', (d) => {
      if (stderr.length < 4000) stderr += d;
    });
    child.on('close', async (status) => {
      clearTimeout(timer);
      await fs.rm(file, { force: true }).catch(() => {});
      const line = stderr
        .split(/\r?\n/)
        .find((l) => /Error/.test(l)) || stderr.split(/\r?\n/).filter(Boolean).slice(-1)[0] || '';
      resolve(status === 0 ? { ok: true, detail: 'parses' } : { ok: false, detail: line.replace(file, '<code>').slice(0, 300) });
    });
    child.on('error', async (error) => {
      clearTimeout(timer);
      await fs.rm(file, { force: true }).catch(() => {});
      resolve({ ok: null, detail: `checker unavailable: ${error.message}` });
    });
  });
}

/** Run static checks over every fenced code block in `text`. */
export async function runStaticChecks(text, { check = nodeCheck } = {}) {
  const blocks = extractCodeBlocks(text);
  const checks = [];
  for (const [i, block] of blocks.entries()) {
    const name = `block ${i + 1}${block.lang ? ` (${block.lang})` : ''}`;
    if (block.lang === 'json') {
      try {
        JSON.parse(block.code);
        checks.push({ name, status: 'pass', detail: 'valid JSON' });
      } catch (error) {
        checks.push({ name, status: 'fail', detail: `invalid JSON: ${error.message}` });
      }
      continue;
    }
    if (JS_LANGS.has(block.lang)) {
      const usesEsm = /^\s*(?:import\s|export\s)/m.test(block.code);
      const result = await check(block.code, { module: usesEsm || !/\brequire\(/.test(block.code) });
      checks.push({ name, status: result.ok === true ? 'pass' : result.ok === false ? 'fail' : 'skipped', detail: result.detail });
      continue;
    }
    if (['diff', 'patch', 'text', 'txt', 'bash', 'sh', 'powershell', 'ps1', 'cmd', 'md', 'markdown', 'yaml', 'yml', ''].includes(block.lang)) {
      checks.push({ name, status: 'skipped', detail: 'not a checkable source language' });
      continue;
    }
    const balance = bracketBalance(block.code);
    checks.push({ name, status: balance.ok ? 'pass' : 'fail', detail: `${balance.detail} (heuristic)` });
  }
  const failed = checks.filter((c) => c.status === 'fail');
  return {
    ok: failed.length === 0,
    checks,
    summary: blocks.length
      ? `Static checks: ${checks.filter((c) => c.status === 'pass').length} passed, ${failed.length} failed, ${checks.filter((c) => c.status === 'skipped').length} skipped.${failed.length ? ` Failures: ${failed.map((f) => `${f.name}: ${f.detail}`).join('; ')}` : ''}`
      : 'Static checks: no code blocks to check.',
  };
}
