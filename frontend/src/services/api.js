import axios from 'axios';
import { readNdjson } from './ndjson.js';

export const API_BASE =
  window.electronAPI?.getApiBaseUrl?.() ||
  (/^https?:$/.test(window.location.protocol) ? '/api' : 'http://127.0.0.1:3001/api');

// In-memory fallback for the non-Electron dev path (`npm run dev`, a plain
// Vite/browser tab with no preload script). Also mirrored to tab-scoped
// sessionStorage (cleared automatically when the tab closes, never written to
// localStorage) so Vite HMR or a file-watch reload mid-query does not drop the
// active dev session token and log the user out.
let devFallbackToken = null;
const DEV_SESSION_KEY = 'chanakya-dev-session-token';

function readDevSessionStorage() {
  try {
    return typeof window !== 'undefined'
      ? window.sessionStorage?.getItem(DEV_SESSION_KEY) || null
      : null;
  } catch {
    return null;
  }
}

function writeDevSessionStorage(token) {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return;
    if (token) window.sessionStorage.setItem(DEV_SESSION_KEY, token);
    else window.sessionStorage.removeItem(DEV_SESSION_KEY);
  } catch {
    /* ignore storage restrictions */
  }
}

// The session token is held in the Electron main process (see
// electron/services/SessionStore.js), not in the renderer's localStorage:
// localStorage is readable by any script running in this page (a future
// XSS's first move), and it persists on disk across app restarts. Neither
// is true of a plain in-memory variable in a different OS process — closing
// the app clears it, and reaching it at all requires going through the
// narrow, explicit IPC bridge below rather than a blanket storage API.
export async function getToken() {
  if (window.sessionAPI) return window.sessionAPI.getToken();
  if (!devFallbackToken) devFallbackToken = readDevSessionStorage();
  return devFallbackToken;
}

export async function setSession(token) {
  if (!token) return;
  if (window.sessionAPI) {
    await window.sessionAPI.setToken(token);
  } else {
    devFallbackToken = token;
    writeDevSessionStorage(token);
  }
}

export async function clearSession() {
  if (window.sessionAPI) {
    await window.sessionAPI.clearToken();
  } else {
    devFallbackToken = null;
    writeDevSessionStorage(null);
  }
}

export const api = axios.create({ baseURL: API_BASE, timeout: 120000 });
const apiClientKey = window.electronAPI?.getApiClientKey?.() || '';

// Active user-initiated operations (chat streams, translations, backups, workspace indexing, file
// downloads, speech transcription). Background status polls (health, stats, tasks) are excluded so
// they never keep an idle session alive on their own.
let inFlightOperations = 0;
const operationListeners = new Set();
const BACKGROUND_PROBE_URL =
  /\/(?:health|stats|tasks|models\/loaded|coding\/tasks|coding\/workspaces\/[^/]+\/runtime|workspaces\/[^/]+\/status)\b/i;

function notifyOperationChange() {
  for (const listener of operationListeners) {
    try {
      listener(inFlightOperations);
    } catch {
      /* listener errors never break API calls */
    }
  }
}

export function beginOperation() {
  inFlightOperations += 1;
  notifyOperationChange();
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    inFlightOperations = Math.max(0, inFlightOperations - 1);
    notifyOperationChange();
  };
}

export function getActiveOperationCount() {
  return inFlightOperations;
}

export function onActiveOperationsChange(listener) {
  operationListeners.add(listener);
  return () => operationListeners.delete(listener);
}

// Attach the session token to every request
api.interceptors.request.use(async (config) => {
  if (!config._skipIdleOperation && !BACKGROUND_PROBE_URL.test(String(config.url || ''))) {
    config._endOperation = beginOperation();
  }
  if (apiClientKey) config.headers['X-Chanakya-Client'] = apiClientKey;
  const token = await getToken();
  if (token) {
    config.headers['Authorization'] = `Bearer ${token}`;
  }
  return config;
});

