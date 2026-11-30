#!/usr/bin/env node
/**
 * End-to-end token, latency, RAG, memory, tool-schema, cache, and quality benchmark
 * for Chanakya AI's real Express /api/chat + /api/upload + SQLite + LanceDB + HybridRouter pipeline.
 *
 * Usage:
 *   node backend/scripts/optimization-benchmark.mjs [--mode=baseline|optimized|compare] [--json=path]
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { estimateTokens } from '../src/lib/chunking/index.js';

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, '').split('=');
    return [k, v ?? 'true'];
  }),
);
const MODE = args.mode || 'baseline';
const JSON_OUT = args.json || '';

if (MODE === 'baseline') {
  process.env.OPT_PIPELINE = 'off';
} else if (MODE === 'optimized') {
  process.env.OPT_PIPELINE = 'on';
}

const benchRoot = path.resolve(process.cwd(), '.astra-tmp');
fs.mkdirSync(benchRoot, { recursive: true });
const dataDir = fs.mkdtempSync(path.join(benchRoot, `chanakya-bench-${MODE}-`));
process.env.APP_DATA_PATH = dataDir;
process.env.INDICTRANS_SERVICE_URL = 'http://127.0.0.1:1';
process.env.TOOL_ENGINE_SESSION_SECRET = 'bench-secret-for-signing-proposals-0123456789';
process.env.INTENT_ROUTER_MODE = 'hybrid';

// Realistic local Ollama model catalog matching Chanakya AI's local deployment.
const INSTALLED = {
  'qwen3:8b': { caps: ['completion', 'tools', 'thinking'], family: 'qwen3', size: 3.8e9, tokPerSec: 34, prefillPerSec: 260, loadMs: 65 },
  'qwen3.5:9b': { caps: ['completion', 'tools', 'vision', 'thinking'], family: 'qwen35', size: 4.4e9, tokPerSec: 26, prefillPerSec: 210, loadMs: 85 },
  'qwen2.5-coder:14b': { caps: ['completion', 'tools'], family: 'qwen2', size: 5.2e9, tokPerSec: 18, prefillPerSec: 140, loadMs: 120 },
  'deepseek-r1:8b': { caps: ['completion', 'thinking'], family: 'qwen3', size: 4.1e9, tokPerSec: 24, prefillPerSec: 200, loadMs: 90 },
  'phi4-mini:latest': { caps: ['completion'], family: 'phi3', size: 2.2e9, tokPerSec: 52, prefillPerSec: 420, loadMs: 35 },
  'gemma4:e2b': { caps: ['completion', 'vision'], family: 'gemma4', size: 2.9e9, tokPerSec: 40, prefillPerSec: 320, loadMs: 45 },
};

// Deterministic bag-of-words embedding simulator for offline RAG similarity
const STOP = new Set(
  'the a an is was were are be been of in on to and or what who how did does do for by it this that with from at as'.split(' '),
);
function embedText(text) {
  const vector = new Array(256).fill(0);
  for (const word of String(text || '').toLowerCase().match(/[a-z0-9]+/g) || []) {
    if (STOP.has(word) || word.length < 3) continue;
    const stem = word.slice(0, 5);
    let h = 0;
    for (const c of stem) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    vector[h % 256] += 1;
  }
  const norm = Math.hypot(...vector) || 1;
  return vector.map((v) => v / norm);
}

// Track every Ollama call
const ollamaCalls = [];
let activeLoadedModel = null;

function serializeRequestTokens(body) {
  let text = '';
  if (Array.isArray(body.messages)) {
    text += body.messages.map((m) => `${m.role}:${m.content || ''}`).join('\n');
  }
  if (body.system) text += `\n${body.system}`;
  if (body.prompt) text += `\n${body.prompt}`;
  const msgTokens = estimateTokens(text);
  const toolTokens = Array.isArray(body.tools) && body.tools.length
    ? estimateTokens(JSON.stringify(body.tools))
    : 0;
  return { msgTokens, toolTokens, totalInputTokens: msgTokens + toolTokens };
}

function generateRealisticReply(body) {
  const lastUser = Array.isArray(body.messages)
    ? [...body.messages].reverse().find((m) => m.role === 'user')?.content || ''
    : body.prompt || '';
  const allText = Array.isArray(body.messages)
    ? body.messages.map((m) => String(m.content || '')).join('\n')
    : `${body.system || ''}\n${body.prompt || ''}`;
  const numPredict = Number(body.options?.num_predict) || 0;

  // Choose realistic reply content + length constrained by num_predict (simulating real LLM verbosity)
  let reply = '';
  if (/what is dns|explain.*dns/i.test(lastUser)) {
    reply =
      'DNS (Domain Name System) translates human-readable domain names like example.com into IP addresses so computers can locate servers on a network.';
    if (!numPredict || numPredict > 600) {
      reply +=
        ' It operates as a hierarchical distributed database starting from root nameservers, then TLD servers, down to authoritative nameservers, with local recursive resolvers caching responses according to each record TTL to reduce network round-trips across global internet traffic.';
    }
  } else if (/what is my name/i.test(lastUser)) {
    const match = allText.match(/Name:\s*([A-Za-z]+)/i);
    reply = match
      ? `Your name is ${match[1]}.`
      : 'I do not have your name saved in this conversation.';
  } else if (/database.*using|which database|project stack/i.test(lastUser)) {
    const hasPg = /postgresql|postgres/i.test(allText);
    const hasLance = /lancedb/i.test(allText);
    const hasRedis = /redis/i.test(allText);
    reply = hasPg || hasLance
      ? `Based on our project discussion, we chose ${hasPg ? 'PostgreSQL' : ''}${hasPg && hasLance ? ' with ' : ''}${hasLance ? 'LanceDB' : ''}${hasRedis ? ' and Redis for caching' : ''} for the Atlas analytics service.`
      : 'I could not find the database choice in the provided context.';
  } else if (/q3.*revenue|northwind.*2025.*revenue|revenue.*2025/i.test(lastUser)) {
    const hasRev = /84\.5\s*crore/i.test(allText);
    const hasMargin = /21\.4\s*(?:%|percent)/i.test(allText);
    reply = hasRev
      ? `Northwind Energy reported Q3 2025 revenue of 84.5 crore INR${hasMargin ? ' with an operating margin of 21.4%' : ''} [Source 1].`
      : 'The revenue figure was not found in the supplied sources.';
  } else if (/operational\s+risks.*financial|financial.*operational\s+risks/i.test(lastUser)) {
    const hasRev = /84\.5\s*crore/i.test(allText);
    const hasGrid = /grid\s+interconnection/i.test(allText);
    const hasBattery = /lithium/i.test(allText);
    reply = `Northwind Energy Findings [Source 1]:\n- Revenue: ${hasRev ? '84.5 crore INR (operating margin 21.4%)' : 'N/A'}\n- Operational Risks: ${hasGrid ? 'Grid interconnection delays in Tamil Nadu' : ''}${hasBattery ? ' and lithium cell import tariff volatility' : ''}.`;
  } else if (/binary search|rate limiter|lru cache|typescript/i.test(lastUser)) {
    reply =
      '```js\nexport class LRUCache {\n  constructor(limit = 100) { this.limit = limit; this.map = new Map(); }\n  get(k) { if (!this.map.has(k)) return undefined; const v = this.map.get(k); this.map.delete(k); this.map.set(k, v); return v; }\n  set(k, v) { if (this.map.has(k)) this.map.delete(k); else if (this.map.size >= this.limit) this.map.delete(this.map.keys().next().value); this.map.set(k, v); }\n}\n```\nThis O(1) LRU cache relies on JavaScript `Map` insertion order.';
  } else if (/cpu|process/i.test(lastUser) && Array.isArray(body.tools) && body.tools.length) {
    return {
      text: '',
      toolCalls: [
        {
          id: 'tc-proc-1',
          type: 'function',
          function: { name: 'process_list', arguments: { sortBy: 'cpu', limit: 10 } },
        },
      ],
    };
  } else if (/wi-?fi.*disconnect/i.test(lastUser)) {
    reply =
      'Frequent Wi-Fi disconnections on Windows are typically caused by adapter power saving, outdated WLAN drivers, or DHCP lease drops. Check Device Manager -> Network Adapters -> Power Management, run `netsh wlan show wlanreport`, and reset Winsock if needed.';
  } else if (/translate.*tamil/i.test(lastUser)) {
    reply = 'காலை வணக்கம், நீங்கள் எப்படி இருக்கிறீர்கள்? (Good morning, how are you?)';
  } else if (/ice float/i.test(lastUser)) {
    reply =
      'Ice floats on water because hydrogen bonds arrange frozen water molecules into an open hexagonal crystal lattice, making ice about 9% less dense than liquid water.';
    if (!numPredict || numPredict > 600) {
      reply +=
        ' As liquid water cools below 4 degrees Celsius, its molecules slow down enough to form stable hydrogen bonds that hold them farther apart than in the liquid phase, so the same mass occupies a larger volume and experiences buoyant force equal to the weight of displaced liquid water.';
    }
  } else if (/microservices.*monolith/i.test(lastUser)) {
    reply =
      '## Recommendation\nStart with a **modular monolith** for a 5-person startup.\n\n### Trade-offs\n- **Cost**: Single deployable avoids Kubernetes/service-mesh overhead.\n- **Latency**: In-process calls eliminate network serialization hops.\n- **Reliability**: Fewer distributed failure modes; extract services only when team or scaling bottlenecks require it.';
  } else {
    reply = 'Here is the direct answer based on the provided context.';
  }

  // Enforce simulated num_predict cap cleanly on word/char boundary
  if (numPredict > 0) {
    const maxChars = Math.max(80, numPredict * 3.8);
    if (reply.length > maxChars) reply = reply.slice(0, maxChars).trim();
  }
  return { text: reply, toolCalls: [] };
}

const ollama = http.createServer((request, response) => {
  const chunks = [];
  request.on('data', (c) => chunks.push(c));
  request.on('end', async () => {
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const json = (v) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(v));
    };
    if (request.url === '/api/tags') {
      return json({
        models: Object.entries(INSTALLED).map(([name, info]) => ({
          name,
          digest: `d-${name}`,
          size: info.size,
        })),
      });
    }
    if (request.url === '/api/show') {
      const entry = INSTALLED[body.model];
      return entry
        ? json({
            capabilities: entry.caps,
            model_info: { 'x.context_length': 32768 },
            details: { family: entry.family, parameter_size: '8B', quantization_level: 'Q4_K_M' },
          })
        : (response.writeHead(404), response.end('{"error":"not found"}'));
    }
    if (request.url === '/api/ps') {
      return json({
        models: activeLoadedModel
          ? [{ name: activeLoadedModel, size: INSTALLED[activeLoadedModel]?.size || 4e9, size_vram: 4e9 }]
          : [],
      });
    }
    if (request.url === '/api/embed') {
      const input = Array.isArray(body.input) ? body.input : [body.input];
      ollamaCalls.push({ endpoint: '/api/embed', count: input.length, ms: 4 * input.length });
      return json({ embeddings: input.map(embedText) });
    }
    if (request.url === '/api/embeddings') {
      ollamaCalls.push({ endpoint: '/api/embeddings', count: 1, ms: 4 });
      return json({ embedding: embedText(body.prompt) });
    }
    if (request.url === '/api/generate') {
      const spec = INSTALLED[body.model] || INSTALLED['qwen3.5:9b'];
      const { totalInputTokens } = serializeRequestTokens(body);
      const loadMs = activeLoadedModel === body.model ? 0 : spec.loadMs;
      activeLoadedModel = body.model;
      const prefillMs = Math.round((totalInputTokens / spec.prefillPerSec) * 1000);
      const outText = JSON.stringify({
        intent: 'GENERAL_KNOWLEDGE',
        subIntent: 'FACT',
        confidence: 0.78,
        entities: {},
        steps: [],
      });
      const outTokens = estimateTokens(outText);
      const evalMs = Math.round((outTokens / spec.tokPerSec) * 1000);
      ollamaCalls.push({
        endpoint: '/api/generate',
        model: body.model,
        inputTokens: totalInputTokens,
        outputTokens: outTokens,
        toolTokens: 0,
        toolCount: 0,
        numCtx: body.options?.num_ctx || 8192,
        numPredict: body.options?.num_predict || null,
        simTtftMs: loadMs + prefillMs,
        simTotalMs: loadMs + prefillMs + evalMs,
      });
      return json({
        response: outText,
        done: true,
        prompt_eval_count: totalInputTokens,
        eval_count: outTokens,
        load_duration: loadMs * 1e6,
        prompt_eval_duration: prefillMs * 1e6,
        eval_duration: evalMs * 1e6,
        total_duration: (loadMs + prefillMs + evalMs) * 1e6,
      });
    }
    if (request.url === '/api/chat') {
      const spec = INSTALLED[body.model] || INSTALLED['qwen3.5:9b'];
      const { msgTokens, toolTokens, totalInputTokens } = serializeRequestTokens(body);
      const loadMs = activeLoadedModel === body.model ? 0 : spec.loadMs;
      activeLoadedModel = body.model;
      // Realistic local prefill latency scales with input tokens + KV allocation overhead for num_ctx
      const ctxOverheadMs = Math.round(((body.options?.num_ctx || 8192) / 8192) * 18);
      const prefillMs = Math.max(8, Math.round((totalInputTokens / spec.prefillPerSec) * 1000) + ctxOverheadMs);
      const { text: reply, toolCalls } = generateRealisticReply(body);
      const outTokens = reply ? estimateTokens(reply) : toolCalls.length ? 28 : 5;
      const evalMs = Math.max(5, Math.round((outTokens / spec.tokPerSec) * 1000));

      ollamaCalls.push({
        endpoint: '/api/chat',
        model: body.model,
        msgTokens,
        toolTokens,
        inputTokens: totalInputTokens,
        outputTokens: outTokens,
        toolCount: Array.isArray(body.tools) ? body.tools.length : 0,
        numCtx: body.options?.num_ctx || 8192,
        numPredict: body.options?.num_predict || null,
        simTtftMs: loadMs + prefillMs,
        simTotalMs: loadMs + prefillMs + evalMs,
        tokPerSec: spec.tokPerSec,
      });

      if (body.stream === false) {
        return json({
          message: { role: 'assistant', content: reply, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
          done: true,
          prompt_eval_count: totalInputTokens,
          eval_count: outTokens,
        });
      }
      response.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (toolCalls.length) {
        response.write(`${JSON.stringify({ message: { role: 'assistant', content: '', tool_calls: toolCalls }, done: false })}\n`);
      } else {
        for (const piece of reply.match(/.{1,32}/gs) || ['']) {
          response.write(`${JSON.stringify({ message: { role: 'assistant', content: piece }, done: false })}\n`);
        }
      }
      response.end(
        `${JSON.stringify({
          done: true,
          prompt_eval_count: totalInputTokens,
          eval_count: outTokens,
          load_duration: loadMs * 1e6,
          prompt_eval_duration: prefillMs * 1e6,
          eval_duration: evalMs * 1e6,
          total_duration: (loadMs + prefillMs + evalMs) * 1e6,
        })}\n`,
      );
      return;
    }
    response.writeHead(404);
    response.end('{}');
  });
});

await new Promise((resolve) => ollama.listen(0, '127.0.0.1', resolve));
process.env.OLLAMA_URL = `http://127.0.0.1:${ollama.address().port}`;

const { default: express } = await import('express');
const { chatRouter } = await import('../src/routes/chat.js');
const { uploadRouter } = await import('../src/routes/upload.js');
const { db } = await import('../src/services/db.js');
const { createSession } = await import('../src/services/sessionService.js');
const { memoryManager } = await import('../src/memory/runtime.js');
const { addMemory } = await import('../src/services/memoryService.js');
const { makePdf } = await import('../test/docintel/fixtures.mjs');

const userId = crypto.randomUUID();
db.prepare(
  "INSERT INTO users (id, username, displayName, passwordHash, salt) VALUES (?, 'bench', 'Benchmark User', 'x', 'y')",
).run(userId);
const { token } = createSession(userId);

// Seed user profile, semantic, and project memories
memoryManager.longTerm.saveLongTermMemory(
  userId,
  { key: 'profile.name', value: 'Deena', category: 'fact' },
  { explicit: true, correction: true, origin: 'user' },
);
memoryManager.longTerm.saveLongTermMemory(
  userId,
  { key: 'profile.role', value: 'Principal Systems Architect', category: 'fact' },
  { explicit: true, correction: true, origin: 'user' },
);
memoryManager.longTerm.saveLongTermMemory(
  userId,
  { key: 'project.atlas_db', value: 'Atlas analytics service uses PostgreSQL with LanceDB and Redis for caching', category: 'project' },
  { explicit: true, correction: true, origin: 'user' },
);
await addMemory(userId, 'Atlas deployment target is Windows 11 local desktop with 16GB RAM.', 'project');

const app = express();
app.use(express.json({ limit: '10mb' }));
app.use('/api/upload', uploadRouter);
app.use('/api/chat', chatRouter);
const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const base = `http://127.0.0.1:${server.address().port}`;

// Build realistic 65-tool Windows catalog matching frontend/tools/security/ToolRegistry.js
const TOOL_CATALOG = [
  ['app', 'openApp', 'Resolve and open an installed Windows application by name from the local registry. Never invent executable paths or shell commands.', { query: { type: 'string', description: 'Application name to open' } }, ['query']],
  ['app', 'closeApp', 'Close a running Windows application window safely. Requires user confirmation for unsaved work.', { query: { type: 'string', description: 'Application name to close' } }, ['query']],
  ['app', 'listApps', 'List all discovered installed Windows applications on this host machine with aliases.', { query: { type: 'string', description: 'Optional search filter for applications' }, limit: { type: 'number', description: 'Maximum applications to return' } }, []],
  ['app', 'describeApp', 'Return capability metadata and user-configured permission level for an application.', { query: { type: 'string', description: 'Application name' } }, ['query']],
  ['app', 'focusApp', 'Bring an already open Windows application window to the foreground focus.', { query: { type: 'string', description: 'Application name' } }, ['query']],
  ['app', 'resolveTarget', 'Resolve a file, folder, or URL target from user path or configured aliases.', { query: { type: 'string', description: 'Target name or path' }, type: { type: 'string', description: 'Target type enum', enum: ['FILE', 'FOLDER', 'URL', 'UNKNOWN'] } }, ['query']],
  ['app', 'openWithTarget', 'Open a verified resolved target inside a specific installed application.', { app: { type: 'string', description: 'Target application' }, target: { type: 'string', description: 'Resolved target path' } }, ['app']],
  ['process', 'list', 'List currently running Windows processes with CPU, memory usage, and PID information.', { sortBy: { type: 'string', description: 'Sort criterion for process list', enum: ['cpu', 'memory', 'name', 'pid'] }, limit: { type: 'number', description: 'Maximum number of processes to return' } }, []],
  ['process', 'getProcess', 'Inspect detailed metrics for a specific Windows process by PID or name.', { pid: { type: 'number', description: 'Process identifier' } }, ['pid']],
  ['process', 'kill', 'Terminate a running Windows process by PID. Destructive action requiring explicit user confirmation.', { pid: { type: 'number', description: 'Process identifier to terminate' }, force: { type: 'boolean', description: 'Force terminate flag' } }, ['pid']],
  ['hardware', 'systemInfo', 'Retrieve Windows OS version, hostname, CPU architecture, and installed physical memory totals.', {}, []],
  ['hardware', 'cpuUsage', 'Measure current real-time CPU utilization percentage across all logical cores.', {}, []],
  ['hardware', 'memoryUsage', 'Retrieve current physical RAM consumption, free memory, and pagefile usage.', {}, []],
  ['hardware', 'diskInfo', 'List all mounted Windows logical drives with capacity, free space, and filesystem type.', {}, []],
  ['hardware', 'gpuInfo', 'Inspect installed GPU adapters, driver versions, and reported adapter memory.', {}, []],
  ['hardware', 'batteryInfo', 'Inspect laptop battery charge percentage, charging status, and estimated runtime.', {}, []],
  ['hardware', 'networkAdapters', 'List physical and virtual network adapters with operational connection status.', {}, []],
  ['network', 'ping', 'Send ICMP echo requests to a host and return round-trip latency and packet loss statistics.', { host: { type: 'string', description: 'Target hostname or IP address' }, count: { type: 'number', description: 'Number of ping packets' } }, ['host']],
  ['network', 'ipConfig', 'Retrieve IPv4/IPv6 addresses, subnet masks, default gateways, and DNS servers.', {}, []],
  ['network', 'dnsLookup', 'Resolve domain names to IP addresses using the local DNS resolver.', { domain: { type: 'string', description: 'Domain name to resolve' } }, ['domain']],
  ['network', 'netstat', 'List active TCP/UDP network connections and listening ports.', { state: { type: 'string', description: 'Connection state filter' } }, []],
  ['network', 'traceroute', 'Trace network routing hops to a target host.', { host: { type: 'string', description: 'Target host' } }, ['host']],
  ['services', 'list', 'List Windows system services with current running state and startup type.', { status: { type: 'string', description: 'Optional status filter' } }, []],
  ['services', 'getStatus', 'Inspect detailed status and startup configuration of a specific Windows service.', { name: { type: 'string', description: 'Windows service name' } }, ['name']],
  ['services', 'restart', 'Restart a non-protected Windows service. Requires explicit user confirmation.', { name: { type: 'string', description: 'Windows service name' } }, ['name']],
  ['services', 'start', 'Start a stopped Windows service. Requires confirmation.', { name: { type: 'string', description: 'Windows service name' } }, ['name']],
  ['services', 'stop', 'Stop a running Windows service. Destructive; requires user confirmation.', { name: { type: 'string', description: 'Windows service name' } }, ['name']],
  ['file', 'listDir', 'List files and subdirectories inside an approved directory path.', { path: { type: 'string', description: 'Approved directory path' }, recursive: { type: 'boolean', description: 'List recursively' } }, ['path']],
  ['file', 'readFile', 'Read UTF-8 text contents from a file inside an approved directory path.', { path: { type: 'string', description: 'Approved file path' } }, ['path']],
  ['file', 'fileInfo', 'Retrieve file size, timestamps, and attributes for an approved file path.', { path: { type: 'string', description: 'Approved file path' } }, ['path']],
  ['file', 'searchFiles', 'Search for files matching a glob or substring pattern within an approved directory.', { path: { type: 'string', description: 'Root search directory' }, pattern: { type: 'string', description: 'Filename pattern' } }, ['path', 'pattern']],
  ['file', 'createDirectory', 'Create a new directory inside an approved folder root.', { path: { type: 'string', description: 'New directory path' } }, ['path']],
  ['file', 'copyFile', 'Copy a file between approved paths. Requires confirmation on overwrite.', { source: { type: 'string', description: 'Source file path' }, destination: { type: 'string', description: 'Destination path' } }, ['source', 'destination']],
  ['file', 'moveFile', 'Move or rename a file between approved paths. Requires user confirmation.', { source: { type: 'string', description: 'Source path' }, destination: { type: 'string', description: 'Destination path' } }, ['source', 'destination']],
  ['file', 'deleteFile', 'Permanently delete a file at an approved path. Destructive; requires explicit confirmation.', { path: { type: 'string', description: 'File path to delete' } }, ['path']],
  ['explorer', 'listDrives', 'List mounted drives visible in Windows File Explorer.', {}, []],
  ['explorer', 'openLocation', 'Open a verified directory path in Windows File Explorer.', { path: { type: 'string', description: 'Directory path' } }, ['path']],
  ['explorer', 'calculateFolderSize', 'Calculate total disk size of files inside a folder.', { path: { type: 'string', description: 'Directory path' } }, ['path']],
  ['systemSettings', 'list', 'List all supported Windows system settings with current values, allowed ranges, and confirmation/admin flags.', {}, []],
  ['systemSettings', 'get', 'Read the current value of one Windows system setting by its canonical ID.', { id: { type: 'string', description: 'Setting identifier' } }, ['id']],
  ['systemSettings', 'set', 'Change a reversible Windows user setting (brightness, volume, dark mode, timeouts) and verify by read-back.', { id: { type: 'string', description: 'Setting ID' }, enabled: { type: 'boolean', description: 'Toggle value' }, level: { type: 'number', description: 'Numeric level' }, option: { type: 'string', description: 'Option choice' } }, ['id']],
  ['systemSettings', 'setConfirmed', 'Change a sensitive or admin-elevated Windows setting (Wi-Fi, Bluetooth, Firewall, Privacy, Power actions). Always requires user confirmation and may trigger UAC.', { id: { type: 'string', description: 'Setting ID' }, enabled: { type: 'boolean', description: 'Toggle value' }, level: { type: 'number', description: 'Numeric level' }, option: { type: 'string', description: 'Option choice' } }, ['id']],
  ['registry', 'getValue', 'Read a Windows Registry key value safely (read-only).', { keyPath: { type: 'string', description: 'Registry key path' }, valueName: { type: 'string', description: 'Registry value name' } }, ['keyPath', 'valueName']],
  ['registry', 'listKeys', 'List subkeys and value names under a Windows Registry path.', { keyPath: { type: 'string', description: 'Registry key path' } }, ['keyPath']],
  ['browser', 'openBrowser', 'Launch the managed browser session for web navigation.', {}, []],
  ['browser', 'navigate', 'Navigate the managed browser to an HTTP/HTTPS URL.', { url: { type: 'string', description: 'Target web URL' } }, ['url']],
  ['browser', 'search', 'Run a web search inside the managed browser.', { query: { type: 'string', description: 'Search terms' } }, ['query']],
  ['browser', 'readText', 'Extract visible text from the current browser page.', {}, []],
  ['browser', 'click', 'Click an observed element in the managed browser DOM by opaque element ID.', { elementId: { type: 'string', description: 'Observed DOM element ID' } }, ['elementId']],
  ['browser', 'type', 'Type text into an observed input field in the managed browser DOM.', { elementId: { type: 'string', description: 'Observed input element ID' }, text: { type: 'string', description: 'Text to enter' } }, ['elementId', 'text']],
  ['desktop', 'open', 'Open a desktop application window and capture initial UI accessibility observation.', { query: { type: 'string', description: 'Application name' } }, ['query']],
  ['desktop', 'observe', 'Capture current UI accessibility tree snapshot of an open desktop application.', { query: { type: 'string', description: 'Application name' } }, ['query']],
  ['desktop', 'click', 'Click an observed UI control using its snapshot ID and element ID.', { snapshotId: { type: 'string', description: 'Snapshot identifier' }, elementId: { type: 'string', description: 'Observed element ID' } }, ['snapshotId', 'elementId']],
  ['desktop', 'type', 'Type text into a focused UI input element.', { snapshotId: { type: 'string', description: 'Snapshot identifier' }, text: { type: 'string', description: 'Text to enter' } }, ['snapshotId', 'text']],
  ['desktop', 'hotkey', 'Send a keyboard shortcut combination to the active window.', { snapshotId: { type: 'string', description: 'Snapshot identifier' }, keys: { type: 'string', description: 'Hotkey string' } }, ['snapshotId', 'keys']],
  ['desktop', 'scroll', 'Scroll the active viewport up or down.', { snapshotId: { type: 'string', description: 'Snapshot identifier' }, direction: { type: 'string', description: 'Scroll direction', enum: ['up', 'down'] } }, ['snapshotId']],
  ['desktop', 'close', 'Close the observed application window. Requires confirmation if unsaved.', { snapshotId: { type: 'string', description: 'Snapshot identifier' } }, ['snapshotId']],
  ['uiAutomation', 'calculate', 'Perform a binary calculation inside Windows Calculator UI and read the verified result.', { expression: { type: 'string', description: 'Arithmetic expression' } }, ['expression']],
  ['uiAutomation', 'typeInNotepad', 'Type text into an empty Windows Notepad window and verify the content.', { text: { type: 'string', description: 'Text to write into Notepad' } }, ['text']],
  ['software', 'discover', 'Search offline/local verified software metadata for an application installer.', { query: { type: 'string', description: 'Software product name' } }, ['query']],
  ['software', 'install', 'Install a validated software plan handle. Always requires explicit user approval.', { planId: { type: 'string', description: 'Validated software plan ID' } }, ['planId']],
  ['software', 'verify', 'Verify installed software inventory after an installation completes.', { planId: { type: 'string', description: 'Software plan ID' } }, ['planId']],
  ['winget', 'search', 'Search Windows Package Manager (winget) catalog for a package.', { query: { type: 'string', description: 'Package search query' } }, ['query']],
  ['windowsRepair', 'inspectSpooler', 'Inspect Windows Print Spooler service health and stuck print jobs.', {}, []],
  ['windowsRepair', 'startSpooler', 'Start and verify Windows Print Spooler service. Requires user confirmation.', {}, []],
].map(([svc, act, desc, props, required]) => ({
  type: 'function',
  function: {
    name: `${svc}_${act}`,
    description: desc,
    parameters: {
      type: 'object',
      properties: props,
      required,
      additionalProperties: false,
    },
  },
}));

// Upload a realistic multi-page PDF report with dense prose + boilerplate so RAG & compression are truly tested!
const FILLER_PARA =
  'Quarterly governance records document regional office schedules, facility maintenance logs, canteen vendor contracts, parking allocations, administrative checklists, office supply audits, routine branch inspections, travel reimbursement policies, building security badge renewals, reception logs, and cafeteria feedback surveys that remained unchanged from prior quarters.\n\n';
const REPORT_MD = `# Northwind Energy Quarterly Financial Report Q3 2025

## 1. Financial Highlights
Northwind Energy reported Q3 2025 revenue of 84.5 crore INR, up 18.2 percent year over year, with an operating margin of 21.4 percent and free cash flow of 14.8 crore INR.

${FILLER_PARA.repeat(3)}

## 2. Regional Deployment and Generation Capacity
Commissioned 120 MW of commercial rooftop solar across Tamil Nadu in Q3 2025: Chennai 48 MW, Coimbatore 42 MW, and Madurai 30 MW.

${FILLER_PARA.repeat(3)}

## 3. Operational Risks and Supply Chain Outlook
Primary operational risks include grid interconnection delays in Tamil Nadu substations averaging 6 weeks and lithium cell import tariff volatility impacting battery storage unit margins by 2.3 percentage points.

${FILLER_PARA.repeat(3)}

## 4. Corporate Governance and Administrative Notes
Board committee renewals and ISO 14001 environmental audits proceed on schedule for Q4 2025.

${FILLER_PARA.repeat(3)}
`;

async function uploadReport(content, name) {
  const form = new FormData();
  form.append('purpose', 'attachment');
  form.append('documents', new Blob([content], { type: 'text/markdown' }), name);
  const r = await fetch(`${base}/api/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  const body = await r.json();
  if (r.status !== 201) throw new Error(`Upload failed: ${JSON.stringify(body)}`);
  return body.documents[0].id;
}

const reportId = await uploadReport(REPORT_MD, 'northwind-q3-2025.md');

// Build a noisy 30-message conversation history (15 turns: project decision early + 13 turns of filler/general talk)
function makeLongHistory() {
  const h = [
    { role: 'user', content: 'We are building the Atlas analytics service. Decide on our primary database: let us use PostgreSQL with LanceDB for vector search and Redis for caching.' },
    { role: 'assistant', content: 'Great architectural decision! For the Atlas analytics service, PostgreSQL will handle relational metadata, LanceDB will store local vector embeddings, and Redis will serve hot cache entries. Make sure we keep connection pooling bounded for desktop memory limits.' },
    { role: 'user', content: 'Also remember our deadline is December 15, 2026 and we must support offline Windows 11 builds.' },
    { role: 'assistant', content: 'Noted: target release date is December 15, 2026 with full offline Windows 11 compatibility.' },
  ];
  const topics = [
    ['Thanks, that makes sense!', 'You are welcome! Let me know what you want to tackle next.'],
    ['Tell me a quick fun fact about astronomy.', 'A day on Venus is longer than a year on Venus because it rotates very slowly on its axis in the opposite direction to most planets.'],
    ['Haha interesting, thanks!', 'Glad you enjoyed it! Always here if you have more questions.'],
    ['What is a good ergonomic break interval?', 'The 20-20-20 rule works well: every 20 minutes look at something 20 feet away for 20 seconds, and stand up briefly every hour.'],
    ['Cool, sounds good.', 'Happy to help!'],
    ['How do you brew pour-over coffee?', 'Use a 1:16 coffee-to-water ratio, water at 93C, bloom for 30 seconds with twice the coffee weight in water, then pour slowly in concentric circles over 2.5 to 3 minutes.'],
    ['Nice, I will try that tomorrow.', 'Enjoy your coffee!'],
    ['What timezone is UTC+5:30?', 'UTC+5:30 is Indian Standard Time (IST), observed across India and Sri Lanka without daylight saving time.'],
    ['Got it, thanks.', 'Anytime!'],
    ['What is the tallest mountain in Africa?', 'Mount Kilimanjaro in Tanzania is the tallest mountain in Africa at 5,895 meters above sea level.'],
    ['Awesome!', 'Let me know what else you need.'],
    ['Can you suggest three healthy snacks?', 'Roasted almonds, Greek yogurt with berries, and sliced apple with peanut butter are quick balanced options.'],
    ['Great ideas, thank you!', 'You are welcome! Ready whenever you want to return to your project.'],
  ];
  for (const [u, a] of topics) {
    h.push({ role: 'user', content: u }, { role: 'assistant', content: a });
  }
  return h;
}

const longHistory = makeLongHistory();

async function runScenario(name, payload, verifyFn) {
  const beforeIdx = ollamaCalls.length;
  const started = performance.now();
  const res = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  });
  const raw = await res.text();
  const wallMs = Math.round(performance.now() - started);
  const events = raw.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const calls = ollamaCalls.slice(beforeIdx);
  const llmCalls = calls.filter((c) => c.endpoint === '/api/chat' || c.endpoint === '/api/generate');
  const embedCalls = calls.filter((c) => c.endpoint === '/api/embed' || c.endpoint === '/api/embeddings');
  const text = events.filter((e) => e.type === 'token').map((e) => e.text).join('');
  const toolCalls = events.filter((e) => e.type === 'tool_call').map((e) => e.toolCall);
  const sources = events.find((e) => e.type === 'sources')?.sources || [];
  const route = events.findLast((e) => e.type === 'route') || {};
  const done = events.find((e) => e.type === 'done') || {};
  const errors = events.filter((e) => e.type === 'error');

  const inputTokens = llmCalls.reduce((s, c) => s + c.inputTokens, 0);
  const outputTokens = llmCalls.reduce((s, c) => s + c.outputTokens, 0);
  const toolTokens = llmCalls.reduce((s, c) => s + c.toolTokens, 0);
  const toolSchemas = llmCalls.reduce((s, c) => s + c.toolCount, 0);
  const simTtftMs = llmCalls.length ? llmCalls[0].simTtftMs : 2;
  const simTotalMs = llmCalls.reduce((s, c) => s + c.simTotalMs, 0) + embedCalls.reduce((s, c) => s + c.ms, 0) + (llmCalls.length ? 0 : 2);
  const avgTokPerSec = llmCalls.length
    ? Math.round(llmCalls.reduce((s, c) => s + (c.tokPerSec || 25), 0) / llmCalls.length)
    : 0;
  const cacheHit = done?.telemetry?.cacheHit === true || (llmCalls.length === 0 && !toolCalls.length && Boolean(text) && name.includes('cache'));
  const passed = errors.length === 0 && verifyFn({ text, toolCalls, sources, route, events, llmCalls });

  return {
    name,
    passed,
    text,
    errors: errors.map((e) => e.error),
    model: route.model || llmCalls[0]?.model || null,
    llmCalls: llmCalls.length,
    embedCalls: embedCalls.length,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    toolTokens,
    toolSchemas,
    ragChunks: sources.length,
    simTtftMs,
    simTotalMs,
    wallMs,
    avgTokPerSec,
    cacheHit,
  };
}

const results = [];
const docChatId = crypto.randomUUID();

// 1. Simple General QA
results.push(
  await runScenario(
    '1. Simple General QA',
    { message: 'What is DNS?', history: [], conversationId: crypto.randomUUID() },
    ({ text }) => /DNS|Domain Name System/i.test(text),
  ),
);

// 2. Exact Repeat General QA (cache hit test)
results.push(
  await runScenario(
    '2. Repeat General QA (exact cache)',
    { message: 'What is DNS?', history: [], conversationId: crypto.randomUUID() },
    ({ text }) => /DNS|Domain Name System/i.test(text),
  ),
);

// 3. Semantically Equivalent General QA (semantic cache test)
results.push(
  await runScenario(
    '3. Paraphrased General QA (semantic cache)',
    { message: 'What is DNS', history: [], conversationId: crypto.randomUUID() },
    ({ text }) => /DNS|Domain Name System/i.test(text),
  ),
);

// 4. Memory QA with long noisy history
results.push(
  await runScenario(
    '4. Memory QA (noisy history)',
    { message: 'What is my name?', history: longHistory, conversationId: crypto.randomUUID() },
    ({ text }) => /Deena/i.test(text),
  ),
);

// 5. Long Conversation Follow-Up (project decision recall)
results.push(
  await runScenario(
    '5. Long Conversation (30-msg history)',
    { message: 'Which database are we using for the Atlas project?', history: longHistory, conversationId: crypto.randomUUID() },
    ({ text }) => /PostgreSQL/i.test(text) && /LanceDB/i.test(text),
  ),
);

// 6. Document QA (specific fact extraction from dense PDF)
results.push(
  await runScenario(
    '6. Document QA (Q3 revenue)',
    {
      message: 'What was Northwind Energy Q3 2025 revenue and operating margin?',
      history: [],
      conversationId: docChatId,
      attachmentIds: [reportId],
    },
    ({ text, sources }) => /84\.5\s*crore/i.test(text) && sources.length > 0,
  ),
);

// 7. Document Multi-Section RAG QA (financials + risks)
results.push(
  await runScenario(
    '7. Document Multi-Section RAG QA',
    {
      message: 'What operational risks and financial revenue figures are reported in the Northwind Energy report?',
      history: [],
      conversationId: docChatId,
    },
    ({ text, sources }) => /84\.5\s*crore/i.test(text) && /grid interconnection|lithium/i.test(text) && sources.length > 0,
  ),
);

// 8. Coding Task
results.push(
  await runScenario(
    '8. Coding (LRU cache)',
    {
      message: 'Implement an O(1) LRU cache class in JavaScript with get and set methods.',
      history: [],
      conversationId: crypto.randomUUID(),
    },
    ({ text }) => /LRUCache|Map/i.test(text),
  ),
);

// 9. Windows Action with full 65-tool desktop catalog
results.push(
  await runScenario(
    '9. Windows Action (65 tools passed)',
    {
      message: 'Check which running processes are using the most CPU on my computer',
      history: [],
      conversationId: crypto.randomUUID(),
      tools: TOOL_CATALOG,
    },
    ({ toolCalls, text }) => toolCalls.length > 0 || /process|cpu/i.test(text),
  ),
);

// 10. Windows Repair (tool-free diagnosis)
results.push(
  await runScenario(
    '10. Windows Repair (Wi-Fi drops)',
    {
      message: 'My laptop Wi-Fi keeps disconnecting every 5 minutes, how do I fix it?',
      history: [],
      conversationId: crypto.randomUUID(),
    },
    ({ text }) => /Wi-Fi|adapter|driver|netsh/i.test(text),
  ),
);

// 11. Translation
results.push(
  await runScenario(
    '11. Translation (English -> Tamil)',
    {
      message: 'Translate "Good morning, how are you?" to Tamil.',
      history: [],
      conversationId: crypto.randomUUID(),
    },
    ({ text }) => /காலை|வணக்கம்|Good morning/i.test(text),
  ),
);

// 12. Simple "Why" question (previously falsely triggered 3-4 LLM merge calls!)
results.push(
  await runScenario(
    '12. Everyday Reasoning ("Why does ice float?")',
    {
      message: 'Why does ice float on liquid water inside a normal glass?',
      history: [],
      conversationId: crypto.randomUUID(),
    },
    ({ text }) => /dense|lattice|hydrogen/i.test(text),
  ),
);

// 13. Multi-Step Architectural Comparison (genuine complex reasoning)
results.push(
  await runScenario(
    '13. Complex Architecture Comparison',
    {
      message: 'Compare microservices and a modular monolith for a five-person startup, with the trade-offs in cost, latency, and reliability.',
      history: [],
      conversationId: crypto.randomUUID(),
    },
    ({ text }) => /monolith|microservices/i.test(text),
  ),
);

const totals = {
  mode: MODE,
  scenarios: results.length,
  passed: results.filter((r) => r.passed).length,
  accuracyPct: Number(((results.filter((r) => r.passed).length / results.length) * 100).toFixed(1)),
  inputTokens: results.reduce((s, r) => s + r.inputTokens, 0),
  outputTokens: results.reduce((s, r) => s + r.outputTokens, 0),
  totalTokens: results.reduce((s, r) => s + r.totalTokens, 0),
  toolTokens: results.reduce((s, r) => s + r.toolTokens, 0),
  toolSchemas: results.reduce((s, r) => s + r.toolSchemas, 0),
  ragChunks: results.reduce((s, r) => s + r.ragChunks, 0),
  llmCalls: results.reduce((s, r) => s + r.llmCalls, 0),
  embedCalls: results.reduce((s, r) => s + r.embedCalls, 0),
  avgTtftMs: Math.round(results.reduce((s, r) => s + r.simTtftMs, 0) / results.length),
  totalLatencyMs: results.reduce((s, r) => s + r.simTotalMs, 0),
  avgTokPerSec: Math.round(
    results.filter((r) => r.avgTokPerSec > 0).reduce((s, r) => s + r.avgTokPerSec, 0) /
      Math.max(1, results.filter((r) => r.avgTokPerSec > 0).length),
  ),
  cacheHits: results.filter((r) => r.cacheHit).length,
  cacheHitRatePct: Number(((results.filter((r) => r.cacheHit).length / results.length) * 100).toFixed(1)),
};

console.log(`\n=== CHANAKYA AI BENCHMARK (${MODE.toUpperCase()}) ===`);
for (const r of results) {
  console.log(
    `${r.passed ? 'PASS' : 'FAIL'} | ${r.name.padEnd(44)} | calls:${r.llmCalls} | in:${String(r.inputTokens).padStart(5)} | out:${String(r.outputTokens).padStart(4)} | tools:${String(r.toolSchemas).padStart(2)} | chunks:${r.ragChunks} | ttft:${String(r.simTtftMs).padStart(4)}ms | model:${r.model || '-'}`,
  );
  if (!r.passed) console.log('   errors:', r.errors, 'reply:', String(r.text || '').slice(0, 140));
}
console.log('\n--- SUMMARY ---');
console.log(JSON.stringify(totals, null, 2));

if (JSON_OUT) {
  fs.mkdirSync(path.dirname(path.resolve(JSON_OUT)), { recursive: true });
  fs.writeFileSync(JSON_OUT, JSON.stringify({ totals, results }, null, 2));
}

server.closeAllConnections?.();
server.close();
ollama.closeAllConnections?.();
ollama.close();
try {
  db.close();
} catch {}
try {
  fs.rmSync(dataDir, { recursive: true, force: true });
} catch {}
process.exit(0);
