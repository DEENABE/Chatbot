import { timingSafeEqual } from 'node:crypto';
import net from 'node:net';

function stripBrackets(hostname) {
  const s = String(hostname || '').trim().toLowerCase();
  return s.startsWith('[') && s.endsWith(']') ? s.slice(1, -1) : s;
}

/**
 * True for loopback, RFC1918 private IPv4, link-local, IPv6 ULA/link-local,
 * or private intranet hostnames (`.local`, `.lan`, `.internal`, `.home.arpa`, single-label host).
 * Always false for public routable IPs and public internet domains.
 */
export function isPrivateLanHostname(hostname) {
  const host = stripBrackets(hostname);
  if (!host) return false;
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;

  const ipVersion = net.isIP(host);
  if (ipVersion === 4) {
    const parts = host.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return false;
    }
    const [a, b] = parts;
    if (a === 127) return true; // Loopback 127.0.0.0/8
    if (a === 10) return true; // RFC1918 10.0.0.0/8
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918 172.16.0.0/12
    if (a === 192 && b === 168) return true; // RFC1918 192.168.0.0/16
    if (a === 169 && b === 254) return true; // Link-local 169.254.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // Carrier/Tailscale private CGNAT 100.64.0.0/10
    return false;
  }

  if (ipVersion === 6) {
    const normalized = host.toLowerCase();
    if (normalized === '::1') return true;
    if (normalized.startsWith('::ffff:')) {
      return isPrivateLanHostname(normalized.slice(7));
    }
    // Unique Local Addresses (fc00::/7) and Link-Local (fe80::/10)
    if (/^f[cd][0-9a-f]{2}:/.test(normalized)) return true;
    if (/^fe[89ab][0-9a-f]:/.test(normalized)) return true;
    return false;
  }

  // Hostnames: allow private intranet suffixes or single-label intranet hostnames (e.g. `ai-server`).
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(host)) {
    return false;
  }
  if (
    host.endsWith('.local') ||
    host.endsWith('.lan') ||
    host.endsWith('.internal') ||
    host.endsWith('.corp') ||
    host.endsWith('.intranet') ||
    host.endsWith('.home.arpa')
  ) {
    return true;
  }
  // Single-label DNS host on corporate LAN (no dot)
  return !host.includes('.');
}

/** Browser origins must match the configured UI or this exact backend instance (local loopback mode). */
export function isAllowedLocalOrigin(origin, { frontendOrigin, desktop = false, localPort }) {
  if (!origin) return true; // Native clients authenticate with bearer tokens.
  if (origin === 'null') return desktop;
  if (origin === frontendOrigin) return true;
  return ['http://127.0.0.1:', 'http://localhost:', 'http://[::1]:'].some(
    (base) => origin === base + localPort,
  );
}

export function isLoopbackHost(host) {
  try {
    const url = new URL(`http://${host}`);
    return (
      ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname === '/'
    );
  } catch {
    return false;
  }
}

function parseStrictOrigin(origin) {
  try {
    const url = new URL(origin);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/'
    ) {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

/**
 * Validates the HTTP `Host` header for both `local` (strict loopback) and `lan` (office server) modes.
 * Blocks malformed headers, embedded credentials, and unapproved public hostnames (DNS rebinding guard).
 */
export function isAllowedHost(
  host,
  { deployMode = 'local', allowedHosts = [], allowedOrigins = [], allowPrivateLanHosts = false } = {},
) {
  if (typeof host !== 'string' || !host.trim()) return false;
  if (deployMode !== 'lan') return isLoopbackHost(host);

  let url;
  try {
    url = new URL(`http://${host}`);
  } catch {
    return false;
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    return false;
  }
  if (isLoopbackHost(host)) return true;

  const bareHost = stripBrackets(url.hostname);
  const hostWithPort = url.host.toLowerCase();

  for (const allowed of allowedHosts) {
    const normalized = stripBrackets(allowed);
    if (normalized === bareHost || String(allowed).toLowerCase() === hostWithPort) return true;
  }
  for (const allowedOrigin of allowedOrigins) {
    const parsed = parseStrictOrigin(allowedOrigin);
    if (parsed && stripBrackets(parsed.hostname) === bareHost) return true;
  }

  if (allowPrivateLanHosts && isPrivateLanHostname(url.hostname)) {
    return true;
  }

  return false;
}

/**
 * Validates the browser `Origin` header for both `local` and `lan` deployment modes.
 */
export function isAllowedOrigin(
  origin,
  {
    deployMode = 'local',
    frontendOrigin,
    desktop = false,
    localPort,
    requestHost = null,
    allowedOrigins = [],
    allowPrivateLanHosts = false,
  } = {},
) {
  if (deployMode !== 'lan') {
    return isAllowedLocalOrigin(origin, { frontendOrigin, desktop, localPort });
  }
  if (!origin) return true;
  if (origin === 'null') return desktop;
  if (origin === frontendOrigin) return true;
  if (allowedOrigins.includes(origin)) return true;
  if (
    ['http://127.0.0.1:', 'http://localhost:', 'http://[::1]:'].some(
      (base) => origin === base + localPort,
    )
  ) {
    return true;
  }

  const parsed = parseStrictOrigin(origin);
  if (!parsed) return false;

  if (allowPrivateLanHosts && isPrivateLanHostname(parsed.hostname)) {
    // Allow same-host origin (e.g. browser visiting http://192.168.1.50:3001 or https://ai.office.local)
    if (requestHost && parsed.host.toLowerCase() === String(requestHost).trim().toLowerCase()) {
      return true;
    }
    // Allow direct LAN access on this backend's own port
    if (parsed.port && String(parsed.port) === String(localPort)) {
      return true;
    }
  }

  return false;
}

/** Opaque file origins are shared with sandboxed web frames; Origin:null alone proves no authority. */
export function hasDesktopClientKey(supplied, expected) {
  return (
    typeof supplied === 'string' &&
    typeof expected === 'string' &&
    /^[a-f0-9]{64}$/.test(supplied) &&
    /^[a-f0-9]{64}$/.test(expected) &&
    timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))
  );
}