// A 401 on an authenticated session means the session token is gone (expired,
// revoked by a password change elsewhere, or never existed). Verify before
// clearing so a 401 from login/password confirmation or a transient mid-query
// check never falsely logs out an active session.
api.interceptors.response.use(
  (response) => {
    response?.config?._endOperation?.();
    return response;
  },
  async (error) => {
    error?.config?._endOperation?.();
    const status = error?.response?.status;
    const reqUrl = String(error?.config?.url || '');
    const hadAuthHeader = Boolean(
      error?.config?.headers?.Authorization || error?.config?.headers?.authorization,
    );
    const isAuthEndpoint = /\/auth\/(?:login|register|forgot-password|reset-password|logout)\b/i.test(
      reqUrl,
    );
    if (status === 401 && hadAuthHeader && !isAuthEndpoint) {
      const currentToken = await getToken();
      if (currentToken) {
        let confirmedExpired = /\/auth\/me\b/i.test(reqUrl);
        if (!confirmedExpired) {
          try {
            const probe = await fetch(`${API_BASE}/auth/me`, {
              headers: {
                Authorization: `Bearer ${currentToken}`,
                ...(apiClientKey ? { 'X-Chanakya-Client': apiClientKey } : {}),
              },
              cache: 'no-store',
            });
            confirmedExpired = probe.status === 401;
          } catch {
            // Backend restarting or unreachable mid-query — not an expired session.
            confirmedExpired = false;
          }
        }
        if (confirmedExpired) {
          await clearSession();
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new Event('chanakya:session-expired'));
          }
        }
      }
    }
    return Promise.reject(error);
  },
);

const BACKEND_DOWN_MESSAGE =
  'Cannot reach the Chanakya backend (port 3001). It is restarting or stopped. Start it with "npm run dev" and ask again.';

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
      },
      { once: true },
    );
  });
}

// The dev UI talks to the backend through Vite's proxy. When the backend is down or mid-restart
// (`node --watch` restarts it on every source edit), the proxy answers a bare 5xx with an empty
// body, and the packaged app's fetch rejects outright. Neither is an auth problem, so logging in
// again never helped; wait for the backend to come back instead.
async function waitForBackend(signal, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const health = await fetch(`${API_BASE}/health`, { signal, cache: 'no-store' });
      if (health.ok) return true;
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
    }
    await sleep(1000, signal);
  }
  return false;
}

// POST that survives a backend restart: one retry, only when the request never got an answer
// from the backend itself (network failure, or a proxy 5xx with no body).
async function postToBackend(url, init, label) {
  for (let attempt = 0; ; attempt += 1) {
    let response;
    try {
      response = await fetch(url, init);
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      if (attempt === 0 && (await waitForBackend(init.signal))) continue;
      throw new Error(BACKEND_DOWN_MESSAGE, { cause: error });
    }
    if (response.ok) return response;

    const raw = await response.text();
    if (!raw.trim() && response.status >= 500) {
      if (attempt === 0 && (await waitForBackend(init.signal))) continue;
      throw new Error(BACKEND_DOWN_MESSAGE);
    }
    let detail = raw;
    try {
      detail = JSON.parse(raw).error;
    } catch {
      // keep raw
    }
    throw new Error(detail || `${label} returned HTTP ${response.status}.`);
  }
}

export async function streamChat(
  payload,
  {
    onToken,
    onSources,
    onDone,
    onToolCall,
    onMemory,
    onRoute,
    onSoftwareChoice,
    onStatus,
    onStage,
    onUsage,
    onUserUpdated,
    signal,
  },
) {
  const endOperation = beginOperation();
  try {
    const token = await getToken();
    const headers = { 'Content-Type': 'application/json' };
    if (apiClientKey) headers['X-Chanakya-Client'] = apiClientKey;
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const response = await postToBackend(
      `${API_BASE}/chat`,
      { method: 'POST', headers, body: JSON.stringify(payload), signal },
      'Chat server',
    );

    if (!response.body) {
      throw new Error('Chat response body is empty');
    }

    let finished = false;
    await readNdjson(
      response,
      (event) => {
        if (event.type === 'done') finished = true;
        if (event.type === 'token') onToken(event.text);
        if (event.type === 'sources') onSources(event.sources);
        if (event.type === 'memory') onMemory?.(event.decision);
        if (event.type === 'route') onRoute?.(event);
        if (event.type === 'software_choice') onSoftwareChoice?.(event);
        if (event.type === 'status') onStatus?.(event.text);
        if (event.type === 'stage') onStage?.(event.stage, event.label);
        if (event.type === 'usage') onUsage?.(event.usage);
        if (event.type === 'user_updated') onUserUpdated?.(event.user);
        if (event.type === 'tool_call' && onToolCall) onToolCall(event.toolCall);
        if (event.type === 'done') onDone(event.message, event.conversationId, event.usage);
        if (event.type === 'error') throw new Error(event.error);
      },
      { signal },
    );
    // A stream that just stops (backend restarted, connection dropped) used to leave an empty bubble.
    if (!finished && !signal?.aborted)
      throw new Error('The response ended before the model finished. Please ask again.');
  } finally {
    endOperation();
  }
}

