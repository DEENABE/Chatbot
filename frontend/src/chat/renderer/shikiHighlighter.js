/**
 * Lazy-loaded Shiki highlighter using the pure-JS regex engine (zero WASM fetch,
 * 100% offline & Electron CSP safe). Emits React-safe dual-theme token arrays
 * (`github-light-default` + `--shiki-dark: github-dark-default`) so dark/light
 * theme switching is instantaneous with zero dangerouslySetInnerHTML.
 */

const LANG_LOADERS = {
  javascript: () => import('shiki/langs/javascript.mjs'),
  jsx: () => import('shiki/langs/jsx.mjs'),
  typescript: () => import('shiki/langs/typescript.mjs'),
  tsx: () => import('shiki/langs/tsx.mjs'),
  python: () => import('shiki/langs/python.mjs'),
  json: () => import('shiki/langs/json.mjs'),
  jsonc: () => import('shiki/langs/jsonc.mjs'),
  bash: () => import('shiki/langs/bash.mjs'),
  powershell: () => import('shiki/langs/powershell.mjs'),
  batch: () => import('shiki/langs/bat.mjs'),
  sql: () => import('shiki/langs/sql.mjs'),
  html: () => import('shiki/langs/html.mjs'),
  xml: () => import('shiki/langs/xml.mjs'),
  css: () => import('shiki/langs/css.mjs'),
  scss: () => import('shiki/langs/scss.mjs'),
  yaml: () => import('shiki/langs/yaml.mjs'),
  toml: () => import('shiki/langs/toml.mjs'),
  ini: () => import('shiki/langs/ini.mjs'),
  markdown: () => import('shiki/langs/markdown.mjs'),
  latex: () => import('shiki/langs/latex.mjs'),
  c: () => import('shiki/langs/c.mjs'),
  cpp: () => import('shiki/langs/cpp.mjs'),
  csharp: () => import('shiki/langs/csharp.mjs'),
  java: () => import('shiki/langs/java.mjs'),
  go: () => import('shiki/langs/go.mjs'),
  rust: () => import('shiki/langs/rust.mjs'),
  php: () => import('shiki/langs/php.mjs'),
  ruby: () => import('shiki/langs/ruby.mjs'),
  swift: () => import('shiki/langs/swift.mjs'),
  kotlin: () => import('shiki/langs/kotlin.mjs'),
  dockerfile: () => import('shiki/langs/docker.mjs'),
  diff: () => import('shiki/langs/diff.mjs'),
  graphql: () => import('shiki/langs/graphql.mjs'),
  http: () => import('shiki/langs/http.mjs'),
  regex: () => import('shiki/langs/regexp.mjs'),
};

const LANG_ALIASES = {
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  ts: 'typescript',
  py: 'python',
  py3: 'python',
  sh: 'bash',
  zsh: 'bash',
  shell: 'bash',
  shellscript: 'bash',
  ps1: 'powershell',
  ps: 'powershell',
  pwsh: 'powershell',
  cmd: 'batch',
  bat: 'batch',
  yml: 'yaml',
  md: 'markdown',
  tex: 'latex',
  'c++': 'cpp',
  cxx: 'cpp',
  cc: 'cpp',
  hpp: 'cpp',
  h: 'c',
  cs: 'csharp',
  'c#': 'csharp',
  rs: 'rust',
  golang: 'go',
  rb: 'ruby',
  kt: 'kotlin',
  docker: 'dockerfile',
  patch: 'diff',
  postgres: 'sql',
  postgresql: 'sql',
  sqlite: 'sql',
  mysql: 'sql',
  svg: 'xml',
  json5: 'jsonc',
};

export function resolveShikiLanguage(rawLang = '') {
  const normalized = String(rawLang || '')
    .trim()
    .toLowerCase();
  if (!normalized || normalized === 'text' || normalized === 'plain' || normalized === 'plaintext' || normalized === 'code') {
    return null;
  }
  const canonical = LANG_ALIASES[normalized] || normalized;
  return LANG_LOADERS[canonical] ? canonical : null;
}

let highlighterPromise = null;
const loadedLangs = new Set();
const loadingLangs = new Map();

// Bounded LRU cache of highlighted token lines to avoid redundant work on re-renders / scroll.
const MAX_CACHE_ENTRIES = 160;
const tokenCache = new Map();

function cacheGet(key) {
  if (!tokenCache.has(key)) return null;
  const val = tokenCache.get(key);
  tokenCache.delete(key);
  tokenCache.set(key, val);
  return val;
}

function cacheSet(key, value) {
  if (tokenCache.has(key)) tokenCache.delete(key);
  else if (tokenCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = tokenCache.keys().next().value;
    if (oldest !== undefined) tokenCache.delete(oldest);
  }
  tokenCache.set(key, value);
}

async function getHighlighter() {
  if (!highlighterPromise) {
    highlighterPromise = (async () => {
      const [{ createHighlighterCore }, { createJavaScriptRegexEngine }, darkTheme, lightTheme] =
        await Promise.all([
          import('shiki/core'),
          import('shiki/engine/javascript'),
          import('shiki/themes/github-dark-default.mjs'),
          import('shiki/themes/github-light-default.mjs'),
        ]);
      return createHighlighterCore({
        themes: [darkTheme.default, lightTheme.default],
        langs: [],
        engine: createJavaScriptRegexEngine(),
      });
    })().catch((err) => {
      highlighterPromise = null;
      throw err;
    });
  }
  return highlighterPromise;
}

async function ensureLanguage(highlighter, lang) {
  if (loadedLangs.has(lang)) return true;
  if (loadingLangs.has(lang)) return loadingLangs.get(lang);
  const loader = LANG_LOADERS[lang];
  if (!loader) return false;
  const promise = (async () => {
    const mod = await loader();
    await highlighter.loadLanguage(mod.default);
    loadedLangs.add(lang);
    return true;
  })()
    .catch(() => false)
    .finally(() => {
      loadingLangs.delete(lang);
    });
  loadingLangs.set(lang, promise);
  return promise;
}

/**
 * Returns cached dual-theme Shiki lines synchronously if already highlighted, else null.
 */
export function getCachedShikiLines(code, rawLang) {
  const lang = resolveShikiLanguage(rawLang);
  if (!lang || !code) return null;
  return cacheGet(`${lang}\0${code}`);
}

/**
 * Highlights `code` using Shiki's JS regex engine and returns an array of lines,
 * each an array of `{ content, color, darkColor, fontStyle }` objects.
 * Returns null if the language is unsupported or Shiki fails (caller keeps fallback).
 */
export async function highlightCodeWithShiki(code = '', rawLang = '') {
  const lang = resolveShikiLanguage(rawLang);
  if (!lang || !code || code.length > 60_000) return null;

  const cacheKey = `${lang}\0${code}`;
  const cached = cacheGet(cacheKey);
  if (cached) return cached;

  try {
    const highlighter = await getHighlighter();
    const ok = await ensureLanguage(highlighter, lang);
    if (!ok) return null;

    const result = highlighter.codeToTokens(code, {
      lang,
      themes: {
        light: 'github-light-default',
        dark: 'github-dark-default',
      },
      defaultColor: 'light',
    });

    const lines = result.tokens.map((line) =>
      line.map((tok) => {
        const style = tok.htmlStyle || {};
        return {
          content: tok.content,
          color: style.color || undefined,
          darkColor: style['--shiki-dark'] || undefined,
          fontStyle: tok.fontStyle || 0,
        };
      }),
    );

    cacheSet(cacheKey, lines);
    return lines;
  } catch {
    return null;
  }
}
