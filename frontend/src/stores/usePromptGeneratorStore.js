import { create } from 'zustand';
import * as apiService from '../services/api.js';
import {
  EXAMPLE_PRESETS,
  MAX_ATTACHMENT_BYTES,
  OUTPUT_FORMAT_PRESETS,
  PLATFORMS,
  ROLE_PRESETS,
  TONE_PRESETS,
  buildPrompt,
} from '../prompts/promptEngine.js';

export const PROMPT_SECTIONS = Object.freeze([
  'dashboard',
  'generator',
  'templates',
  'history',
  'categories',
  'data',
]);

function emptyUsage() {
  return Object.fromEntries(PLATFORMS.map((p) => [p.id, 0]));
}

function createInitialForm() {
  return {
    category: 'Writing',
    customCategory: '',
    role: '',
    customRole: '',
    task: '',
    context: '',
    constraints: '',
    examplePreset: '',
    example: '',
    attachments: [],
    outputFormat: '',
    customOutputFormat: '',
    tone: 'Professional',
    customTone: '',
    exportFormat: 'txt',
  };
}

function extractApiError(error, fallback) {
  return error?.response?.data?.error || error?.message || fallback;
}

export function resolveFormFields(form, platform) {
  const category =
    form.category === '__custom__' ? String(form.customCategory || '').trim() : String(form.category || '').trim();
  const role =
    form.role === '__custom__' ? String(form.customRole || '').trim() : String(form.role || '').trim();
  const outputFormat =
    form.outputFormat === '__custom__'
      ? String(form.customOutputFormat || '').trim()
      : String(form.outputFormat || '').trim();
  const tone =
    form.tone === '__custom__' ? String(form.customTone || '').trim() : String(form.tone || '').trim();

  return {
    platform,
    category,
    role,
    task: form.task || '',
    context: form.context || '',
    constraints: form.constraints || '',
    example: form.example || '',
    attachments: form.attachments || [],
    outputFormat,
    tone,
  };
}

function formFromItem(item, categories = []) {
  const catNames = new Set(categories.map((c) => c.name));
  const rawCategory = String(item?.category || '').trim();
  const hasCategory = rawCategory && catNames.has(rawCategory);

  const rawRole = String(item?.role || '').trim();
  const hasRolePreset = rawRole && ROLE_PRESETS.includes(rawRole);

  const rawOutput = String(item?.outputFormat || '').trim();
  const hasOutputPreset = rawOutput && OUTPUT_FORMAT_PRESETS.includes(rawOutput);

  const rawTone = String(item?.tone || '').trim();
  const hasTonePreset = !rawTone || rawTone === 'None' || TONE_PRESETS.includes(rawTone);

  const rawExample = String(item?.example || '');
  const matchedExample = EXAMPLE_PRESETS.find((preset) => preset.value === rawExample);

  return {
    category: !rawCategory ? (categories[0]?.name || '__custom__') : hasCategory ? rawCategory : '__custom__',
    customCategory: !rawCategory || hasCategory ? '' : rawCategory,
    role: !rawRole ? '' : hasRolePreset ? rawRole : '__custom__',
    customRole: !rawRole || hasRolePreset ? '' : rawRole,
    task: String(item?.task || ''),
    context: String(item?.context || ''),
    constraints: String(item?.constraints || ''),
    examplePreset: !rawExample ? '' : matchedExample ? matchedExample.id : '__custom__',
    example: rawExample,
    attachments: [],
    outputFormat: !rawOutput ? '' : hasOutputPreset ? rawOutput : '__custom__',
    customOutputFormat: !rawOutput || hasOutputPreset ? '' : rawOutput,
    tone: !rawTone ? 'None' : hasTonePreset ? rawTone : '__custom__',
    customTone: hasTonePreset ? '' : rawTone,
    exportFormat: 'txt',
  };
}