export async function streamRepair(payload, handlers) {
  return streamNdjson(`${API_BASE}/repair`, payload, handlers);
}

export async function streamAgent(payload, handlers) {
  return streamNdjson(`${API_BASE}/agent`, payload, handlers);
}

async function streamNdjson(url, payload, { onEvent, signal }) {
  const endOperation = beginOperation();
  try {
    const token = await getToken();
    const headers = { 'Content-Type': 'application/json' };
    if (apiClientKey) headers['X-Chanakya-Client'] = apiClientKey;
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    // No automatic retry here: agent/repair runs act on the computer, and replaying one after the
    // backend died mid-run could repeat an action. Only the message is made clear.
    let response;
    try {
      response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload), signal });
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      throw new Error(BACKEND_DOWN_MESSAGE, { cause: error });
    }

    if (!response.ok) {
      const raw = await response.text();
      if (!raw.trim() && response.status >= 500) throw new Error(BACKEND_DOWN_MESSAGE);
      let detail = raw;
      try {
        detail = JSON.parse(raw).error;
      } catch {
        /* keep raw */
      }
      throw new Error(detail || `Agent server returned HTTP ${response.status}.`);
    }
    if (!response.body) {
      throw new Error('Agent response body is empty');
    }

    let finished = false;
    await readNdjson(
      response,
      (event) => {
        if (['final', 'error', 'aborted'].includes(event.type)) finished = true;
        onEvent(event);
      },
      { signal },
    );
    if (!finished)
      throw new Error(
        'The diagnostic stream ended before a final result. Check Diagnostics before retrying.',
      );
  } finally {
    endOperation();
  }
}

// Auth API calls
export const auth = {
  // { organizationSignIn, selfRegistration, loginHint }: company sign-in hides Register.
  options: () => api.get('/auth/options'),
  login: (credentials) => api.post('/auth/login', credentials),
  register: (userData) => api.post('/auth/register', userData),
  logout: () => api.post('/auth/logout'),
  me: () => api.get('/auth/me'),
  profileStats: () => api.get('/auth/profile-stats'),
  updateProfile: (profileData) => api.patch('/auth/profile', profileData),
  avatar: () => api.get('/auth/avatar', { responseType: 'blob' }),
  uploadAvatar: (file) => {
    const formData = new FormData();
    formData.append('avatar', file, file.name || 'avatar');
    return api.put('/auth/avatar', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    });
  },
  removeAvatar: () => api.delete('/auth/avatar'),
  changePassword: (currentPassword, newPassword) =>
    api.post('/auth/change-password', { currentPassword, newPassword }),
  deleteAccount: (password) => api.delete('/auth/account', { data: { password } }),
  forgotPassword: (username) => api.post('/auth/forgot-password', { username }),
  resetPassword: (token, newPassword) => api.post('/auth/reset-password', { token, newPassword }),
};

// History API calls
export const history = {
  get: () => api.get('/history'),
  search: (q) => api.get(`/history/search?q=${encodeURIComponent(q)}`),
  delete: (id) => api.delete(`/history/${encodeURIComponent(id)}`),
  clearAll: () => api.delete('/history'),
  // Self-learning rules from thumbs up / down
  learning: () => api.get('/history/learning'),
  deleteLearning: (ruleId) => api.delete(`/history/learning/${encodeURIComponent(ruleId)}`),
  clearLearning: () => api.delete('/history/learning'),
  update: (id, updates) => api.patch(`/history/${encodeURIComponent(id)}`, updates),
  // CHAT-01 / CHAT-03
  switchVersion: (id, messageId) =>
    api.post(`/history/${encodeURIComponent(id)}/switch`, { messageId }),
  branch: (id, messageId) => api.post(`/history/${encodeURIComponent(id)}/branch`, { messageId }),
  feedback: (messageId, rating, comment = '') =>
    api.put(`/history/messages/${encodeURIComponent(messageId)}/feedback`, {
      rating,
      ...(comment ? { comment } : {}),
    }),
  reaction: (messageId, emoji) =>
    api.put(`/history/messages/${encodeURIComponent(messageId)}/reaction`, { emoji }),
  exportChat: (id, format = 'md') =>
    api.get(`/history/${encodeURIComponent(id)}/export`, { params: { format }, responseType: 'blob' }),
  archived: () => api.get('/history', { params: { archived: 1 } }),

  createFolder: (name) => api.post('/history/folders', { name }),
  updateFolder: (id, name) => api.patch(`/history/folders/${encodeURIComponent(id)}`, { name }),
  deleteFolder: (id) => api.delete(`/history/folders/${encodeURIComponent(id)}`),
};

