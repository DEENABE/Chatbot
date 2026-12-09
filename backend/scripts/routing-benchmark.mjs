#!/usr/bin/env node
/**
 * Live per-model latency + memory benchmark for query routing (local Ollama only — config.ollamaUrl, loopback).
 *
 *   node scripts/routing-benchmark.mjs [--out=bench.json] [--tokens=256] [--skip-cold] [--roles=primary_model,...] [--no-embeddings]
 *
 * For each routing role (primary / technical / reasoning / light) it times one cold call (model load included) and
 * one warm call with the same short prompt, and reads RAM/VRAM while the model is resident (Ollama /api/ps size and
 * size_vram, nvidia-smi memory.used). Embedding models are timed on a 16-chunk batch. Models that were not loaded
 * before the run are unloaded afterwards, so the machine is left as it was found.
 *
 * The output's `secondsPerCall` (warm call, by Ollama tag) feeds `node scripts/routing-eval.mjs --calls=<out>`,
 * which turns the routing plan of 60 queries into an estimated latency with routing on and off.
 * Prompts are fixed benchmark text: no user content is read or stored.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../src/config.js';
import { ollamaEndpoint } from '../src/services/inferenceTransport.js';
import { listLoadedModels, unloadModel } from '../src/services/ollamaService.js';
import { readLiveGpuMetrics } from '../src/services/gpuProfile.js';
import { getRoutingConfig } from '../src/orchestration/config.js';

const arg = (name, fallback = null) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const TOKENS = Math.max(32, Math.min(1024, Number(arg('tokens', 256)) || 256));
const OUT = arg('out', path.join('scripts', 'bench-results', `routing-benchmark-${new Date().toISOString().slice(0, 10)}.json`));
const SKIP_COLD = process.argv.includes('--skip-cold');
const ROLES = arg('roles') ? new Set(arg('roles').split(',')) : null; // e.g. --roles=primary_model,light_model
const NO_EMBED = process.argv.includes('--no-embeddings');
const PROMPT = 'Explain in about 120 words how a hash table resolves collisions, with one short example.';
const GiB = 1024 ** 3;

const host = new URL(config.ollamaUrl).hostname;
if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) throw new Error(`Refusing non-loopback Ollama URL: ${config.ollamaUrl}`);

async function api(pathname, body) {
  const res = await fetch(ollamaEndpoint(pathname), {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(15 * 60_000),
  });
  if (!res.ok) throw new Error(`${pathname} → HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

const ms = (ns) => (Number(ns) > 0 ? Math.round(Number(ns) / 1e6) : null);

async function chatOnce(model) {
  const started = Date.now();
  const r = await api('/api/chat', {
    model,
    stream: false,
    keep_alive: '5m',
    messages: [{ role: 'user', content: PROMPT }],
    options: { num_predict: TOKENS, temperature: 0 },
  });
  const wallMs = Date.now() - started;
  return {
    wallMs,
    totalMs: ms(r.total_duration),
    loadMs: ms(r.load_duration),
    promptMs: ms(r.prompt_eval_duration),
    promptTokens: r.prompt_eval_count ?? null,
    outputTokens: r.eval_count ?? null,
    tokensPerSecond: r.eval_count && r.eval_duration ? Number(((r.eval_count / r.eval_duration) * 1e9).toFixed(1)) : null,
  };
}

async function residentFootprint(model) {
  const loaded = await listLoadedModels({ timeoutMs: 5000 }).catch(() => []);
  const entry = loaded.find((m) => (m.name || m.model) === model);
  const gpu = await readLiveGpuMetrics().catch(() => null);
  return {
    sizeGiB: entry?.size ? Number((entry.size / GiB).toFixed(2)) : null,
    vramGiB: entry?.size_vram != null ? Number((entry.size_vram / GiB).toFixed(2)) : null,
    gpuShare: entry?.size && entry?.size_vram != null ? `${Math.round((entry.size_vram / entry.size) * 100)}%` : null,
    gpuMemoryUsedMiB: gpu?.memoryUsedMiB ?? null,
    gpuMemoryTotalMiB: gpu?.memoryTotalMiB ?? null,
    freeRamGiB: Number((os.freemem() / GiB).toFixed(2)),
  };
}

const installed = new Set(((await api('/api/tags')).models || []).map((m) => m.name));
const before = new Set((await listLoadedModels({ timeoutMs: 5000 }).catch(() => [])).map((m) => m.name || m.model));
const routing = getRoutingConfig();
const pick = (tags) => tags.find((t) => installed.has(t)) || null;

const results = { at: new Date().toISOString(), host: { cpus: os.cpus().length, totalRamGiB: Number((os.totalmem() / GiB).toFixed(1)) }, prompt: PROMPT, maxTokens: TOKENS, models: [], embeddings: [], secondsPerCall: {} };
const idle = await residentFootprint('__none__');
results.idle = { gpuMemoryUsedMiB: idle.gpuMemoryUsedMiB, gpuMemoryTotalMiB: idle.gpuMemoryTotalMiB, freeRamGiB: idle.freeRamGiB, loadedBefore: [...before] };
console.log(`Idle: GPU ${idle.gpuMemoryUsedMiB ?? '?'} / ${idle.gpuMemoryTotalMiB ?? '?'} MiB, free RAM ${idle.freeRamGiB} GiB, loaded: ${[...before].join(', ') || 'none'}`);

try {
  for (const [role, def] of Object.entries(routing.roles)) {
    if (ROLES && !ROLES.has(role)) continue;
    const model = pick(def.tags);
    if (!model) {
      results.models.push({ role, model: null, error: 'not installed' });
      continue;
    }
    console.log(`\n[${role}] ${model}`);
    // Cold = not resident when the call starts (unload first only if this run loaded nothing else into it).
    if (!SKIP_COLD && !before.has(model)) await unloadModel(model).catch(() => {});
    let cold = null;
    let warm = null;
    let footprint = null;
    try {
      cold = SKIP_COLD ? null : await chatOnce(model);
      if (cold) console.log(`  cold: ${(cold.wallMs / 1000).toFixed(1)}s (load ${(cold.loadMs ?? 0) / 1000}s, ${cold.tokensPerSecond} tok/s)`);
      footprint = await residentFootprint(model);
      console.log(`  resident: ${footprint.sizeGiB} GiB total, ${footprint.vramGiB} GiB in VRAM (${footprint.gpuShare}), GPU ${footprint.gpuMemoryUsedMiB} MiB, free RAM ${footprint.freeRamGiB} GiB`);
      warm = await chatOnce(model);
      console.log(`  warm: ${(warm.wallMs / 1000).toFixed(1)}s (${warm.outputTokens} tokens, ${warm.tokensPerSecond} tok/s, first-token ≈ ${((warm.loadMs ?? 0) + (warm.promptMs ?? 0)) / 1000}s)`);
      results.secondsPerCall[model] = Number((warm.wallMs / 1000).toFixed(1));
    } catch (error) {
      console.warn(`  failed: ${error.message}`);
    }
    results.models.push({ role, label: def.label, model, cold, warm, footprint });
    if (!before.has(model)) await unloadModel(model).catch(() => {});
  }

  const chunks = Array.from({ length: 16 }, (_, i) => `Benchmark chunk ${i}: a hash table maps keys to buckets; collisions are chained or probed.`);
  for (const [id, def] of Object.entries(NO_EMBED ? {} : routing.embeddings || {})) {
    const model = installed.has(def.tag) ? def.tag : null;
    if (!model) {
      results.embeddings.push({ id, model: def.tag, error: 'not installed' });
      continue;
    }
    const t0 = Date.now();
    const first = await api('/api/embed', { model, input: chunks, keep_alive: '1m' });
    const coldMs = Date.now() - t0;
    const t1 = Date.now();
    await api('/api/embed', { model, input: chunks, keep_alive: '1m' });
    const warmMs = Date.now() - t1;
    const footprint = await residentFootprint(model);
    const dims = first.embeddings?.[0]?.length || null;
    console.log(`\n[${id}] ${model}: 16 chunks cold ${coldMs} ms, warm ${warmMs} ms, ${dims} dims, ${footprint.sizeGiB} GiB`);
    results.embeddings.push({ id, model, dims, coldMs16: coldMs, warmMs16: warmMs, footprint });
    if (!before.has(model)) await unloadModel(model).catch(() => {});
  }
} finally {
  // Leave the machine as found: release anything this run loaded.
  const now = (await listLoadedModels({ timeoutMs: 5000 }).catch(() => [])).map((m) => m.name || m.model);
  for (const m of now) if (!before.has(m)) await unloadModel(m).catch(() => {});
}

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(results, null, 2));
console.log(`\nWrote ${OUT}\nUse it: node scripts/routing-eval.mjs --calls=${OUT}`);
