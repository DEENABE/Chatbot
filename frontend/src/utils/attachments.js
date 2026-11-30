export const DOCUMENT_ACCEPT =
  '.pdf,.docx,.doc,.pptx,.ppt,.rtf,.txt,.md,.csv,.tsv,.xlsx,.xlsm,.xls,.json,.jsonl,.ndjson,.html,.htm,.xml,.log,.yaml,.yml,.zip,.rar';
export const ATTACHMENT_ACCEPT = `${DOCUMENT_ACCEPT},.png,.jpg,.jpeg,.webp`;
export const MAX_ATTACHMENT_SIZE = 100 * 1024 * 1024;
export const MAX_IMAGE_ATTACHMENT_SIZE = 10 * 1024 * 1024;
export const MAX_ATTACHMENTS = 20;
export const MAX_ARCHIVE_SIZE = 512 * 1024 * 1024;
const supported = new Set(ATTACHMENT_ACCEPT.split(','));
export function validateAttachment(file) {
  const parts = String(file.name || '').split('.');
  const extension = parts.length > 1 ? `.${parts.pop().toLowerCase()}` : '';
  if (!extension || !supported.has(extension))
    return /\.(png|jpe?g|gif|webp|bmp|tiff?)$/i.test(file.name)
      ? 'Image files require a compatible local vision model. Use screen capture when vision is available.'
      : 'Supported formats: PDF, DOCX, DOC, PPTX, PPT, RTF, TXT, Markdown, CSV, TSV, XLSX, XLSM, XLS, JSON, JSONL, HTML, XML, LOG, YAML, ZIP, RAR, PNG, JPEG and WebP. Images require a compatible local vision model.';
  if (!file.size) return 'This file is empty.';
  if (/\.(png|jpe?g|webp)$/i.test(file.name) && file.size > MAX_IMAGE_ATTACHMENT_SIZE)
    return 'This image exceeds the 10 MB upload limit.';
  if (/\.(?:zip|rar)$/i.test(file.name)) {
    if (file.size > MAX_ARCHIVE_SIZE) return 'This archive exceeds the 512 MB upload limit.';
  } else if (file.size > MAX_ATTACHMENT_SIZE) return 'This file exceeds the 100 MB upload limit.';
  return null;
}
export function shouldLoadChatTools(task, attachments, continuation, classify) {
  if (continuation) return true;
  if (!classify(task)) return false;
  if (!attachments?.length) return true;
  return /^(?:(?:can|could|would|will) you\s+)?(?:please\s+)?(?:open|launch|start|close|install|download|update|upgrade|reinstall|uninstall|fix|repair|diagnose|check|turn|set|change|create|write|save|move|copy|delete|rename)\b/i.test(
    String(task).trim(),
  );
}
export function formatBytes(bytes) {
  return bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    : `${Math.max(1, Math.ceil((bytes || 0) / 1024))} KB`;
}
export function parseMetadata(value) {
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
// Why a desktop step failed, in words. Codes come from the desktop tools; unknown codes fall back to a generic line.
const DESKTOP_FAILURE = {
  WINDOW_NOT_FOUND: 'its window was not found (closed or replaced)',
  AMBIGUOUS_WINDOW: 'several matching windows are open',
  STALE_SNAPSHOT: 'the window changed since it was read',
  CONTROL_NOT_FOUND: 'that control is no longer there',
  CONTROL_NOT_CLICKABLE: 'that control cannot be clicked',
  TARGET_OCCLUDED: 'another window covers the target',
  UI_NO_VERIFIED_CHANGE: 'no visible change could be verified',
  UI_EXECUTION_UNCERTAIN: 'the result could not be confirmed',
  FOCUS_UNVERIFIED: 'the window could not be focused',
  UI_BUSY: 'another UI action is still running',
  APP_NOT_FOUND: 'the application was not found',
  APP_NOT_INSTALLED: 'the application does not appear to be installed',
  REGISTRY_REFRESH_FAILED: 'the installed-app list could not be refreshed',
  APP_PERMISSION_DENIED: 'App Permissions do not allow this action',
  UI_INSPECTION_FAILED: 'the window could not be read',
};
const short = (value, max = 40) => {
  const text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};
/** One line per desktop step: application, action, target control and verification. Never typed text, paths or window contents. */
function desktopStatus(action, result) {
  const d = result.data && typeof result.data === 'object' ? result.data : {};
  const app = short(d.application?.name || d.snapshot?.application?.name || d.app?.name);
  const where = app ? ` in ${app}` : '';
  if (result.success === false || result.error || d.success === false) {
    const code = String(result.error?.code || d.status || d.code || '');
    const reason = DESKTOP_FAILURE[code] || 'the step could not be completed';
    return `Desktop step failed${where}: ${reason}${/^[A-Z_]{3,40}$/.test(code) ? ` (${code})` : ''}.`;
  }
  if (action === 'open' || action === 'observe') {
    const count = Number.isInteger(d.accessibleElements)
      ? d.accessibleElements
      : d.elements?.length;
    return `${action === 'open' ? 'Opened and observed' : 'Observed'} ${app || 'the application'}${
      Number.isInteger(count)
        ? `: ${count} controls via ${short(d.provider || 'UI Automation', 20)}`
        : ''
    }`;
  }
  if (action === 'saveAs')
    return `Saved${where}${d.verification?.status === 'verified' ? ' and verified on disk' : ''}`;
  const verified = d.status === 'UI_ACTION_VERIFIED' || d.verification?.status === 'verified';
  const operation = short(d.operation || action, 20);
  const target = d.targetLabel ? ` “${short(d.targetLabel)}”` : '';
  return `${operation.charAt(0).toUpperCase()}${operation.slice(1)}${target}${where}: ${
    verified ? 'verified' : 'not verified yet'
  }`;
}
export function toolStatus(message) {
  let result;
  try {
    result = JSON.parse(message.content || '{}');
  } catch {
    result = {};
  }
  if (result.needsConfirmation) return 'Waiting for your approval';
  if (result.needsAppChoice) return 'Waiting for your application choice';
  if (/^desktop_/.test(message.tool_name || ''))
    return desktopStatus(message.tool_name.slice('desktop_'.length), result);
  if (result.success === false || result.error)
    return 'The action could not be completed. You can retry or check Diagnostics.';
  const name = message.tool_name || '';
  if (/^software_/.test(name)) {
    const data = result.data || {};
    if (
      ['INSTALL_VERIFIED', 'INSTALLED', 'ALREADY_INSTALLED'].includes(data.status) &&
      data.verification?.status === 'verified'
    )
      return 'Software installation verified';
    if (data.status === 'DOWNLOADED_VERIFIED') return 'Installer downloaded and verified';
    if (data.requiresChoice) return 'Choose the software identity';
    if (data.status === 'HANDOFF_REQUIRED') return 'User-assisted installation required';
    return 'Software discovery step completed';
  }
  if (/install|winget/i.test(name)) return 'Application installation step completed';
  if (/repair/i.test(name)) return 'System repair step completed';
  if (/launch|open/i.test(name)) return 'Application action completed';
  if (/file/i.test(name)) return 'File action completed';
  return 'System check completed';
}