// Documents API calls
export const documents = {
  get: (params) => api.get('/documents', { params }),
  upload: (formData, onUploadProgress, signal) =>
    // A folder can contain many documents, and each one is parsed and
    // embedded (via Ollama) synchronously before the response comes back.
    // If Ollama's model was idle-unloaded (see unloadIdleModel), the first
    // embedding call also pays a cold-load cost on top of that. The
    // instance-wide 120s timeout was getting hit even for a single small
    // docx whenever that cold-load happened, so uploads get a much longer
    // budget than every other request.
    api.post('/upload', formData, {
      onUploadProgress,
      signal,
      timeout: 600000,
    }),
  delete: (id) => api.delete(`/documents/${encodeURIComponent(id)}`),
};

// File agent: generated files (PDF, Word, Excel, CSV…) and folder organize plans.
export const fileAgent = {
  download: (id) =>
    api.get(`/file-agent/outputs/${encodeURIComponent(id)}`, {
      responseType: 'blob',
      timeout: 300000,
    }),
  plan: (id) => api.get(`/file-agent/plans/${encodeURIComponent(id)}`),
  apply: (id) =>
    api.post(`/file-agent/plans/${encodeURIComponent(id)}/apply`, {}, { timeout: 300000 }),
  undo: (id) =>
    api.post(`/file-agent/plans/${encodeURIComponent(id)}/undo`, {}, { timeout: 300000 }),
};

export const docintel = {
  capabilities: () => api.get('/docintel/capabilities'),
  inspect: (id) => api.get(`/docintel/documents/${encodeURIComponent(id)}`),
  result: (id, page = 1, pageSize = 100) =>
    api.get(`/docintel/results/${encodeURIComponent(id)}`, { params: { page, pageSize } }),
  job: (id) => api.get(`/docintel/jobs/${encodeURIComponent(id)}`),
  cancel: (id) => api.post(`/docintel/jobs/${encodeURIComponent(id)}/cancel`),
};

/** Settings → Backups (OPS-02). A restore is staged and applied at the next start. */
export const backups = {
  list: () => api.get('/backups'),
  create: () => api.post('/backups', {}, { timeout: 600000 }),
  verify: (id) =>
    api.post(`/backups/${encodeURIComponent(id)}/verify`, {}, { timeout: 600000 }),
  restore: (id, password) =>
    api.post(`/backups/${encodeURIComponent(id)}/restore`, { password }, { timeout: 600000 }),
  cancelRestore: () => api.delete('/backups/restore'),
  remove: (id) => api.delete(`/backups/${encodeURIComponent(id)}`),
};

/** Workspace → Tasks monitor: uploads, document jobs and agent tasks in one list. */
export const tasks = {
  list: () => api.get('/tasks', { timeout: 15000 }),
  retry: ({ id }) => api.post(`/upload/jobs/${encodeURIComponent(id)}/retry`),
  cancel: ({ kind, id }) =>
    kind === 'upload'
      ? api.delete(`/upload/jobs/${encodeURIComponent(id)}`)
      : api.post(`/docintel/jobs/${encodeURIComponent(id)}/cancel`),
};

export const workspaces = {
  get: () => api.get('/workspaces'),
  create: (data) => api.post('/workspaces', data),
  update: (id, data) => api.patch(`/workspaces/${encodeURIComponent(id)}`, data),
  activate: (id) => api.post(`/workspaces/${encodeURIComponent(id)}/activate`),
  files: (id) => api.get(`/workspaces/${encodeURIComponent(id)}/files`),
  status: (id) => api.get(`/workspaces/${encodeURIComponent(id)}/status`),
  index: (id, data = {}) =>
    api.post(`/workspaces/${encodeURIComponent(id)}/index`, data, { timeout: 600000 }),
  pause: (id) => api.post(`/workspaces/${encodeURIComponent(id)}/pause`),
  removeIndex: (id) => api.delete(`/workspaces/${encodeURIComponent(id)}/index`),
  // Native Windows folder dialog opened by the local backend (browser/localhost mode).
  chooseDirectory: () => api.post('/workspaces/choose-directory', {}, { timeout: 310000 }),
};

