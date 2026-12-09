import { create } from 'zustand';
import * as apiService from '../services/api.js';
import { advanceStage } from '../chat/generationStage.js';
import { needsResumableUpload, uploadResumable } from '../services/resumableUpload.js';
import { validateAttachment, MAX_ATTACHMENTS, parseMetadata } from '../utils/attachments.js';
import { getFileRelativePath } from '../utils/folderDrop.js';
import { isImageFile, normalizeImageForUpload } from '../utils/clipboardFiles.js';
import { isAppBusy } from '../hooks/idlePolicy.js';
import { useTranslatorStore } from './useTranslatorStore.js';
import { usePromptGeneratorStore } from './usePromptGeneratorStore.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isValidUuid = (value) => typeof value === 'string' && UUID_RE.test(value);

export const useAppStore = create((set, get) => ({
  // User Management
  user: null,
  authWelcomeEvent: null, // 'login' | 'register' | null — triggers welcome bot celebration
  clearAuthWelcomeEvent: () => set({ authWelcomeEvent: null }),
  profileStats: { chats: 0, folders: 0, docs: 0, facts: 0, updatedAt: null },
  isAuthLoading: true,
  // True while the voice recorder is listening.
  micListening: false,
  setMicListening: (listening) => set({ micListening: listening }),

  fetchProfileStats: async () => {
    if (!get().user) return null;
    try {
      const response = await apiService.auth.profileStats();
      const { user, stats, updatedAt } = response.data || {};
      set((state) => ({
        ...(user ? { user } : {}),
        profileStats: {
          chats: Number(stats?.chats ?? state.conversations.length) || 0,
          folders: Number(stats?.folders ?? state.folders.length) || 0,
          docs: Number(stats?.docs ?? state.documents.length) || 0,
          facts: Number(stats?.facts ?? state.memories.length) || 0,
          updatedAt: updatedAt || new Date().toISOString(),
        },
      }));
      return response.data;
    } catch {
      return null;
    }
  },

  login: async (username, password) => {
    const response = await apiService.auth.login({ username, password });
    const { user, token } = response.data;
    await apiService.setSession(token);
    set({ user, isAuthLoading: false, authWelcomeEvent: 'login' });
    get().fetchHistory();
    get().fetchDocuments();
    get().fetchProfileStats();
    const signedInId = user?.id;
    setTimeout(() => {
      if (get().user?.id !== signedInId) return;
      get().fetchActiveWorkspace();
      get().fetchMemories();
      get().fetchLearningRules?.();
    }, 150);
    return user;
  },

  register: async (username, displayName, password, department = '') => {
    const response = await apiService.auth.register({
      username,
      displayName,
      password,
      department,
    });
    const { user, token } = response.data;
    await apiService.setSession(token);
    set({ user, isAuthLoading: false, authWelcomeEvent: 'register' });
    get().fetchHistory();
    get().fetchDocuments();
    get().fetchProfileStats();
    const signedInId = user?.id;
    setTimeout(() => {
      if (get().user?.id !== signedInId) return;
      get().fetchMemories();
      get().fetchActiveWorkspace();
    }, 150);
    return user;
  },

  logout: async () => {
    get().clearAttachments();
    get().stopAllGenerations();
    useTranslatorStore.getState().reset();
    usePromptGeneratorStore.getState().resetStoreOnLogout?.();
    if (await apiService.getToken()) {
      await apiService.auth.logout().catch(() => {});
    }
    await apiService.clearSession();
    set({
      user: null,
      authWelcomeEvent: null,
      profileStats: { chats: 0, folders: 0, docs: 0, facts: 0, updatedAt: null },
      conversations: [],
      folders: [],
      activeChatId: null,
      activeMessages: [],
      backgroundChats: {},
      generatingChats: {},
      documents: [],
      memories: [],
      activeWorkspaceId: null,
      modelPreferences: null,
    });
    get().loadAvatar();
  },

  clearChat: () => {
    get().clearAttachments();
    get()._parkActiveChat();
    set({
      activeMessages: [],
      activeChatId: null,
      activeSources: [],
      isGenerating: false,
      activeAbortController: null,
    });
  },

  changePassword: async (currentPassword, newPassword) => {
    const response = await apiService.auth.changePassword(currentPassword, newPassword);
    await apiService.setSession(response.data.token);
  },

  deleteAccount: async (password) => {
    get().clearAttachments();
    get().stopAllGenerations();
    useTranslatorStore.getState().reset();
    usePromptGeneratorStore.getState().resetStoreOnLogout?.();
    await apiService.auth.deleteAccount(password);
    await apiService.clearSession();
    set({
      user: null,
      authWelcomeEvent: null,
      profileStats: { chats: 0, folders: 0, docs: 0, facts: 0, updatedAt: null },
      conversations: [],
      folders: [],
      activeChatId: null,
      activeMessages: [],
      backgroundChats: {},
      generatingChats: {},
      documents: [],
      memories: [],
      activeWorkspaceId: null,
      modelPreferences: null,
    });
    get().loadAvatar();
  },

  requestPasswordReset: async (username) => {
    const response = await apiService.auth.forgotPassword(username);
    return response.data.message;
  },

  resetPasswordWithToken: async (token, newPassword) => {
    await apiService.auth.resetPassword(token, newPassword);
  },

  updateProfile: async (data) => {
    try {
      const response = await apiService.auth.updateProfile(data);
      set({ user: response.data.user });
      get().fetchProfileStats();
    } catch (err) {
      console.error('Failed to update profile:', err);
      throw err;
    }
  },

  // Profile picture as an object URL
  avatar: { stamp: null, url: null },
  loadAvatar: async () => {
    const stamp = get().user?.avatarUpdatedAt ?? null;
    const current = get().avatar;
    if (current.stamp === stamp && (current.url || !stamp)) return;
    if (!stamp) {
      if (current.url) URL.revokeObjectURL(current.url);
      set({ avatar: { stamp: null, url: null } });
      return;
    }
    if (get().avatarLoading === stamp) return;
    set({ avatarLoading: stamp });
    try {
      const response = await apiService.auth.avatar();
      if ((get().user?.avatarUpdatedAt ?? null) !== stamp) return;
      if (get().avatar.url) URL.revokeObjectURL(get().avatar.url);
      set({ avatar: { stamp, url: URL.createObjectURL(response.data) } });
    } catch {
      set({ avatar: { stamp, url: null } });
    } finally {
      if (get().avatarLoading === stamp) set({ avatarLoading: null });
    }
  },
  avatarLoading: null,
  uploadAvatar: async (file) => {
    const response = await apiService.auth.uploadAvatar(file);
    set((state) => ({
      user: state.user && { ...state.user, avatarUpdatedAt: response.data.avatarUpdatedAt },
    }));
    await get().loadAvatar();
  },
  removeAvatar: async () => {
    await apiService.auth.removeAvatar();
    set((state) => ({ user: state.user && { ...state.user, avatarUpdatedAt: null } }));
    await get().loadAvatar();
  },

  checkAuth: async () => {
    set({ isAuthLoading: true });
    const token = await apiService.getToken();
    if (!token) {
      set({ isAuthLoading: false });
      return;
    }
    try {
      const response = await apiService.auth.me();
      set({ user: response.data.user, isAuthLoading: false });
      get().fetchHistory();
      get().fetchDocuments();
      get().fetchMemories();
      get().fetchActiveWorkspace();
      get().fetchProfileStats();
    } catch (err) {
      set({ isAuthLoading: false });
      if (err?.response?.status === 401) {
        get().logout();
      } else {
        console.warn('Backend unreachable — cannot verify session yet.');
      }
    }
  },

  // Input Text & Image Vision Capture
  inputText: '',
  setInputText: (text) => set({ inputText: text }),
  pendingScreenCapture: null,
  setPendingScreenCapture: (capture) => set({ pendingScreenCapture: capture }),

  // Chat Transcript Width ('wide' | 'normal' | 'narrow') — like Claude's Transcript Width
  transcriptWidth: (() => {
    const saved =
      localStorage.getItem('chanakya-transcript-width') ||
      localStorage.getItem('chanakya-response-length');
    if (saved === 'small') return 'narrow';
    return ['wide', 'normal', 'narrow'].includes(saved) ? saved : 'normal';
  })(),
  setTranscriptWidth: (width) => {
    const mapped = width === 'small' ? 'narrow' : width;
    const next = ['wide', 'normal', 'narrow'].includes(mapped) ? mapped : 'normal';
    localStorage.setItem('chanakya-transcript-width', next);
    set({ transcriptWidth: next });
  },

  // Agent Persona (kept at default now that topbar uses Response Length)
  selectedAgentProfile: 'default',
  selectAgentProfile: (profile) => {
    set({ selectedAgentProfile: profile || 'default' });
  },

  // Models Selection
  models: [],
  selectedModelId: localStorage.getItem('chanakya-model') || '',
  isModelsLoading: false,
  modelsFetchedAt: 0,
  fetchModels: async ({ force = false } = {}) => {
    if (get().isModelsLoading) return;
    if (!force && get().models.length > 0 && Date.now() - get().modelsFetchedAt < 15_000) return;
    set({ isModelsLoading: true });
    try {
      const response = await apiService.models.get({ force });
      const models = response.data.models || [];
      const installedIds = new Set(models.filter((m) => m.installed !== false).map((m) => m.id));
      const prevPrefs = get().modelPreferences;
      const cleanedPrefs =
        prevPrefs && prevPrefs.generalModel && installedIds.size && !installedIds.has(prevPrefs.generalModel)
          ? { ...prevPrefs, generalModel: '' }
          : prevPrefs;
      set({
        models,
        isModelsLoading: false,
        modelsFetchedAt: Date.now(),
        ...(cleanedPrefs !== prevPrefs ? { modelPreferences: cleanedPrefs } : {}),
      });

      const currentChoice = models.find((m) => m.id === get().selectedModelId);
      if ((!currentChoice || !currentChoice.installed) && models.length > 0) {
        const installed = models.filter((m) => m.installed);
        const preferred =
          installed.find((m) => /(?:^|\/)(?:qwen[_-])?qwen3\.5(?:[:_-]|$)/i.test(m.id)) ||
          installed.find((m) => /(?:^|\/)(?:qwen[_-])?qwen3[:-]14b/i.test(m.id)) ||
          installed.find((m) => /^qwen/i.test(m.family || '') || /(?:^|\/)qwen/i.test(m.id)) ||
          installed[0];
        if (preferred) {
          get().selectModel(preferred.id);
        }
      }
    } catch (err) {
      set({ isModelsLoading: false });
      console.error('Failed to fetch models:', err);
    }
  },
  selectModel: (modelId) => {
    localStorage.setItem('chanakya-model', modelId);
    set({ selectedModelId: modelId });
  },

  modelPreferences: null,
  fetchModelPreferences: async ({ force = false } = {}) => {
    const { data } = await apiService.models.settings({ force });
    const liveIds = new Set((data.models || []).map((m) => m.id));
    const prefs = data.preferences || null;
    const generalOk =
      prefs?.generalModel && (!liveIds.size || liveIds.has(prefs.generalModel));
    const sanitized =
      prefs && prefs.generalModel && !generalOk ? { ...prefs, generalModel: '' } : prefs;
    set({ modelPreferences: sanitized });
    if (generalOk) get().selectModel(prefs.generalModel);
    return sanitized;
  },
  saveModelPreferences: async (patch) => {
    const previous = get().modelPreferences || (await get().fetchModelPreferences());
    // Merge per-model thinking levels cleanly so updating one model preserves all other models.
    const mergedModelLevels = patch.modelThinkingLevels
      ? { ...(previous?.modelThinkingLevels || {}), ...patch.modelThinkingLevels }
      : previous?.modelThinkingLevels;
    const syncedPatch = {
      ...patch,
      ...(mergedModelLevels ? { modelThinkingLevels: mergedModelLevels } : {}),
      ...(patch.thinkingLevel && patch.thinking === undefined
        ? { thinking: patch.thinkingLevel !== 'low' }
        : {}),
    };
    const next = { ...previous, ...syncedPatch };
    delete next.agentModels;
    const installedIds = get().models.map((m) => m.id);
    for (const key of ['generalModel', 'windowsModel'])
      if (next[key] && installedIds.length && !installedIds.includes(next[key])) next[key] = '';
    set({ modelPreferences: { ...previous, ...syncedPatch } });
    if (patch.generalModel) get().selectModel(patch.generalModel);
    try {
      const { data } = await apiService.models.saveSettings(next);
      set({ modelPreferences: data.preferences });
      return data.preferences;
    } catch (err) {
      set({ modelPreferences: previous });
      if (previous.generalModel) get().selectModel(previous.generalModel);
      throw err;
    }
  },

  unloadIdleModel: async () => {
    if (
      !get().user ||
      get().isGenerating ||
      Object.keys(get().generatingChats).length ||
      get().isUploadingDocs
    )
      return;
    try {
      await apiService.models.unload();
    } catch {
      // Ollama may be down or already unloaded
    }
  },

  // Chat History
  conversations: [],
  folders: [],
  activeChatId: null,
  isHistoryLoading: false,

  fetchHistory: async () => {
    if (!get().user) return;
    set({ isHistoryLoading: true });
    try {
      const response = await apiService.history.get();
      const serverConversations = response.data.conversations || [];
      const serverIds = new Set(serverConversations.map((c) => c.id));
      const { conversations: prevConversations, generatingChats, backgroundChats, activeChatId } = get();
      const pendingLocal = (prevConversations || []).filter(
        (c) =>
          !serverIds.has(c.id) &&
          (generatingChats[c.id] || backgroundChats[c.id] || (c._optimistic && c.id === activeChatId)),
      );
      set({
        conversations: [...pendingLocal, ...serverConversations],
        folders: response.data.folders || [],
        isHistoryLoading: false,
      });
      const activeId = get().activeChatId;
      if (activeId) {
        const chat = serverConversations.find((c) => c.id === activeId);
        if (chat && !get().generatingChats[activeId]) {
          set({ activeMessages: chat.messages || [] });
        }
      }
    } catch (err) {
      set({ isHistoryLoading: false });
      console.error('Failed to fetch history:', err);
    }
  },

  selectChat: (chatId, fallbackMessages = null) => {
    if (chatId && chatId === get().activeChatId) return;
    get().clearAttachments();
    get()._parkActiveChat();
    const state = get();
    const run = chatId ? state.generatingChats[chatId] : null;
    let messages = [];
    let background = state.backgroundChats;
    if (chatId && background[chatId]) {
      messages = background[chatId];
      const { [chatId]: _taken, ...rest } = background;
      background = rest;
    } else if (chatId) {
      messages =
        state.conversations.find((c) => c.id === chatId)?.messages || fallbackMessages || [];
    }
    set({
      backgroundChats: background,
      activeChatId: chatId,
      activeMessages: messages,
      activeSources: [],
      isGenerating: !!run,
      activeAbortController: run?.controller || null,
    });
  },

  createChat: () => {
    get().clearAttachments();
    get()._parkActiveChat();
    set({
      activeChatId: null,
      activeMessages: [],
      activeSources: [],
      isGenerating: false,
      activeAbortController: null,
    });
  },

  deleteChat: async (chatId) => {
    try {
      get()._abortChatRun(chatId);
      await apiService.history.delete(chatId);
      if (get().activeChatId === chatId) {
        set({
          activeChatId: null,
          activeMessages: [],
          activeSources: [],
          isGenerating: false,
          activeAbortController: null,
        });
      }
      get().fetchHistory();
      get().fetchProfileStats();
    } catch (err) {
      console.error('Failed to delete chat:', err);
    }
  },

  clearAllChats: async () => {
    try {
      get().stopAllGenerations();
      get().clearAttachments();
      await apiService.history.clearAll();
      set({
        conversations: [],
        activeChatId: null,
        activeMessages: [],
        activeSources: [],
        backgroundChats: {},
        generatingChats: {},
        isGenerating: false,
        activeAbortController: null,
      });
      get().fetchHistory();
      get().fetchProfileStats();
    } catch (err) {
      console.error('Failed to clear chat history:', err);
    }
  },

  renameChat: async (chatId, title) => {
    try {
      await apiService.history.update(chatId, { title });
      get().fetchHistory();
    } catch (err) {
      console.error('Failed to rename chat:', err);
    }
  },

  pinChat: async (chatId, isPinned) => {
    try {
      await apiService.history.update(chatId, { isPinned });
      get().fetchHistory();
    } catch (err) {
      console.error('Failed to pin chat:', err);
    }
  },

  bookmarkChat: async (chatId, isBookmarked) => {
    try {
      await apiService.history.update(chatId, { isBookmarked });
      get().fetchHistory();
    } catch (err) {
      console.error('Failed to bookmark chat:', err);
    }
  },

  regenerateMessage: async (assistantId) => {
    if (!get().activeChatId || get().isGenerating) return;
    const messages = get().activeMessages;
    const index = messages.findIndex((m) => m.id === assistantId);
    const userIndex =
      index < 0
        ? messages.findLastIndex((m) => m.role === 'user')
        : messages.slice(0, index).findLastIndex((m) => m.role === 'user');
    if (userIndex < 0) return;
    const question = messages[userIndex];
    const questionAttachments = parseMetadata(question.attachments) || [];
    // The old answer stays on screen, faded, until the new answer starts streaming in; it then
    // remains reachable as another version (‹ 1 / 2 ›).
    set({
      activeMessages:
        index >= 0
          ? [...messages.slice(0, userIndex + 1), { ...messages[index], regenerating: true }]
          : messages.slice(0, userIndex + 1),
    });
    await get().sendMessage(question.content || '', null, null, questionAttachments, {
      reuseUserMessage: question,
    });
  },

  /** Re-answer with an explicit source mode ('general' | 'library' | 'hybrid'), saving a new version (< 1 / 2 >). */
  regenerateWithMode: async (assistantId, sourceMode) => {
    if (!get().activeChatId || get().isGenerating) return;
    if (!['auto', 'general', 'library', 'hybrid'].includes(sourceMode)) return;
    const messages = get().activeMessages;
    const index = messages.findIndex((m) => m.id === assistantId);
    const userIndex =
      index < 0 ? -1 : messages.slice(0, index).findLastIndex((m) => m.role === 'user');
    if (userIndex < 0) return;
    const question = messages[userIndex];
    const questionAttachments = parseMetadata(question.attachments) || [];
    set({
      activeMessages:
        index >= 0
          ? [...messages.slice(0, userIndex + 1), { ...messages[index], regenerating: true }]
          : messages.slice(0, userIndex + 1),
    });
    await get().sendMessage(question.content || '', null, null, questionAttachments, {
      reuseUserMessage: question,
      sourceMode,
    });
  },

  editMessage: async (messageId, text) => {
    if (!get().activeChatId || !String(text || '').trim()) return;
    const messages = get().activeMessages;
    const index = messages.findIndex((m) => m.id === messageId);
    if (index < 0) return;
    const original = messages[index];
    set({ activeMessages: messages.slice(0, index) });
    await get().sendMessage(text, null, null, parseMetadata(original.attachments), {
      parentId: original.parentId ?? null,
    });
  },

  switchMessageVersion: async (messageId, direction) => {
    const chatId = get().activeChatId;
    const message = get().activeMessages.find((m) => m.id === messageId);
    const target = message?.siblingIds?.[(message.siblingIndex ?? 0) + direction];
    if (!chatId || !target || get().isGenerating) return;
    try {
      const { data } = await apiService.history.switchVersion(chatId, target);
      if (get().activeChatId === chatId) set({ activeMessages: data.messages || [] });
      get().fetchHistory();
    } catch (err) {
      console.error('Failed to switch message version:', err);
    }
  },

  branchFromMessage: async (messageId) => {
    const chatId = get().activeChatId;
    if (!chatId) return null;
    try {
      const { data } = await apiService.history.branch(chatId, messageId);
      await get().fetchHistory();
      get().selectChat(data.conversation.id);
      return data.conversation;
    } catch (err) {
      console.error('Failed to branch the conversation:', err);
      return null;
    }
  },

  /**
   * Thumbs up / down on an answer; the same rating again clears it. `comment` (the reason given
   * with a thumbs down) saves the rating as given instead of toggling it.
   * Returns `{ ok: true, learnedSummary, totalLessons }` so the UI can show what the AI learned live.
   */
  rateMessage: async (messageId, rating, comment = '') => {
    const current = get().activeMessages.find((m) => m.id === messageId)?.feedback || null;
    const next = comment ? rating : current === rating ? null : rating;
    set((state) => ({
      activeMessages: state.activeMessages.map((m) =>
        m.id === messageId ? { ...m, feedback: next } : m,
      ),
    }));
    try {
      const response = await apiService.history.feedback(messageId, next, comment);
      const { learnedSummary = null, totalLessons = null } = response?.data || {};
      if (totalLessons !== null || learnedSummary) {
        set((state) => ({
          totalLearningLessons:
            typeof totalLessons === 'number' ? totalLessons : state.totalLearningLessons,
          lastLearnedNotice: learnedSummary,
        }));
      }
      return { ok: true, rating: next, learnedSummary, totalLessons };
    } catch (err) {
      set((state) => ({
        activeMessages: state.activeMessages.map((m) =>
          m.id === messageId ? { ...m, feedback: current } : m,
        ),
      }));
      console.error('Failed to save feedback:', err);
      return false;
    }
  },

  // Self-learning rules collected from live thumbs-up / thumbs-down feedback
  learningRules: [],
  totalLearningLessons: 0,
  lastLearnedNotice: null,
  fetchLearningRules: async () => {
    if (!get().user) return [];
    try {
      const { data } = await apiService.history.learning();
      const rules = data.rules || [];
      set({ learningRules: rules, totalLearningLessons: data.totalLessons ?? rules.length });
      return rules;
    } catch {
      return [];
    }
  },
  deleteLearningRule: async (ruleId) => {
    await apiService.history.deleteLearning(ruleId);
    await get().fetchLearningRules();
  },
  clearLearningRules: async () => {
    await apiService.history.clearLearning();
    set({ learningRules: [], totalLearningLessons: 0 });
  },

  // Live Claude-style token usage & remaining context telemetry (per chat + session)
  tokenUsageByChat: {},
  sessionTokensTotal: 0,
  _recordTokenUsage: (chatId, usage) => {
    if (!chatId || !usage) return;
    set((state) => {
      const prev = state.tokenUsageByChat[chatId] || {};
      const nextEntry = {
        ...prev,
        ...usage,
        updatedAt: Date.now(),
      };
      const addSession =
        usage.phase === 'final' && Number.isFinite(usage.totalTokens) ? usage.totalTokens : 0;
      return {
        tokenUsageByChat: {
          ...state.tokenUsageByChat,
          [chatId]: nextEntry,
        },
        ...(addSession ? { sessionTokensTotal: state.sessionTokensTotal + addSession } : {}),
      };
    });
  },

  /** One emoji reaction per answer; picking the same emoji again removes it. */
  reactToMessage: async (messageId, emoji) => {
    const current = get().activeMessages.find((m) => m.id === messageId)?.reaction || null;
    const next = current === emoji ? null : emoji;
    const apply = (value) =>
      set((state) => ({
        activeMessages: state.activeMessages.map((m) =>
          m.id === messageId ? { ...m, reaction: value } : m,
        ),
      }));
    apply(next);
    try {
      await apiService.history.reaction(messageId, next);
    } catch (err) {
      apply(current);
      console.error('Failed to save reaction:', err);
    }
  },

  continueAnswer: () =>
    get().sendMessage(
      'Continue your previous answer from exactly where it stopped. Do not repeat what you already wrote.',
    ),

  archiveChat: async (chatId, isArchived = true) => {
    try {
      await apiService.history.update(chatId, { isArchived });
      if (isArchived && get().activeChatId === chatId) get().createChat();
      get().fetchHistory();
    } catch (err) {
      console.error('Failed to archive chat:', err);
    }
  },

  exportChat: async (chatId, format = 'md') => {
    try {
      const response = await apiService.history.exportChat(chatId, format);
      const disposition = response.headers?.['content-disposition'] || '';
      const name = decodeURIComponent(
        /filename="([^"]+)"/.exec(disposition)?.[1] || `chat.${format}`,
      );
      const url = URL.createObjectURL(response.data);
      const link = Object.assign(document.createElement('a'), { href: url, download: name });
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      return true;
    } catch (err) {
      console.error('Failed to export chat:', err);
      return false;
    }
  },

  moveChatToFolder: async (chatId, folderId) => {
    try {
      await apiService.history.update(chatId, { folderId });
      get().fetchHistory();
    } catch (err) {
      console.error('Failed to move chat to folder:', err);
    }
  },

  // Folder CRUD
  createFolder: async (name) => {
    try {
      await apiService.history.createFolder(name);
      get().fetchHistory();
      get().fetchProfileStats();
    } catch (err) {
      console.error('Failed to create folder:', err);
    }
  },

  renameFolder: async (folderId, name) => {
    try {
      await apiService.history.updateFolder(folderId, name);
      get().fetchHistory();
    } catch (err) {
      console.error('Failed to rename folder:', err);
    }
  },

  deleteFolder: async (folderId) => {
    try {
      await apiService.history.deleteFolder(folderId);
      get().fetchHistory();
      get().fetchProfileStats();
    } catch (err) {
      console.error('Failed to delete folder:', err);
    }
  },

  // Chat Streaming
  activeMessages: [],
  isGenerating: false,
  activeSources: [],

  sendMessage: async (
    content,
    screenCapture,
    _continuation = null,
    attachments = [],
    options = {},
  ) => {
    const reuse = options.reuseUserMessage || null;
    if (!content.trim() && !screenCapture && !attachments.length) return;
    if (get().isGenerating) {
      get().stopGeneration();
      await new Promise((resolve) => setTimeout(resolve, 60));
    }

    let chatId = get().activeChatId;
    if (!chatId) {
      chatId = crypto.randomUUID
        ? crypto.randomUUID()
        : Math.random().toString(36).substring(2, 15);
    }

    const tempUserMessage = reuse || {
      id: crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).substring(2, 15),
      chatId,
      role: 'user',
      ...(options.parentId !== undefined ? { parentId: options.parentId } : {}),
      content: content.trim(),
      attachments: attachments.map(
        ({ id, name, size, mimeType, status, scope, mediaType, kind, width, height, relativePath, folder }) => ({
          id,
          name,
          size,
          mimeType,
          status,
          scope,
          mediaType,
          kind,
          width,
          height,
          ...(relativePath ? { relativePath } : {}),
          ...(folder ? { folder } : {}),
        }),
      ),
      createdAt: new Date().toISOString(),
    };

    const attachmentIds = reuse
      ? (parseMetadata(reuse.attachments) || []).map((attachment) => attachment.id)
      : attachments.map((attachment) => attachment.id);

    const chatAbortController = new AbortController();
    const nowIso = new Date().toISOString();
    const rawTitle = (content.trim() || attachments[0]?.name || 'New Chat').replace(/\s+/g, ' ');
    const optimisticTitle = rawTitle.length > 60 ? `${rawTitle.slice(0, 57)}...` : rawTitle;
    set((state) => {
      const cleanedMessages = reuse
        ? state.activeMessages.filter((m) => !m.stopped)
        : state.activeMessages;
      const nextMessages = reuse ? cleanedMessages : [...cleanedMessages, tempUserMessage];
      const existsInHistory = (state.conversations || []).some((c) => c.id === chatId);
      const nextConversations = existsInHistory
        ? state.conversations.map((c) =>
            c.id === chatId ? { ...c, updatedAt: nowIso, messages: nextMessages } : c,
          )
        : [
            {
              id: chatId,
              title: optimisticTitle,
              createdAt: nowIso,
              updatedAt: nowIso,
              folderId: null,
              isPinned: false,
              isBookmarked: false,
              messages: nextMessages,
              _optimistic: true,
            },
            ...(state.conversations || []),
          ];
      return {
        activeChatId: chatId,
        activeMessages: nextMessages,
        conversations: nextConversations,
        isGenerating: true,
        generationStage: 'receiving',
        generationStageAt: Date.now(),
        generationPhaseLabel: null,
        activeSources: [],
        activeAbortController: chatAbortController,
        generatingChats: {
          ...state.generatingChats,
          [chatId]: { controller: chatAbortController, startedAt: Date.now() },
        },
      };
    });

    const onScreen = () => get().activeChatId === chatId;
    let needsHistorySync = false;

    const tempAssistantMessage = {
      id: crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).substring(2, 15),
      chatId,
      role: 'assistant',
      content: '',
      createdAt: new Date().toISOString(),
    };

    get()._updateChat(chatId, (messages) => [...messages, tempAssistantMessage]);

    const startTime = Date.now();
    let tokenCount = 0;
    const setStage = (next) => {
      const current = get().generationStage;
      const stage = advanceStage(current, next);
      if (stage !== current)
        set({
          generationStage: stage,
          generationStageAt: Date.now(),
          ...(stage !== 'thinking' ? { generationPhaseLabel: null } : {}),
        });
    };

    try {
      const chatHistory = get()
        ._chatMessages(chatId)
        .slice(0, -1)
        // The faded answer being regenerated is not part of the conversation sent to the model.
        .filter((m) => !m.regenerating)
        .filter((m) => m.role !== 'assistant' || String(m.content || '').trim())
        .map((m) => ({
          role: m.role,
          content: m.content,
        }));

      const hasValidUserUuid = isValidUuid(tempUserMessage.id);
      const treeFields = {
        ...(options.parentId !== undefined && !reuse && isValidUuid(options.parentId)
          ? { parentId: options.parentId }
          : {}),
        ...(reuse && hasValidUserUuid ? { regenerate: true } : {}),
      };

      const activePrefs = get().modelPreferences;
      const activeThinkingKey = activePrefs?.generalModel || 'auto';
      const activeThinkingLevel =
        options.thinkingLevel ||
        activePrefs?.modelThinkingLevels?.[activeThinkingKey] ||
        activePrefs?.thinkingLevel ||
        (activePrefs?.thinking === false ? 'low' : 'medium');
      await apiService.streamChat(
        {
          message: content.trim(),
          history: chatHistory,
          model: null,
          thinkingLevel: activeThinkingLevel,
          conversationId: chatId,
          workspaceId: get().activeWorkspaceId,
          ...(hasValidUserUuid ? { userMessageId: tempUserMessage.id } : {}),
          ...treeFields,
          attachmentIds,
          screenCapture,
          agentProfile: 'default',
          // The server decides per message whether to use General AI, the Library or both ('auto').
          // Only an explicit per-answer re-run (regenerateWithMode) asks for a specific source.
          sourceMode: options.sourceMode || 'auto',
        },
        {
          signal: chatAbortController.signal,
          onSources: (sources) => {
            if (onScreen()) set({ activeSources: sources });
            get()._updateChat(chatId, (messages) =>
              messages.map((m) => (m.id === tempAssistantMessage.id ? { ...m, sources } : m)),
            );
          },
          onRoute: (route) => {
            if (onScreen()) setStage(route.queued ? 'waiting' : 'thinking');
            if (route?.provenance) {
              get()._updateChat(chatId, (messages) =>
                messages.map((m) =>
                  m.id === tempAssistantMessage.id ? { ...m, provenance: route.provenance } : m,
                ),
              );
            }
          },
          onStage: (stage, label) => {
            if (!onScreen()) return;
            setStage(stage);
            // Multi-step answers report a safe phase ("Planning tasks", "Verifying answer"); never a model name.
            const phaseLabel = stage === 'thinking' && typeof label === 'string' ? label.slice(0, 60) : null;
            if (get().generationPhaseLabel !== phaseLabel) set({ generationPhaseLabel: phaseLabel });
          },
          onUsage: (usage) => {
            get()._recordTokenUsage(chatId, {
              ...usage,
              isLive: usage?.phase !== 'final',
              liveStreamTokens: usage?.phase === 'final' ? usage.completionTokens : 0,
            });
          },
          onUserUpdated: (updatedUser) => {
            if (updatedUser) set({ user: updatedUser });
          },
          onToken: (token) => {
            tokenCount++;
            if (tokenCount === 1 && onScreen()) {
              setStage('generating');
            }
            get()._updateChat(chatId, (messages) =>
              messages
                // Regenerate: the old answer stays (faded) until the new one starts to arrive.
                .filter((m) => !m.regenerating)
                .map((m) =>
                  m.id === tempAssistantMessage.id ? { ...m, content: m.content + token } : m,
                ),
            );
            const duration = (Date.now() - startTime) / 1000;
            const liveTps = duration > 0.1 ? Math.round(tokenCount / duration) : 0;
            // Live-update token counter on every few chunks so the Claude ring animates smoothly.
            if (tokenCount === 1 || tokenCount % 3 === 0) {
              const cur = get().tokenUsageByChat[chatId] || {};
              const limit = cur.contextLimit || get().modelPreferences?.contextWindow || 8192;
              const promptToks = cur.promptTokens || 0;
              const liveTotal = promptToks + tokenCount;
              get()._recordTokenUsage(chatId, {
                phase: 'streaming',
                isLive: true,
                contextLimit: limit,
                promptTokens: promptToks,
                completionTokens: tokenCount,
                liveStreamTokens: tokenCount,
                totalTokens: liveTotal,
                remainingTokens: Math.max(0, limit - liveTotal),
                usedPercent: Math.min(100, Math.round((liveTotal / limit) * 100)),
                tokensPerSec: liveTps,
              });
            }
            if (duration > 0.1 && onScreen()) {
              set((state) => ({
                metrics: {
                  ...state.metrics,
                  tokensPerSec: liveTps,
                  latency: Math.round(duration * 1000),
                },
              }));
            }
          },
          onStatus: () => {
            if (onScreen()) setStage('thinking');
          },
          onMemory: (decision) => {
            const notice =
              decision === 'ASK_USER'
                ? 'That preference was not saved. Say "Remember ..." or save it in Memory settings.'
                : decision === 'DO_NOT_SAVE'
                  ? 'That content was not saved as long-term memory.'
                  : decision === 'SAVE' || decision === 'UPDATE_EXISTING'
                    ? 'Saved to your long-term memory.'
                    : null;
            if (decision === 'SAVE' || decision === 'UPDATE_EXISTING') {
              get().fetchMemories();
              get().fetchProfileStats();
            }
            if (notice)
              get()._updateChat(chatId, (messages) =>
                messages.map((m) =>
                  m.id === tempAssistantMessage.id
                    ? { ...m, content: m.content + notice + '\n\n' }
                    : m,
                ),
              );
          },
          onDone: (doneMessage, _conversationId, usage) => {
            needsHistorySync = true;
            if (doneMessage && typeof doneMessage.content === 'string' && doneMessage.content.trim()) {
              get()._updateChat(chatId, (messages) =>
                messages
                  .filter((m) => !m.regenerating)
                  .map((m) =>
                    m.id === tempAssistantMessage.id
                      ? { ...m, ...doneMessage, provenance: doneMessage.provenance || m.provenance }
                      : m,
                  ),
              );
            }
            if (usage) {
              get()._recordTokenUsage(chatId, {
                ...usage,
                phase: 'final',
                isLive: false,
              });
            } else {
              const cur = get().tokenUsageByChat[chatId];
              if (cur?.isLive) {
                get()._recordTokenUsage(chatId, { ...cur, isLive: false });
              }
            }
          },
        },
      );
    } catch (err) {
      if (err.name !== 'AbortError') {
        console.error('Chat error:', err);
        get()._updateChat(chatId, (messages) =>
          messages.map((m) =>
            m.id === tempAssistantMessage.id
              ? {
                  ...m,
                  content: `Error: ${err.message || 'Could not generate response.'}`,
                }
              : m,
          ),
        );
      }
    }

    get()._endRun(chatId, chatAbortController);
    if (needsHistorySync) {
      await get().fetchHistory();
      get()._dropBackground(chatId);
      get().fetchProfileStats();
    }
  },

  // Per-chat generation tracking
  generatingChats: {},
  backgroundChats: {},
  _chatMessages: (chatId) =>
    chatId === get().activeChatId ? get().activeMessages : get().backgroundChats[chatId] || [],
  _updateChat: (chatId, change) =>
    set((state) => {
      if (state.activeChatId === chatId) return { activeMessages: change(state.activeMessages) };
      if (state.generatingChats[chatId] || state.backgroundChats[chatId])
        return {
          backgroundChats: {
            ...state.backgroundChats,
            [chatId]: change(state.backgroundChats[chatId] || []),
          },
        };
      return {};
    }),
  _parkActiveChat: () => {
    const { activeChatId, generatingChats, activeMessages, backgroundChats } = get();
    if (activeChatId && generatingChats[activeChatId])
      set({ backgroundChats: { ...backgroundChats, [activeChatId]: activeMessages } });
  },
  _dropBackground: (chatId) => {
    const { backgroundChats, generatingChats, conversations } = get();
    if (!backgroundChats[chatId] || generatingChats[chatId]) return;
    if (!conversations.some((c) => c.id === chatId)) return;
    const { [chatId]: _done, ...rest } = backgroundChats;
    set({ backgroundChats: rest });
  },
  _endRun: (chatId, controller) => {
    const run = get().generatingChats[chatId];
    if (run && run.controller !== controller) return;
    // A regenerate that was stopped or failed before any new text: bring the old answer back
    // (and drop the empty placeholder that followed it).
    get()._updateChat(chatId, (messages) => {
      const old = messages.findIndex((m) => m.regenerating);
      if (old < 0) return messages;
      const after = messages.slice(old + 1);
      if (after.some((m) => m.role === 'assistant' && String(m.content || '').trim()))
        return messages.filter((m) => !m.regenerating);
      const { regenerating: _flag, ...restored } = messages[old];
      return [...messages.slice(0, old), restored];
    });
    set((state) => {
      const { [chatId]: _ended, ...rest } = state.generatingChats;
      return {
        generatingChats: rest,
        ...(state.activeChatId === chatId
          ? { isGenerating: false, activeAbortController: null }
          : {}),
      };
    });
  },
  _abortChatRun: (chatId) => {
    const run = chatId ? get().generatingChats[chatId] : null;
    if (!run) return;
    run.controller.abort();
    get()._endRun(chatId, run.controller);
    get()._dropBackground(chatId);
  },
  stopAllGenerations: () => {
    for (const run of Object.values(get().generatingChats)) run.controller.abort();
    get().activeAbortController?.abort();
    set({
      generatingChats: {},
      backgroundChats: {},
      isGenerating: false,
      activeAbortController: null,
    });
  },

  activeAbortController: null,
  setAbortController: (ctrl) => set({ activeAbortController: ctrl }),
  stopGeneration: () => {
    const chatId = get().activeChatId;
    const run = chatId ? get().generatingChats[chatId] : null;
    const ctrl = run?.controller || get().activeAbortController;
    if (!ctrl) return;
    ctrl.abort();
    if (chatId) {
      get()._updateChat(chatId, (messages) => {
        if (!messages.length) return messages;
        const lastIdx = messages.length - 1;
        const last = messages[lastIdx];
        if (last?.role !== 'assistant' || last.regenerating) return messages;
        return [
          ...messages.slice(0, lastIdx),
          { ...last, stopped: true, stoppedAt: new Date().toISOString() },
        ];
      });
      const curUsage = get().tokenUsageByChat?.[chatId];
      if (curUsage?.isLive) {
        get()._recordTokenUsage(chatId, { ...curUsage, isLive: false });
      }
    }
    if (chatId && run) get()._endRun(chatId, ctrl);
    set({ isGenerating: false, activeAbortController: null });
  },

  // Workspaces
  activeWorkspaceId: null,
  setActiveWorkspaceId: (id) => set({ activeWorkspaceId: id }),
  fetchActiveWorkspace: async () => {
    if (!get().user) return;
    try {
      const result = await apiService.workspaces.get();
      set({
        activeWorkspaceId:
          result.data.workspaces?.find((workspace) => workspace.active)?.id || null,
      });
    } catch {
      /* ignore */
    }
  },

  // Chat Attachments (Document Intelligence + RAG per-turn uploads)
  pendingAttachments: [],
  isUploadingAttachments: false,
  generationStatus: 'Preparing a response',
  generationStage: null,
  generationStageAt: 0,
  // Optional safe phase label for multi-step (orchestrated) answers; null for ordinary answers.
  generationPhaseLabel: null,
  stageAttachments: async (files) => {
    if (get().isUploadingAttachments)
      throw new Error('Wait for the current files to finish uploading.');
    const available = MAX_ATTACHMENTS - get().pendingAttachments.length;
    if (files.length > available)
      throw new Error(`Attach at most ${MAX_ATTACHMENTS} files per message.`);
    const normalizedFiles = await Promise.all(
      Array.from(files).map((file) => (isImageFile(file) ? normalizeImageForUpload(file) : file)),
    );
    const entries = normalizedFiles.map((file) => {
      const relativePath = getFileRelativePath(file);
      const isImg = isImageFile(file);
      const previewUrl =
        isImg && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
          ? URL.createObjectURL(file)
          : undefined;
      return {
        clientId: crypto.randomUUID(),
        name: file.name,
        relativePath: relativePath || undefined,
        size: file.size,
        mimeType: file.type || undefined,
        mediaType: isImg ? 'image' : undefined,
        previewUrl,
        file,
        status: validateAttachment(file) ? 'error' : 'queued',
        error: validateAttachment(file),
        progress: 0,
      };
    });
    set((state) => ({
      pendingAttachments: [...state.pendingAttachments, ...entries],
      isUploadingAttachments: true,
    }));
    const patch = (clientId, fields) =>
      set((state) => ({
        pendingAttachments: state.pendingAttachments.map((entry) =>
          entry.clientId === clientId ? { ...entry, ...fields } : entry,
        ),
      }));
    try {
      for (const entry of entries) {
        if (
          entry.error ||
          !get().pendingAttachments.some((item) => item.clientId === entry.clientId)
        )
          continue;
        const controller = new AbortController();
        patch(entry.clientId, { status: 'uploading', controller });
        const onUploadProgress = (loaded, total) =>
          patch(entry.clientId, {
            progress: total ? Math.min(99, Math.round((loaded * 100) / total)) : 0,
          });
        try {
          let result;
          if (needsResumableUpload([entry.file])) {
            result = await uploadResumable(apiService.api, [entry.file], {
              purpose: 'attachment',
              ...(entry.relativePath ? { relativePaths: [entry.relativePath] } : {}),
              signal: controller.signal,
              onProgress: (p) => p.phase === 'uploading' && onUploadProgress(p.loaded, p.total),
            });
          } else {
            const data = new FormData();
            data.append('purpose', 'attachment');
            if (entry.relativePath) {
              data.append('relativePaths', JSON.stringify([entry.relativePath]));
            }
            data.append('documents', entry.file, entry.file.name);
            const response = await apiService.documents.upload(
              data,
              (event) => onUploadProgress(event.loaded, event.total),
              controller.signal,
            );
            result = response.data;
          }
          const [document, ...more] = result.documents || [];
          if (!document)
            throw new Error(result.skipped?.[0]?.reason || 'The file could not be read.');
          if (!get().pendingAttachments.some((item) => item.clientId === entry.clientId)) {
            for (const item of [document, ...more]) await apiService.documents.delete(item.id);
            continue;
          }
          const room = Math.max(0, MAX_ATTACHMENTS - get().pendingAttachments.length);
          const extra = more.slice(0, room);
          for (const item of more.slice(room))
            await apiService.documents.delete(item.id).catch(() => {});
          const skippedCount = (result.skipped?.length || 0) + more.length - extra.length;
          patch(entry.clientId, {
            ...document,
            file: undefined,
            controller: undefined,
            status: 'ready',
            progress: 100,
            warning:
              result.warnings?.[0]?.message ||
              (skippedCount
                ? `${skippedCount} file(s) in ${entry.name} were not attached.`
                : undefined),
          });
          if (extra.length)
            set((state) => ({
              pendingAttachments: [
                ...state.pendingAttachments,
                ...extra.map((item) => ({
                  ...item,
                  clientId: crypto.randomUUID(),
                  status: 'ready',
                  progress: 100,
                })),
              ],
            }));
        } catch (error) {
          if (!controller.signal.aborted)
            patch(entry.clientId, {
              status: 'error',
              controller: undefined,
              error:
                error.response?.data?.error ||
                error.message ||
                'Upload failed. Remove this file and try again.',
            });
        }
      }
    } finally {
      set({ isUploadingAttachments: false });
      get().fetchProfileStats();
    }
  },
  removeAttachment: async (clientId) => {
    const entry = get().pendingAttachments.find((item) => item.clientId === clientId);
    if (!entry) return;
    entry.controller?.abort();
    if (entry.previewUrl) {
      try {
        URL.revokeObjectURL(entry.previewUrl);
      } catch {}
    }
    set((state) => ({
      pendingAttachments: state.pendingAttachments.filter((item) => item.clientId !== clientId),
    }));
    if (entry.id) {
      await apiService.documents.delete(entry.id).catch(() => {});
      get().fetchProfileStats();
    }
  },
  clearAttachments: () => {
    for (const entry of get().pendingAttachments) get().removeAttachment(entry.clientId);
  },
  consumeAttachments: () => {
    const current = get().pendingAttachments;
    for (const entry of current) {
      if (entry.previewUrl) {
        try {
          URL.revokeObjectURL(entry.previewUrl);
        } catch {}
      }
    }
    const files = current.filter((entry) => entry.status === 'ready');
    set({ pendingAttachments: [] });
    return files;
  },

  // Knowledge Base Documents
  documents: [],
  isUploadingDocs: false,
  uploadProgress: 0,
  uploadIndexing: null,
  fetchDocuments: async () => {
    if (!get().user) return;
    try {
      const response = await apiService.documents.get();
      set({ documents: response.data.documents || [] });
    } catch (err) {
      console.error('Failed to get documents:', err);
    }
  },
  uploadDocuments: async (files) => {
    const list = Array.from(files || []);
    if (!list.length) return;
    set({ isUploadingDocs: true, uploadProgress: 0, uploadIndexing: null });
    try {
      const relativePaths = list.map((file) => getFileRelativePath(file) || file.name);
      const hasPaths = relativePaths.some((p) => p.includes('/'));
      const result = await uploadResumable(apiService.api, list, {
        purpose: 'knowledge',
        ...(hasPaths ? { relativePaths } : {}),
        onProgress: (progress) =>
          progress.phase === 'uploading'
            ? set({
                uploadProgress: Math.min(99, Math.round((progress.loaded * 100) / progress.total)),
              })
            : set({
                uploadProgress: 100,
                uploadIndexing: { completed: progress.completed, total: progress.total },
              }),
      });
      set({ isUploadingDocs: false, uploadProgress: 100, uploadIndexing: null });
      get().fetchDocuments();
      get().fetchProfileStats();
      return result;
    } catch (err) {
      set({ isUploadingDocs: false, uploadIndexing: null });
      console.error('Failed to upload docs:', err);
      throw err;
    }
  },
  deleteDocument: async (id) => {
    try {
      await apiService.documents.delete(id);
      get().fetchDocuments();
      get().fetchProfileStats();
    } catch (err) {
      console.error('Failed to delete document:', err);
    }
  },

  // Memories
  memories: [],
  isMemoriesLoading: false,
  fetchMemories: async (type) => {
    if (!get().user) return;
    set({ isMemoriesLoading: true });
    try {
      const response = await apiService.memories.get(type);
      set({ memories: response.data.memories || [], isMemoriesLoading: false });
    } catch (err) {
      set({ isMemoriesLoading: false });
      console.error('Failed to fetch memories:', err);
    }
  },
  addMemory: async (content, type) => {
    try {
      await apiService.memories.create(content, type);
      get().fetchMemories();
      get().fetchProfileStats();
    } catch (err) {
      console.error('Failed to create memory:', err);
    }
  },
  deleteMemory: async (id) => {
    try {
      await apiService.memories.delete(id);
      get().fetchMemories();
      get().fetchProfileStats();
    } catch (err) {
      console.error('Failed to delete memory:', err);
    }
  },
  clearMemories: async (type) => {
    try {
      await apiService.memories.clear(type);
      get().fetchMemories();
      get().fetchProfileStats();
    } catch (err) {
      console.error('Failed to clear memories:', err);
    }
  },

  // System Metrics
  metrics: {
    cpu: null,
    ram: null,
    gpu: null,
    temperature: null,
    gpuMemoryUsedMiB: null,
    gpuMemoryTotalMiB: null,
    gpuName: null,
    disk: null,
    electronMemory: null,
    backendMemoryBytes: null,
    diskRoot: '',
    hardware: null,
    acceleration: null,
    gpuUnavailableReason: 'GPU utilization is not measured.',
    tokensPerSec: 0,
    latency: 0,
  },
  fetchMetrics: async () => {
    try {
      const response = await apiService.stats.get();
      set((state) => ({
        metrics: {
          ...state.metrics,
          cpu: response.data.cpu,
          ram: response.data.ram,
          gpu: response.data.gpu,
          temperature: response.data.temperature,
          gpuMemoryUsedMiB: response.data.gpuMemoryUsedMiB ?? null,
          gpuMemoryTotalMiB: response.data.gpuMemoryTotalMiB ?? null,
          gpuName: response.data.gpuName || null,
          disk: response.data.disk,
          electronMemory: response.data.electronMemory,
          backendMemoryBytes: response.data.backendMemoryBytes,
          diskRoot: response.data.diskRoot || '',
          hardware: response.data.hardware || null,
          acceleration: response.data.acceleration || null,
          gpuUnavailableReason:
            response.data.gpuUnavailableReason ?? null,
        },
      }));
    } catch (err) {
      set((state) => ({
        metrics: {
          ...state.metrics,
          cpu: null,
          ram: null,
          gpu: null,
          temperature: null,
          gpuMemoryUsedMiB: null,
          gpuMemoryTotalMiB: null,
          gpuName: null,
          disk: null,
          electronMemory: null,
          backendMemoryBytes: null,
        },
      }));
      console.warn('Failed to poll stats:', err);
    }
  },

  // Settings State (dark cosmic indigo by default, toggleable to light anytime)
  settings: {
    theme: localStorage.getItem('chanakya-theme') || 'dark',
    transparency: localStorage.getItem('chanakya-transparency') !== 'false',
    accentColor:
      localStorage.getItem('chanakya-accent') ||
      localStorage.getItem('chanakya-accentcolor') ||
      '#6366f1',
    windowOpacity: Number(
      localStorage.getItem('chanakya-opacity') ||
        localStorage.getItem('chanakya-windowopacity') ||
        '0.94',
    ),
    animationsEnabled:
      (localStorage.getItem('chanakya-animations') ??
        localStorage.getItem('chanakya-animationsenabled')) !== 'false',
    fontSize: Number(localStorage.getItem('chanakya-fontsize') || '12'),
    animationSpeed: Number(localStorage.getItem('chanakya-animationspeed') || '1'),
    voiceLanguage: localStorage.getItem('chanakya-voicelanguage') || 'en',
  },
  updateSetting: (key, value) => {
    const storageKey =
      {
        accentColor: 'accent',
        windowOpacity: 'opacity',
        animationsEnabled: 'animations',
      }[key] || key.toLowerCase();
    localStorage.setItem(`chanakya-${storageKey}`, String(value));
    if (key === 'theme' && typeof document !== 'undefined') {
      document.documentElement.dataset.theme = value;
    }
    set((state) => ({
      settings: {
        ...state.settings,
        [key]: value,
      },
    }));
  },
  toggleTheme: () => {
    const next = get().settings.theme === 'dark' ? 'light' : 'dark';
    get().updateSetting('theme', next);
  },
}));

if (typeof window !== 'undefined') {
  let pendingExpiredUnsub = null;
  window.addEventListener('chanakya:session-expired', () => {
    const state = useAppStore.getState();
    if (isAppBusy(state)) {
      if (!pendingExpiredUnsub) {
        pendingExpiredUnsub = useAppStore.subscribe((nextState) => {
          if (!isAppBusy(nextState)) {
            const unsub = pendingExpiredUnsub;
            pendingExpiredUnsub = null;
            unsub?.();
            useAppStore.getState().logout();
          }
        });
      }
      return;
    }
    state.logout();
  });
}
