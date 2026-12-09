// Side-effect module, imported FIRST by main.jsx so window.toolEngine exists before
// services/toolEngine.js and the stores read it. Inert in production builds and in
// the Electron app (import.meta.env.DEV is false / preload already defined the APIs).
import { installDevToolBridge } from './devToolBridge.js';

function isLoopbackDevHost(raw) {
  try {
    const parsed = new URL(String(raw || ''));
    return (
      ['http:', 'https:'].includes(parsed.protocol) &&
      ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(parsed.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

if (import.meta.env.DEV && !window.electronAPI) {
  const host = import.meta.env.VITE_DEV_TOOL_HOST;
  if (host && isLoopbackDevHost(host)) {
    installDevToolBridge(host);
    console.info(`[dev-tools] Desktop tools bridged to ${host}`);
  } else if (host) {
    console.error('[dev-tools] Refused non-loopback VITE_DEV_TOOL_HOST.');
  } else {
    console.warn(
      '[dev-tools] Desktop tools are OFF in this tab. Start the app from the repo root with `npm run dev` (not `dev:plain`, not `vite` alone). See docs/LOCALHOST_TOOL_MODE.md.',
    );
  }
}
