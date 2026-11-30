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
export function isPrivateAddress(address) {
  const ip = String(address || '');
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224
    );
  }
  if (net.isIPv6(ip)) {
    const v = ip.toLowerCase();
    if (v.startsWith('::ffff:')) return isPrivateAddress(v.slice(7));
    return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80');
  }
  return true;
}

async function assertPublicUrl(raw, lookup) {
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('blocked URL');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = net.isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
  if (!addresses.length || addresses.some((a) => isPrivateAddress(a.address))) throw new Error('blocked non-public address');
  return url;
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

async function fetchPage(rawUrl, { cfg, signal, fetchImpl, lookup }) {
  let url = await assertPublicUrl(rawUrl, lookup);
  for (let hop = 0; hop < 4; hop++) {
    const timeout = AbortSignal.timeout(cfg.web.fetchTimeoutMs);
    const response = await fetchImpl(url, {
      redirect: 'manual',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { 'User-Agent': 'LocalAssistant/1.0 (+offline-first desktop app)', Accept: 'text/html,text/plain;q=0.9' },
    });
    if (response.status >= 300 && response.status < 400 && response.headers.get('location')) {
      url = await assertPublicUrl(new URL(response.headers.get('location'), url).toString(), lookup);
      continue;
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const type = String(response.headers.get('content-type') || '');
    if (!/text\/html|text\/plain|application\/xhtml/i.test(type)) throw new Error('unsupported content type');
    return { url: url.toString(), body: await readLimited(response, cfg.web.maxBytes), type };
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
