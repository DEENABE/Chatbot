/**
 * @module orchestration/webRetrieval
 * @description Freshness-aware web retrieval for time-sensitive questions. Off by default: Chanakya is
 * offline/local-first, so a web provider must be configured explicitly (WEB_SEARCH_PROVIDER=searxng,
 * WEB_SEARCH_URL=...). When it is off or fails, the workflow says plainly that current information could not be
 * verified instead of inventing it.
 *
 *   WEB_RETRIEVAL → SOURCE_VALIDATION → CONTENT_EXTRACTION → CHUNKING → RELEVANCE FILTER → (model reasoning)
 *
 * Page fetches are SSRF-guarded (http/https only, no credentials, public addresses only, re-validated on every
 * redirect), size- and time-limited, and only text/HTML is read. Whole pages are never sent to a model: only the
 * most relevant chunks within WEB_MAX_CONTEXT_CHARS, each with its source metadata.
 */
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { getOrchestrationConfig } from './config.js';
import { overlapScore, terms } from './context.js';
import { cacheKey, webSearchCache } from './cache.js';

export function webAvailable(cfg = getOrchestrationConfig()) {
  return cfg.web.provider !== 'off' && Boolean(cfg.web.url);
}

/** Search-engine query: drop conversational filler, anchor "latest/current" questions to the current year. */
export function rewriteWebQuery(query, { now = new Date() } = {}) {
  let q = String(query || '')
    .replace(/^(?:hey|hi|hello)[,!\s]+/i, '')
    .replace(/\b(?:can|could|would)\s+you\s+(?:please\s+)?(?:tell|show|find|let)\s+me\b/gi, '')
    .replace(/\b(?:please|kindly|i\s+want\s+to\s+know|i'?d\s+like\s+to\s+know)\b/gi, '')
    .replace(/[?!]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const year = now.getFullYear();
  if (/\b(?:latest|newest|current|recent|today|this\s+year|now)\b/i.test(q) && !/\b20\d{2}\b/.test(q)) q = `${q} ${year}`;
  return q.slice(0, 300);
}

// ---- source validation ------------------------------------------------------------------------------------------
const AUTHORITATIVE = [
  /\.gov(?:\.[a-z]{2})?$/,
  /\.gov\.in$/,
  /\.nic\.in$/,
  /\.edu(?:\.[a-z]{2})?$/,
  /\.ac\.[a-z]{2}$/,
  /(?:^|\.)wikipedia\.org$/,
  /(?:^|\.)reuters\.com$/,
  /(?:^|\.)apnews\.com$/,
  /(?:^|\.)bbc\.(?:com|co\.uk)$/,
  /(?:^|\.)nature\.com$/,
  /(?:^|\.)arxiv\.org$/,
  /(?:^|\.)github\.com$/,
  /^docs\./,
  /^developer\./,
  /(?:^|\.)who\.int$/,
  /(?:^|\.)un\.org$/,
];
const LOW_QUALITY = [/pinterest\./, /quora\.com$/, /(?:^|\.)medium\.com$/, /facebook\.com$/, /tiktok\.com$/, /instagram\.com$/];

export function authorityScore(hostname, cfg = getOrchestrationConfig()) {
  const host = String(hostname || '').toLowerCase();
  if (cfg.web.trustedDomains.some((d) => host === d || host.endsWith(`.${d}`))) return 1;
  if (AUTHORITATIVE.some((re) => re.test(host))) return 0.85;
  if (LOW_QUALITY.some((re) => re.test(host))) return 0.2;
  return 0.5;
}

export function validateSources(results = [], cfg = getOrchestrationConfig()) {
  const seen = new Set();
  const out = [];
  for (const r of Array.isArray(results) ? results : []) {
    let url;
    try {
      url = new URL(String(r?.url || ''));
    } catch {
      continue;
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) continue;
    const host = url.hostname.toLowerCase();
    if (!host || host === 'localhost' || host.endsWith('.local') || net.isIP(host)) continue;
    if (cfg.web.blockedDomains.some((d) => host === d || host.endsWith(`.${d}`))) continue;
    url.hash = '';
    const key = `${host}${url.pathname.replace(/\/+$/, '')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      url: url.toString(),
      host,
      title: String(r?.title || host).slice(0, 200),
      snippet: String(r?.content || r?.snippet || '').slice(0, 600),
      publishedDate: r?.publishedDate || r?.published || null,
      authority: authorityScore(host, cfg),
    });
  }
  return out.sort((a, b) => b.authority - a.authority);
}

// ---- SSRF guard -------------------------------------------------------------------------------------------------
function expandIpv6Groups(ip) {
  const clean = ip.split('%')[0].toLowerCase();
  const parts = clean.split('::');
  if (parts.length > 2) return null;
  const parseHalf = (half) => {
    if (!half) return [];
    const tokens = half.split(':');
    const out = [];
    for (const tok of tokens) {
      if (tok.includes('.')) {
        if (!net.isIPv4(tok)) return null;
        const octets = tok.split('.').map(Number);
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };
  const left = parseHalf(parts[0]);
  const right = parts.length === 2 ? parseHalf(parts[1]) : [];
  if (!left || !right) return null;
  if (parts.length === 1) return left.length === 8 ? left : null;
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

export function isPrivateAddress(address) {
  const ip = String(address || '').trim();
  if (net.isIPv4(ip)) {
    const [a, b, c] = ip.split('.').map(Number);
    return (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 192 && b === 0 && c === 0) ||
      (a === 192 && b === 0 && c === 2) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113) ||
      a >= 224
    );
  }
  if (net.isIPv6(ip)) {
    const groups = expandIpv6Groups(ip);
    if (!groups) return true;
    const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
    // :: and ::1 (unspecified / loopback)
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 <= 1)
      return true;
    // ::ffff:0:0/96 (IPv4-mapped) and ::ffff:0:0:0/96 (IPv4-translated)
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && (g4 === 0 || g4 === 0xffff) && (g5 === 0xffff || g5 === 0)) {
      const v4 = `${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`;
      if (g5 === 0xffff || (g4 === 0xffff && g5 === 0)) return isPrivateAddress(v4);
    }
    // 64:ff9b::/96 (NAT64) & 64:ff9b:1::/48
    if (g0 === 0x0064 && g1 === 0xff9b) return true;
    // 100::/64 (discard), 2001:db8::/32 (documentation), 2002::/16 (6to4)
    if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
    if (g0 === 0x2001 && g1 === 0x0db8) return true;
    if (g0 === 0x2002) return true;
    // fc00::/7 (ULA), fe80::/10 (link-local fe80..febf), fec0::/10 (site-local), ff00::/8 (multicast)
    if ((g0 & 0xfe00) === 0xfc00) return true;
    if ((g0 & 0xffc0) === 0xfe80) return true;
    if ((g0 & 0xffc0) === 0xfec0) return true;
    if ((g0 & 0xff00) === 0xff00) return true;
    return false;
  }
  return true;
}

async function assertPublicUrl(raw, lookup) {
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('blocked URL');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = net.isIP(host)
    ? [{ address: host, family: net.isIP(host) }]
    : await lookup(host, { all: true });
  if (!addresses.length || addresses.some((a) => isPrivateAddress(a.address))) throw new Error('blocked non-public address');
  const pinned = addresses[0];
  return {
    url,
    pinnedAddress: pinned.address,
    pinnedFamily: pinned.family || net.isIP(pinned.address) || 4,
  };
}

// ---- extraction / chunking --------------------------------------------------------------------------------------
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

export function extractReadableText(html) {
  const s = String(html || '');
  const title = (s.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').replace(/\s+/g, ' ').trim();
  const published =
    s.match(/<meta[^>]+(?:property|name)=["'](?:article:published_time|date|pubdate|og:updated_time)["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
    s.match(/<time[^>]+datetime=["']([^"']+)["']/i)?.[1] ||
    null;
  const body = s
    .replace(/<(script|style|noscript|svg|nav|footer|header|aside|form|iframe)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article|br)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(#?\w+);/g, (m, e) => ENTITIES[e] ?? (e.startsWith('#') ? String.fromCharCode(Number(e.slice(1)) || 32) : m))
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
  return { title, published, text: body };
}

export function chunkText(text, { size = 900 } = {}) {
  const sentences = String(text || '').split(/(?<=[.!?])\s+|\n+/).filter((x) => x.trim().length > 20);
  const chunks = [];
  let current = '';
  for (const s of sentences) {
    if ((current + ' ' + s).length > size && current) {
      chunks.push(current.trim());
      current = '';
    }
    current += ` ${s}`;
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks;
}

export function selectRelevantChunks(pages, query, { maxChars = 6000, perSource = 2 } = {}) {
  const q = terms(query);
  const scored = [];
  for (const page of pages) {
    for (const chunk of page.chunks) scored.push({ page, chunk, score: overlapScore(q, chunk) * (0.6 + 0.4 * page.authority) });
  }
  scored.sort((a, b) => b.score - a.score);
  const perPage = new Map();
  const picked = [];
  let used = 0;
  for (const s of scored) {
    if (s.score <= 0) break;
    const n = perPage.get(s.page.url) || 0;
    if (n >= perSource || used + s.chunk.length > maxChars) continue;
    perPage.set(s.page.url, n + 1);
    picked.push(s);
    used += s.chunk.length;
  }
  return picked;
}

async function readLimited(response, maxBytes) {
  const reader = response.body?.getReader?.();
  if (!reader) return String(await response.text()).slice(0, maxBytes);
  const decoder = new TextDecoder();
  let out = '';
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      out += decoder.decode(value, { stream: true });
      if (bytes >= maxBytes) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return out;
}

function pinnedRequest(url, { pinnedAddress, pinnedFamily, signal, headers, maxBytes }) {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.request(
      url,
      {
        method: 'GET',
        headers,
        signal,
        lookup: (_hostname, _opts, cb) => cb(null, pinnedAddress, pinnedFamily),
      },
      (res) => {
        const status = res.statusCode || 0;
        const location = res.headers.location || null;
        const contentType = String(res.headers['content-type'] || '');
        if (status >= 300 && status < 400 && location) {
          res.resume();
          return resolve({ status, location, contentType, body: '' });
        }
        const chunks = [];
        let bytes = 0;
        res.on('data', (chunk) => {
          if (bytes < maxBytes) {
            const slice = chunk.subarray(0, maxBytes - bytes);
            chunks.push(slice);
            bytes += slice.length;
          }
          if (bytes >= maxBytes) res.destroy();
        });
        res.on('end', () =>
          resolve({ status, location, contentType, body: Buffer.concat(chunks).toString('utf8') }),
        );
        res.on('close', () =>
          resolve({ status, location, contentType, body: Buffer.concat(chunks).toString('utf8') }),
        );
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function fetchPage(rawUrl, { cfg, signal, fetchImpl, lookup }) {
  let target = await assertPublicUrl(rawUrl, lookup);
  const reqHeaders = {
    'User-Agent': 'LocalAssistant/1.0 (+offline-first desktop app)',
    Accept: 'text/html,text/plain;q=0.9',
  };
  for (let hop = 0; hop < 4; hop++) {
    const timeout = AbortSignal.timeout(cfg.web.fetchTimeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    // When using default fetch, pin the validated IP directly in node:http(s) to prevent DNS rebinding TOCTOU.
    if (fetchImpl === fetch) {
      const res = await pinnedRequest(target.url, {
        pinnedAddress: target.pinnedAddress,
        pinnedFamily: target.pinnedFamily,
        signal: combinedSignal,
        headers: reqHeaders,
        maxBytes: cfg.web.maxBytes,
      });
      if (res.status >= 300 && res.status < 400 && res.location) {
        target = await assertPublicUrl(new URL(res.location, target.url).toString(), lookup);
        continue;
      }
      if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
      if (!/text\/html|text\/plain|application\/xhtml/i.test(res.contentType))
        throw new Error('unsupported content type');
      return { url: target.url.toString(), body: res.body, type: res.contentType };
    }
    const response = await fetchImpl(target.url, {
      redirect: 'manual',
      signal: combinedSignal,
      headers: reqHeaders,
    });
    if (response.status >= 300 && response.status < 400 && response.headers.get('location')) {
      target = await assertPublicUrl(new URL(response.headers.get('location'), target.url).toString(), lookup);
      continue;
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const type = String(response.headers.get('content-type') || '');
    if (!/text\/html|text\/plain|application\/xhtml/i.test(type)) throw new Error('unsupported content type');
    return { url: target.url.toString(), body: await readLimited(response, cfg.web.maxBytes), type };
  }
  throw new Error('too many redirects');
}

async function searchSearxng(query, { cfg, signal, fetchImpl }) {
  const base = cfg.web.url.replace(/\/+$/, '');
  const url = `${base}/search?q=${encodeURIComponent(query)}&format=json&safesearch=1`;
  const timeout = AbortSignal.timeout(cfg.web.fetchTimeoutMs);
  const response = await fetchImpl(url, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) throw new Error(`search provider HTTP ${response.status}`);
  const data = await response.json();
  return (Array.isArray(data?.results) ? data.results : []).slice(0, cfg.web.maxResults);
}

/**
 * Full retrieval pipeline. Returns evidence items labelled [Web N] with url/title/published metadata.
 * @returns {Promise<{available:boolean, ok:boolean, query:string, evidence:object[], sources:object[], error?:string}>}
 */
export async function retrieveWebEvidence(query, { cfg = getOrchestrationConfig(), signal, fetchImpl = fetch, lookup = dns.lookup, now = new Date() } = {}) {
  const searchQuery = rewriteWebQuery(query, { now });
  if (!webAvailable(cfg)) return { available: false, ok: false, query: searchQuery, evidence: [], sources: [], error: 'web search is not configured' };
  const key = cacheKey('web', cfg.web.provider, cfg.web.url, searchQuery, now.toISOString().slice(0, 13));
  const cached = webSearchCache.get(key);
  if (cached) return { ...cached, cached: true };
  let results;
  try {
    results = await searchSearxng(searchQuery, { cfg, signal, fetchImpl });
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    return { available: true, ok: false, query: searchQuery, evidence: [], sources: [], error: `search failed: ${String(error?.message || error).slice(0, 120)}` };
  }
  const sources = validateSources(results, cfg);
  const pages = [];
  const toFetch = sources.slice(0, cfg.web.maxPages);
  const fetched = await Promise.allSettled(toFetch.map((s) => fetchPage(s.url, { cfg, signal, fetchImpl, lookup })));
  fetched.forEach((r, i) => {
    const src = toFetch[i];
    if (r.status === 'fulfilled') {
      const { title, published, text } = r.value.type.includes('html') ? extractReadableText(r.value.body) : { title: '', published: null, text: r.value.body };
      pages.push({ ...src, title: title || src.title, publishedDate: published || src.publishedDate, chunks: chunkText(text) });
    }
  });
  // Search snippets still count as (weaker) evidence for sources whose page could not be fetched.
  for (const src of sources) {
    if (!pages.some((p) => p.url === src.url) && src.snippet) pages.push({ ...src, chunks: [src.snippet], snippetOnly: true });
  }
  const picked = selectRelevantChunks(pages, query, { maxChars: cfg.web.maxContextChars });
  const order = [...new Set(picked.map((p) => p.page.url))];
  const evidence = picked.map((p) => {
    const n = order.indexOf(p.page.url) + 1;
    return {
      label: `[Web ${n}]`,
      title: p.page.title,
      url: p.page.url,
      text: p.chunk,
      score: p.score,
      publishedDate: p.page.publishedDate || null,
      authority: p.page.authority,
    };
  });
  const result = {
    available: true,
    ok: evidence.length > 0,
    query: searchQuery,
    evidence,
    sources: order.map((url, i) => {
      const page = pages.find((p) => p.url === url);
      return { n: i + 1, title: page?.title || url, url, publishedDate: page?.publishedDate || null, authority: page?.authority ?? null };
    }),
    ...(evidence.length ? {} : { error: 'no relevant content found' }),
  };
  webSearchCache.set(key, result);
  return result;
}
