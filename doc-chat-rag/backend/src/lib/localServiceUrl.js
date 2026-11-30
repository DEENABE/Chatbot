import { isPrivateLanHostname } from '../middleware/localOrigin.js';

/**
 * Validate before any request: a local service must never receive a remote public URL
 * or URL credentials. When `allowPrivateLan` is explicitly enabled (in `DEPLOY_MODE=lan`),
 * RFC1918 / ULA / intranet `.local` hosts are also permitted for dedicated office GPU servers.
 */
export function localServiceUrl(value, name = 'Service URL', { allowPrivateLan = false } = {}) {
  let url;
  try {
    url = new URL(value);
  } catch {
    /* handled below */
  }
  const loopback = url && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  const privateLan = allowPrivateLan && url && isPrivateLanHostname(url.hostname);
  if (
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    (!loopback && !privateLan) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  ) {
    throw new Error(
      allowPrivateLan
        ? `${name} must be an HTTP(S) localhost or private LAN origin without credentials, path, query or fragment.`
        : `${name} must be an HTTP(S) localhost origin without credentials, path, query or fragment.`,
    );
  }
  return url.origin;
}