export const usePromptGeneratorStore = create((set, get) => ({
  section: 'dashboard',
  platform: 'chatgpt',
  form: createInitialForm(),

  categories: [],
  templates: [],
  history: [],
  stats: {
    promptsGenerated: 0,
    templatesCount: 0,
    categoriesCount: 0,
    usageByPlatform: emptyUsage(),
  },

  loaded: false,
  loadedForUserId: null,
  loading: false,
  saving: false,
  extractingFiles: false,
  error: '',
  notice: '',

  setSection: (section) => {
    if (PROMPT_SECTIONS.includes(section)) {
      set({ section, error: '', notice: '' });
    }
  },

  setPlatform: (platform) => {
    if (PLATFORMS.some((p) => p.id === platform)) {
      set({ platform });
    }
  },

  openGeneratorWithPlatform: (platform) => {
    const nextPlatform = PLATFORMS.some((p) => p.id === platform) ? platform : get().platform;
    set({ platform: nextPlatform, section: 'generator', error: '', notice: '' });
  },

  updateFormField: (key, value) => {
    set((state) => ({
      form: { ...state.form, [key]: value },
    }));
  },

  selectExamplePreset: (presetId) => {
    if (!presetId) {
      set((state) => ({
        form: { ...state.form, examplePreset: '', example: '' },
      }));
      return;
    }
    if (presetId === '__custom__') {
      set((state) => ({
        form: { ...state.form, examplePreset: '__custom__' },
      }));
      return;
    }
    const found = EXAMPLE_PRESETS.find((item) => item.id === presetId);
    set((state) => ({
      form: {
        ...state.form,
        examplePreset: presetId,
        example: found ? found.value : state.form.example,
      },
    }));
  },

  clearForm: () => {
    const categories = get().categories;
    const defaultCat = categories.some((c) => c.name === 'Writing')
      ? 'Writing'
      : categories[0]?.name || '__custom__';
    set({
      form: {
        ...createInitialForm(),
        category: defaultCat,
      },
      error: '',
      notice: '',
    });
  },

  clearMessages: () => set({ error: '', notice: '' }),

  applyServerState: (data, userId = null) => {
    if (!data || typeof data !== 'object') return;
    const categories = Array.isArray(data.categories) ? data.categories : [];
    const templates = Array.isArray(data.templates) ? data.templates : [];
    const history = Array.isArray(data.history) ? data.history : [];
    const stats = data.stats || {
      promptsGenerated: history.length,
      templatesCount: templates.length,
      categoriesCount: categories.length,
      usageByPlatform: emptyUsage(),
    };

    set((state) => {
      // Keep the form's category valid if it hasn't been switched to Custom yet
      let nextForm = state.form;
      if (
        !state.loaded &&
        categories.length > 0 &&
        nextForm.category !== '__custom__' &&
        !categories.some((c) => c.name === nextForm.category)
      ) {
        nextForm = { ...nextForm, category: categories[0].name };
      }
      return {
        categories,
        templates,
        history,
        stats,
        form: nextForm,
        loaded: true,
        loadedForUserId: userId ?? state.loadedForUserId,
      };
    });
  },

  fetchState: async (force = false, userId = null) => {
    if (get().loading) return;
    const userChanged = Boolean(userId && get().loadedForUserId && get().loadedForUserId !== userId);
    if (userChanged) {
      get().resetStoreOnLogout();
    }
    if (get().loaded && !force && !userChanged) return;
    set({ loading: true, error: '' });
    try {
      const response = await apiService.prompts.state();
      get().applyServerState(response.data, userId);
    } catch (error) {
      set({ error: extractApiError(error, 'Failed to load Prompt Generator data.') });
    } finally {
      set({ loading: false });
    }
  },

  attachFiles: async (fileList) => {
    const incoming = Array.from(fileList || []).filter(Boolean);
    if (!incoming.length) return;

    const oversized = incoming.filter((file) => file.size > MAX_ATTACHMENT_BYTES);
    const valid = incoming.filter((file) => file.size <= MAX_ATTACHMENT_BYTES);
    if (oversized.length && !valid.length) {
      set({
        error: `${oversized.map((f) => f.name).join(', ')} exceeded the 10 MB per-file limit.`,
      });
      return;
    }

    set({ extractingFiles: true, error: '', notice: '' });
    try {
      const response = await apiService.prompts.extractFiles(valid);
      const extracted = Array.isArray(response.data?.files) ? response.data.files : [];
      const errors = Array.isArray(response.data?.errors) ? response.data.errors : [];

      set((state) => ({
        form: {
          ...state.form,
          attachments: [...state.form.attachments, ...extracted],
        },
        error: [
          oversized.length
            ? `Skipped (>10 MB): ${oversized.map((f) => f.name).join(', ')}`
            : '',
          ...errors.map((e) => `${e.name}: ${e.error}`),
        ]
          .filter(Boolean)
          .join(' · '),
        notice: extracted.length
          ? `Attached ${extracted.length} file${extracted.length === 1 ? '' : 's'} to prompt.`
          : '',
      }));
    } catch (error) {
      set({ error: extractApiError(error, 'Could not read uploaded files.') });
    } finally {
      set({ extractingFiles: false });
    }
  },

  toggleAttachmentIncluded: (attachmentId) => {
    set((state) => ({
      form: {
        ...state.form,
        attachments: state.form.attachments.map((item) =>
          item.id === attachmentId ? { ...item, included: item.included === false } : item,
        ),
      },
    }));
  },

  removeAttachment: (attachmentId) => {
    set((state) => ({
      form: {
        ...state.form,
        attachments: state.form.attachments.filter((item) => item.id !== attachmentId),
      },
    }));
  },

  saveCurrentToHistory: async () => {
    const { form, platform } = get();
    const resolved = resolveFormFields(form, platform);
    const generatedPrompt = buildPrompt(platform, resolved);
    if (!generatedPrompt.trim()) {
      set({ error: 'Fill in at least one field before saving to history.' });
      return null;
    }
    set({ saving: true, error: '', notice: '' });
    try {
      const response = await apiService.prompts.saveHistory({
        ...resolved,
        generatedPrompt,
      });
      get().applyServerState(response.data?.state);
      set({ notice: 'Saved prompt to history.' });
      return response.data?.item || null;
    } catch (error) {
      set({ error: extractApiError(error, 'Failed to save prompt to history.') });
      return null;
    } finally {
      set({ saving: false });
    }
  },

  deleteHistoryItem: async (id) => {
    set({ error: '', notice: '' });
    try {
      const response = await apiService.prompts.deleteHistory(id);
      get().applyServerState(response.data?.state);
    } catch (error) {
      set({ error: extractApiError(error, 'Failed to delete history entry.') });
    }
  },

  clearHistory: async () => {
    set({ saving: true, error: '', notice: '' });
    try {
      const response = await apiService.prompts.clearHistory();
      get().applyServerState(response.data?.state);
      set({ notice: 'Prompt history cleared.' });
    } catch (error) {
      set({ error: extractApiError(error, 'Failed to clear history.') });
    } finally {
      set({ saving: false });
    }
  },

  saveTemplate: async (payload) => {
    set({ saving: true, error: '', notice: '' });
    try {
      const response = await apiService.prompts.createTemplate(payload);
      get().applyServerState(response.data?.state);
      set({ notice: `Saved template "${payload.name}".` });
      return response.data?.template || null;
    } catch (error) {
      set({ error: extractApiError(error, 'Failed to save template.') });
      return null;
    } finally {
      set({ saving: false });
    }
  },

  updateTemplate: async (id, payload) => {
    set({ saving: true, error: '', notice: '' });
    try {
      const response = await apiService.prompts.updateTemplate(id, payload);
      get().applyServerState(response.data?.state);
      set({ notice: 'Template updated.' });
      return response.data?.template || null;
    } catch (error) {
      set({ error: extractApiError(error, 'Failed to update template.') });
      return null;
    } finally {
      set({ saving: false });
    }
  },

  deleteTemplate: async (id) => {
    set({ error: '', notice: '' });
    try {
      const response = await apiService.prompts.deleteTemplate(id);
      get().applyServerState(response.data?.state);
    } catch (error) {
      set({ error: extractApiError(error, 'Failed to delete template.') });
    }
  },

  createCategory: async (payload) => {
    set({ saving: true, error: '', notice: '' });
    try {
      const response = await apiService.prompts.createCategory(payload);
      get().applyServerState(response.data?.state);
      set({ notice: `Added category "${payload.name}".` });
      return response.data?.category || null;
    } catch (error) {
      set({ error: extractApiError(error, 'Failed to create category.') });
      return null;
    } finally {
      set({ saving: false });
    }
  },

  updateCategory: async (id, payload) => {
    set({ saving: true, error: '', notice: '' });
    try {
      const response = await apiService.prompts.updateCategory(id, payload);
      get().applyServerState(response.data?.state);
      set({ notice: 'Category updated.' });
      return response.data?.category || null;
    } catch (error) {
      set({ error: extractApiError(error, 'Failed to update category.') });
      return null;
    } finally {
      set({ saving: false });
    }
  },

  deleteCategory: async (id) => {
    set({ error: '', notice: '' });
    try {
      const response = await apiService.prompts.deleteCategory(id);
      get().applyServerState(response.data?.state);
    } catch (error) {
      set({ error: extractApiError(error, 'Failed to delete category.') });
    }
  },

  loadItemIntoGenerator: (item) => {
    const categories = get().categories;
    const platform = PLATFORMS.some((p) => p.id === item?.platform) ? item.platform : get().platform;
    set({
      platform,
      form: formFromItem(item, categories),
      section: 'generator',
      error: '',
      notice: item?.name ? `Loaded template "${item.name}".` : 'Loaded prompt into generator.',
    });
  },

  importBackup: async (data, mode = 'merge') => {
    set({ saving: true, error: '', notice: '' });
    try {
      const response = await apiService.prompts.importData(data, mode);
      get().applyServerState(response.data?.state);
      const imported = response.data?.imported || {};
      set({
        notice: `Imported ${imported.categories || 0} categories, ${imported.templates || 0} templates, and ${imported.history || 0} history items.`,
      });
      return true;
    } catch (error) {
      set({ error: extractApiError(error, 'Failed to import backup file.') });
      return false;
    } finally {
      set({ saving: false });
    }
  },

  resetDefaults: async (clearHistory = false) => {
    set({ saving: true, error: '', notice: '' });
    try {
      const response = await apiService.prompts.resetDefaults(clearHistory);
      get().applyServerState(response.data);
      set({
        notice: clearHistory
          ? 'Restored default templates & categories and cleared history.'
          : 'Restored default templates and categories.',
      });
    } catch (error) {
      set({ error: extractApiError(error, 'Failed to reset defaults.') });
    } finally {
      set({ saving: false });
    }
  },

  resetStoreOnLogout: () =>
    set({
      section: 'dashboard',
      platform: 'chatgpt',
      form: createInitialForm(),
      categories: [],
      templates: [],
      history: [],
      stats: {
        promptsGenerated: 0,
        templatesCount: 0,
        categoriesCount: 0,
        usageByPlatform: emptyUsage(),
      },
      loaded: false,
      loadedForUserId: null,
      loading: false,
      saving: false,
      extractingFiles: false,
      error: '',
      notice: '',
    }),
}));
