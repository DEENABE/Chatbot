import dns from 'node:dns/promises';
import net from 'node:net';

export const sensitiveField = (value) =>
  /password|passcode|credential|one.?time|\botp\b|\bpin\b|credit.?card|card.?number|\bcvv\b|\bcvc\b|security.?code|auth.?token/i.test(
    String(value || ''),
  );

function isPrivateIpAddress(address) {
  const ip = String(address || '').trim().toLowerCase();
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
      (a === 192 && b === 0 && (c === 0 || c === 2)) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113) ||
      a >= 224
    );
  }
  if (net.isIPv6(ip)) {
    if (ip.startsWith('::ffff:')) return isPrivateIpAddress(ip.slice(7));
    if (ip === '::' || ip === '::1') return true;
    const first = parseInt(ip.split(':')[0] || '0', 16);
    if (Number.isNaN(first)) return true;
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((first & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local
    if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if (ip.startsWith('64:ff9b:') || ip.startsWith('2002:') || ip.startsWith('100::')) return true;
    return false;
  }
  return true;
}

export function isBlockedBrowserHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal' ||
    host === 'metadata'
  )
    return true;
  if (net.isIP(host)) return isPrivateIpAddress(host);
  return false;
}

export async function assertPublicBrowserUrl(value, { allowSideEffectPath = false, lookup = dns.lookup } = {}) {
  const href = allowSideEffectPath ? parseHttpUrlOnly(value) : safeBrowserUrl(value);
  const url = new URL(href);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isBlockedBrowserHost(host)) {
    throw Object.assign(new Error('Navigation to local or private network addresses is blocked.'), {
      code: 'INVALID_TARGET',
    });
  }
  if (!net.isIP(host)) {
    let addresses;
    try {
      addresses = await lookup(host, { all: true });
    } catch {
      throw Object.assign(new Error('Could not verify public network address for host.'), {
        code: 'INVALID_TARGET',
      });
    }
    if (!addresses.length || addresses.some((a) => isPrivateIpAddress(a.address))) {
      throw Object.assign(new Error('Navigation to local or private network addresses is blocked.'), {
        code: 'INVALID_TARGET',
      });
    }
  }
  return href;
}

function parseHttpUrlOnly(value) {
  let url;
  try {
    url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
  } catch {
    throw Object.assign(new Error('Invalid browser URL.'), {
      code: 'INVALID_TARGET',
    });
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    /[\x00-\x1f]/.test(value) ||
    /^(javascript|data|file|chrome|edge|about):/i.test(value) ||
    isBlockedBrowserHost(url.hostname)
  )
    throw Object.assign(new Error('Only public HTTP(S) navigation is allowed.'), {
      code: 'INVALID_TARGET',
    });
  return url.href;
}

export function safeBrowserUrl(value) {
  const href = parseHttpUrlOnly(value);
  const url = new URL(href);
  if (
    /(?:logout|signout|delete|remove|purchase|checkout|payment|unsubscribe|download|upload|send|disable)(?:[/?=&_.-]|$)/i.test(
      url.pathname + url.search,
    )
  )
    throw Object.assign(
      new Error('This URL may trigger an external effect; use an approved action.'),
      { code: 'PERMISSION_REQUIRED' },
    );
  return url.href;
}
// Runs in the page. No page-provided JavaScript, selectors, or input values are returned.
export function inspectPage() {
  const sensitive =
    /password|passcode|credential|one.?time|\botp\b|\bpin\b|credit.?card|card.?number|\bcvv\b|\bcvc\b|security.?code|auth.?token/i;
  const selector =
    'a[href],button,input,textarea,select,[role="button"],[role="link"],[role="tab"],h1,h2,h3,p,li';
  const nodes = Array.from(document.querySelectorAll(selector)).slice(0, 2000);
  return nodes
    .map((e, index) => {
      const rect = e.getBoundingClientRect(),
        style = getComputedStyle(e);
      if (
        rect.width <= 0 ||
        rect.height <= 0 ||
        style.visibility === 'hidden' ||
        style.display === 'none' ||
        e.closest('[hidden],[aria-hidden="true"]')
      )
        return null;
      const label =
        e.getAttribute('aria-label') ||
        e.labels?.[0]?.textContent ||
        e.getAttribute('placeholder') ||
        '';
      const own = [e.type, e.name, e.id, e.autocomplete, label].join(' ');
      const context = e.closest('form,fieldset,[role="dialog"]');
      if (
        sensitive.test(own) ||
        (context &&
          sensitive.test(
            context.getAttribute('aria-label') ||
              context.querySelector('legend,h1,h2,label')?.textContent ||
              '',
          )) ||
        e.querySelector('input,textarea,[contenteditable="true"]')
      )
        return null;
      const input = e.matches('input,textarea,select,[contenteditable="true"]');
      const name = (input ? label : e.innerText || label).trim().slice(0, 200);
      if (sensitive.test(name)) return null;
      const role =
        e.getAttribute('role') ||
        (e.tagName === 'A'
          ? 'link'
          : e.tagName === 'BUTTON'
            ? 'button'
            : input
              ? 'textbox'
              : 'text');
      return {
        index,
        role,
        name,
        tag: e.tagName,
        type: e.type || '',
        href: e.tagName === 'A' ? e.href : null,
        searchResult:
          !!e.querySelector('h2,h3') ||
          !!e.closest('h2,h3') ||
          !!e.closest('[data-sokoban-container]'),
        download: e.hasAttribute('download'),
        enabled: !e.disabled,
        fingerprint: JSON.stringify([
          e.tagName,
          e.type || '',
          name,
          e.tagName === 'A' ? e.href : null,
        ]),
        sensitive: false,
      };
    })
    .filter(Boolean)
    .slice(0, 200);
}
export const browserSelector =
  'a[href],button,input,textarea,select,[role="button"],[role="link"],[role="tab"],h1,h2,h3,p,li';

export function publicBrowserUrl(value) {
  try {
    const u = new URL(value);
    u.username = '';
    u.password = '';
    u.hash = '';
    for (const key of [...u.searchParams.keys()]) if (key !== 'q') u.searchParams.delete(key);
    return u.href;
  } catch {
    return 'about:blank';
  }
}