// Coding operations stay in the authenticated local backend; renderer code
// never receives filesystem handles or a shell execution bridge.
export const coding = {
  createProject: (payload) => api.post('/coding/projects', payload),
  runtime: (workspaceId, signal) =>
    api.get(`/coding/workspaces/${encodeURIComponent(workspaceId)}/runtime`, { signal }),
  executionPolicy: (workspaceId, policy) =>
    api.post(`/coding/workspaces/${encodeURIComponent(workspaceId)}/execution-policy`, policy),
  stopProcess: (workspaceId, jobId) =>
    api.post(
      `/coding/workspaces/${encodeURIComponent(workspaceId)}/processes/${encodeURIComponent(jobId)}/stop`,
    ),
  openPreview: (workspaceId, jobId) =>
    api.post(
      `/coding/workspaces/${encodeURIComponent(workspaceId)}/processes/${encodeURIComponent(jobId)}/open`,
    ),
  models: (signal) => api.get('/coding/models', { signal }),
  // Limiter panel: live GPU/RAM/loaded-model monitor and manual unload.
  resources: (signal) => api.get('/coding/resources', { signal }),
  freeModels: () => api.post('/coding/resources/free'),
  tasks: (signal) => api.get('/coding/tasks', { signal }),
  tree: (workspaceId, signal) =>
    api.get(`/coding/workspaces/${encodeURIComponent(workspaceId)}/tree`, { signal }),
  file: (workspaceId, path, signal) =>
    api.get(`/coding/workspaces/${encodeURIComponent(workspaceId)}/file`, {
      params: { path },
      signal,
    }),
  authorize: (workspaceId, write = true) =>
    api.post(`/coding/workspaces/${encodeURIComponent(workspaceId)}/authorize`, { write }),
  start: (payload) => api.post('/coding/tasks', payload),
  task: (taskId, signal) => api.get(`/coding/tasks/${encodeURIComponent(taskId)}`, { signal }),
  approve: (taskId, approvalId, approved) =>
    api.post(`/coding/tasks/${encodeURIComponent(taskId)}/approval`, { approvalId, approved }),
  cancel: (taskId) => api.post(`/coding/tasks/${encodeURIComponent(taskId)}/cancel`),
  tool: (workspaceId, tool, params = {}) =>
    api.post(
      `/coding/workspaces/${encodeURIComponent(workspaceId)}/tools`,
      { tool, params },
      { timeout: 915000 },
    ),
  approveTool: (workspaceId, approvalId, approved) =>
    api.post(
      `/coding/workspaces/${encodeURIComponent(workspaceId)}/approvals/${encodeURIComponent(approvalId)}`,
      { approved },
      { timeout: 915000 },
    ),
};

// Models API
export const models = {
  get: ({ force = false } = {}) => api.get('/models', force ? { params: { refresh: 1 } } : undefined),
  settings: ({ force = false } = {}) =>
    api.get('/models/settings', force ? { params: { refresh: 1 } } : undefined),
  saveSettings: (preferences) => api.put('/models/settings', preferences),
  loaded: () => api.get('/models/loaded'),
  unload: () => api.post('/models/unload'),
};

// Memory API
export const memories = {
  longTerm: () => api.get('/memory/long-term'),
  saveLongTerm: (value) => api.post('/memory/long-term', value),
  updateLongTerm: (id, value) => api.patch(`/memory/long-term/${encodeURIComponent(id)}`, value),
  deleteLongTerm: (id) => api.delete(`/memory/long-term/${encodeURIComponent(id)}`),
  // MEM-02: useVersionId = the alternative to switch to; null keeps the current value.
  resolveLongTerm: (id, useVersionId) =>
    api.post(
      `/memory/long-term/${encodeURIComponent(id)}/resolve`,
      useVersionId ? { useVersionId } : {},
    ),
  get: (type) => api.get(`/memory${type ? `?type=${encodeURIComponent(type)}` : ''}`),
  create: (content, type) => api.post('/memory', { content, type }),
  delete: (id) => api.delete(`/memory/${encodeURIComponent(id)}`),
  clear: (type) => api.delete(`/memory${type ? `?type=${encodeURIComponent(type)}` : ''}`),
};

