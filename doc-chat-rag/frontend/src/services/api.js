import axios from 'axios';
import { readNdjson } from './ndjson.js';

export const API_BASE =
  /^https?:$/.test(window.location.protocol) ? '/api' : 'http://127.0.0.1:3001/api';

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

export async function getToken() {
  if (!devFallbackToken) devFallbackToken = readDevSessionStorage();
  return devFallbackToken;
}

export async function setSession(token) {
  if (!token) return;
  devFallbackToken = token;
  writeDevSessionStorage(token);
}

export async function clearSession() {
  devFallbackToken = null;
  writeDevSessionStorage(null);
}

export const api = axios.create({ baseURL: API_BASE, timeout: 120000 });

api.interceptors.request.use(async (config) => {
  const token = await getToken();
  if (token) {
    config.headers['Authorization'] = `Bearer ${token}`;
  }
  return config;
});

api.interceptors.response.use(
  (response) => response,
  async (error) => {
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
              headers: { Authorization: `Bearer ${currentToken}` },
              cache: 'no-store',
            });
            confirmedExpired = probe.status === 401;
          } catch {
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
  'Cannot reach the local backend (port 3001). It is restarting or stopped. Start it with "npm run dev" and ask again.';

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
  { onToken, onSources, onDone, onMemory, onRoute, onStatus, onStage, onUsage, onUserUpdated, signal },
) {
  const token = await getToken();
  const headers = { 'Content-Type': 'application/json' };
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
      if (event.type === 'status') onStatus?.(event.text);
      if (event.type === 'stage') onStage?.(event.stage, event.label);
      if (event.type === 'usage') onUsage?.(event.usage);
      if (event.type === 'user_updated') onUserUpdated?.(event.user);
      if (event.type === 'done') onDone(event.message, event.conversationId, event.usage);
      if (event.type === 'error') throw new Error(event.error);
    },
    { signal },
  );
  if (!finished && !signal?.aborted)
    throw new Error('The response ended before the model finished. Please ask again.');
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
  delete: (id) => api.delete(`/history/${id}`),
  clearAll: () => api.delete('/history'),
  update: (id, updates) => api.patch(`/history/${id}`, updates),
  switchVersion: (id, messageId) => api.post(`/history/${id}/switch`, { messageId }),
  branch: (id, messageId) => api.post(`/history/${id}/branch`, { messageId }),
  feedback: (messageId, rating, comment = '') =>
    api.put(`/history/messages/${encodeURIComponent(messageId)}/feedback`, {
      rating,
      ...(comment ? { comment } : {}),
    }),
  reaction: (messageId, emoji) =>
    api.put(`/history/messages/${encodeURIComponent(messageId)}/reaction`, { emoji }),
  learning: () => api.get('/history/learning'),
  deleteLearning: (ruleId) => api.delete(`/history/learning/${encodeURIComponent(ruleId)}`),
  clearLearning: () => api.delete('/history/learning'),
  exportChat: (id, format = 'md') =>
    api.get(`/history/${id}/export`, { params: { format }, responseType: 'blob' }),
  archived: () => api.get('/history', { params: { archived: 1 } }),
  createFolder: (name) => api.post('/history/folders', { name }),
  updateFolder: (id, name) => api.patch(`/history/folders/${id}`, { name }),
  deleteFolder: (id) => api.delete(`/history/folders/${id}`),
};

// Documents API calls
export const documents = {
  get: (params) => api.get('/documents', { params }),
  upload: (formData, onUploadProgress, signal) =>
    api.post('/upload', formData, {
      onUploadProgress,
      signal,
      timeout: 600000,
    }),
  delete: (id) => api.delete(`/documents/${id}`),
};

// File agent: generated files (PDF, Word, Excel, CSV, PowerPoint) and folder organize plans.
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

// Document Intelligence API
export const docintel = {
  capabilities: () => api.get('/docintel/capabilities'),
  inspect: (id) => api.get(`/docintel/documents/${encodeURIComponent(id)}`),
  result: (id, page = 1, pageSize = 100) =>
    api.get(`/docintel/results/${encodeURIComponent(id)}`, { params: { page, pageSize } }),
  job: (id) => api.get(`/docintel/jobs/${encodeURIComponent(id)}`),
  cancel: (id) => api.post(`/docintel/jobs/${encodeURIComponent(id)}/cancel`),
};

// Backups API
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

// Workspaces API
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
  chooseDirectory: () => api.post('/workspaces/choose-directory', {}, { timeout: 310000 }),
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
  resolveLongTerm: (id, useVersionId) =>
    api.post(
      `/memory/long-term/${encodeURIComponent(id)}/resolve`,
      useVersionId ? { useVersionId } : {},
    ),
  get: (type) => api.get(`/memory${type ? `?type=${type}` : ''}`),
  create: (content, type) => api.post('/memory', { content, type }),
  delete: (id) => api.delete(`/memory/${id}`),
  clear: (type) => api.delete(`/memory${type ? `?type=${type}` : ''}`),
};

// Voice input: a WAV recording in, text out (Windows on-device speech recognition).
export const transcribe = {
  audio: (formData) =>
    api.post('/transcribe', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    }),
};

// Translator API (local IndicTrans2 + Ollama fallback, text & document translation + doc export)
export const translate = {
  status: () => api.get('/translate/status'),
  text: (payload) => api.post('/translate', payload, { timeout: 240000 }),
  exportDocument: (payload) => api.post('/translate/export', payload, { timeout: 180000 }),
  document: async (formData, { onProgress, onDone, signal } = {}) => {
    const token = await getToken();
    const headers = { Accept: 'application/x-ndjson' };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    formData.set('stream', 'true');

    const response = await postToBackend(
      `${API_BASE}/translate/document`,
      { method: 'POST', headers, body: formData, signal },
      'Translator server',
    );

    if (!response.body) {
      throw new Error('Translation response body is empty.');
    }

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

    if (!finalResult && !signal?.aborted) {
      throw new Error('Document translation ended before completing. Please try again.');
    }
    return finalResult;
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

// Stats API
export const stats = {
  get: () => api.get('/stats'),
};

// Offline Enterprise License API
export const licenseApi = {
  status: () => api.get('/license'),
  install: (license) => api.post('/license/install', { license }),
  remove: () => api.delete('/license'),
};

// Global Compliance Audit Log API (Admin only)
export const auditApi = {
  list: (params = {}) => api.get('/audit', { params }),
  verify: () => api.get('/audit/verify'),
  exportLogs: (format = 'csv', params = {}) =>
    api.get('/audit/export', { params: { ...params, format }, responseType: 'blob' }),
  prune: (retentionDays) => api.post('/audit/prune', { retentionDays }),
};