// Transcribe API
export const transcribe = {
  audio: (formData) =>
    api.post('/transcribe', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    }),
};

// Stats API
export const stats = {
  get: () => api.get('/stats'),
};

// Translator API (local IndicTrans2 + Ollama fallback): text & document translation, export.
// Timeouts are longer than the default 120s: a cold model load plus a long text can take minutes.
export const translate = {
  status: () => api.get('/translate/status'),
  // payload: { text, sourceLanguage, targetLanguage, outputFormat? }
  text: (payload) => api.post('/translate', payload, { timeout: 240000 }),
  exportDocument: (payload) => api.post('/translate/export', payload, { timeout: 180000 }),
  document: async (formData, { onProgress, onDone, signal } = {}) => {
    const endOperation = beginOperation();
    try {
      const token = await getToken();
      const headers = { Accept: 'application/x-ndjson' };
      if (apiClientKey) headers['X-Chanakya-Client'] = apiClientKey;
      if (token) headers['Authorization'] = `Bearer ${token}`;
      formData.set('stream', 'true');

      const response = await postToBackend(
        `${API_BASE}/translate/document`,
        { method: 'POST', headers, body: formData, signal },
        'Translator server',
      );
      if (!response.body) throw new Error('Translation response body is empty.');

      let finalResult = null;
      await readNdjson(
        response,
        (event) => {
          if (event.type === 'progress') onProgress?.(event);
          if (event.type === 'done') {
            finalResult = event.result;
            onDone?.(event.result);
          }
          if (event.type === 'error') throw new Error(event.error || 'Document translation failed.');
        },
        { signal },
      );
      if (!finalResult && !signal?.aborted)
        throw new Error('Document translation ended before completing. Please try again.');
      return finalResult;
    } finally {
      endOperation();
    }
  },
};

// Prompt Generator API (dashboard stats, templates, history, categories, import/export, file extraction)
export const prompts = {
  state: () => api.get('/prompts/state'),
  saveHistory: (payload) => api.post('/prompts/history', payload),
  deleteHistory: (id) => api.delete(`/prompts/history/${encodeURIComponent(id)}`),
  clearHistory: () => api.delete('/prompts/history'),
  createTemplate: (payload) => api.post('/prompts/templates', payload),
  updateTemplate: (id, payload) =>
    api.patch(`/prompts/templates/${encodeURIComponent(id)}`, payload),
  deleteTemplate: (id) => api.delete(`/prompts/templates/${encodeURIComponent(id)}`),
  createCategory: (payload) => api.post('/prompts/categories', payload),
  updateCategory: (id, payload) =>
    api.patch(`/prompts/categories/${encodeURIComponent(id)}`, payload),
  deleteCategory: (id) => api.delete(`/prompts/categories/${encodeURIComponent(id)}`),
  exportData: () => api.get('/prompts/export'),
  importData: (data, mode = 'merge') => api.post('/prompts/import', { data, mode }),
  resetDefaults: (clearHistory = false) => api.post('/prompts/reset', { clearHistory }),
  extractFiles: (files) => {
    const formData = new FormData();
    for (const file of files) {
      formData.append('files', file, file.name || 'document');
    }
    return api.post('/prompts/extract', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 180000,
    });
  },
};

// Repair feedback / dataset API
export const repair = {
  inspect: (id) => api.get(`/orchestrate/checkpoints/${encodeURIComponent(id)}`),
  resume: (id, body, signal) =>
    api.post(`/orchestrate/checkpoints/${encodeURIComponent(id)}/resume`, body, { signal }),
  renew: (id, body) =>
    api.post(`/orchestrate/checkpoints/${encodeURIComponent(id)}/confirmation/renew`, body),
  cancel: (id, requestId) =>
    api.post(`/orchestrate/checkpoints/${encodeURIComponent(id)}/cancel`, {
      requestId,
    }),
  feedback: (sessionId, worked, note = '') =>
    api.post('/repair/feedback', { sessionId, worked, note }),
  sessions: () => api.get('/repair/sessions'),
  dataset: () => api.get('/repair/dataset'),
};
