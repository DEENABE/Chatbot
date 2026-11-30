import { create } from 'zustand';
import { translate as translateApi } from '../services/api.js';

const initialState = () => ({
  // Engine status
  engineStatus: null,
  checkingStatus: false,

  // Mode & shared language settings
  mode: 'document', // 'document' | 'text'
  sourceLanguage: 'auto',
  targetLanguage: 'tam_Taml',

  // Text translator state
  text: '',
  translation: '',
  textMeta: null,
  textError: '',
  isTranslatingText: false,

  // Document translator state (persists across tab navigation & runs in background)
  selectedFile: null,
  outputFormat: 'auto',
  isTranslatingDoc: false,
  docProgress: null,
  docResult: null,
  docOutputs: [],
  docError: '',
  previewMode: 'formatted', // 'formatted' | 'plain'
  docAbortController: null,
  hasUnreadDocResult: false,
});

export const useTranslatorStore = create((set, get) => ({
  ...initialState(),

  setMode: (mode) => set({ mode }),
  setSourceLanguage: (sourceLanguage) => set({ sourceLanguage, textError: '', docError: '' }),
  setTargetLanguage: (targetLanguage) => set({ targetLanguage, textError: '', docError: '' }),
  setOutputFormat: (outputFormat) => set({ outputFormat }),
  setPreviewMode: (previewMode) => set({ previewMode }),
  setText: (text) => set({ text, textError: '' }),
  setTextError: (textError) => set({ textError }),
  setDocError: (docError) => set({ docError }),
  markDocResultSeen: () => {
    if (get().hasUnreadDocResult) set({ hasUnreadDocResult: false });
  },

  fetchStatus: async () => {
    if (get().checkingStatus) return;
    set({ checkingStatus: true });
    try {
      const { data } = await translateApi.status();
      set({ engineStatus: data, checkingStatus: false });
    } catch {
      set({ engineStatus: null, checkingStatus: false });
    }
  },

  swapLanguages: () => {
    const { isTranslatingText, isTranslatingDoc, sourceLanguage, targetLanguage, mode, translation } =
      get();
    if (isTranslatingText || isTranslatingDoc || sourceLanguage === 'auto') return;
    const patch = {
      sourceLanguage: targetLanguage,
      targetLanguage: sourceLanguage,
      textError: '',
      docError: '',
    };
    if (mode === 'text' && translation) {
      patch.text = translation;
      patch.translation = '';
      patch.textMeta = null;
    }
    set(patch);
  },

  clearText: () => {
    if (get().isTranslatingText) return;
    set({ text: '', translation: '', textMeta: null, textError: '' });
  },

  selectFile: (file) => {
    if (!file || get().isTranslatingDoc) return;
    set({
      selectedFile: file,
      docError: '',
      docResult: null,
      docOutputs: [],
      docProgress: null,
      hasUnreadDocResult: false,
    });
  },

  clearFile: () => {
    if (get().isTranslatingDoc) return;
    set({
      selectedFile: null,
      docResult: null,
      docOutputs: [],
      docError: '',
      docProgress: null,
      hasUnreadDocResult: false,
    });
  },

  appendDocOutputs: (newFiles) => {
    if (!Array.isArray(newFiles) || !newFiles.length) return;
    set((state) => ({
      docOutputs: [...state.docOutputs, ...newFiles],
    }));
  },

  translateText: async (maxChars = 20_000) => {
    const { text, sourceLanguage, targetLanguage, isTranslatingText } = get();
    const trimmed = text.trim();
    if (!trimmed || text.length > maxChars || isTranslatingText) return;

    set({ isTranslatingText: true, textError: '' });
    try {
      const { data } = await translateApi.text({
        text,
        sourceLanguage,
        targetLanguage,
      });
      set({
        translation: data?.translation ?? '',
        textMeta: {
          sourceLanguage: data?.sourceLanguage,
          targetLanguage: data?.targetLanguage,
          engine: data?.engine,
        },
        isTranslatingText: false,
      });
    } catch (err) {
      const serverMessage = err?.response?.data?.error;
      set({
        textError:
          typeof serverMessage === 'string'
            ? serverMessage
            : 'Translation failed. Check that the local server is running and try again.',
        translation: '',
        textMeta: null,
        isTranslatingText: false,
      });
    }
  },

  translateDocument: async ({ isOnTranslatorTab } = {}) => {
    const { selectedFile, sourceLanguage, targetLanguage, outputFormat, isTranslatingDoc } = get();
    if (!selectedFile || isTranslatingDoc) return;

    const controller = new AbortController();
    set({
      isTranslatingDoc: true,
      docAbortController: controller,
      docError: '',
      docResult: null,
      docOutputs: [],
      hasUnreadDocResult: false,
      docProgress: { stage: 'parsing', percent: 5, text: `Uploading ${selectedFile.name}…` },
    });

    try {
      const formData = new FormData();
      formData.append('document', selectedFile, selectedFile.name);
      formData.append('sourceLanguage', sourceLanguage);
      formData.append('targetLanguage', targetLanguage);
      formData.append('outputFormat', outputFormat);

      const result = await translateApi.document(formData, {
        signal: controller.signal,
        onProgress: (event) => {
          if (get().docAbortController !== controller) return;
          set({
            docProgress: {
              stage: event.stage || 'translating',
              percent: Number.isFinite(event.percent) ? event.percent : 50,
              text: event.text || 'Translating document…',
            },
          });
        },
      });

      if (get().docAbortController !== controller) return;
      if (result) {
        const viewing = typeof isOnTranslatorTab === 'function' ? isOnTranslatorTab() : true;
        set({
          docResult: result,
          docOutputs: result.outputs || [],
          hasUnreadDocResult: !viewing,
        });
      }
    } catch (err) {
      if (get().docAbortController !== controller) return;
      if (err?.name !== 'AbortError') {
        set({
          docError:
            err?.response?.data?.error ||
            err?.message ||
            'Document translation failed. Check that the local server is running and try again.',
        });
      }
    } finally {
      if (get().docAbortController === controller) {
        set({
          docAbortController: null,
          isTranslatingDoc: false,
          docProgress: null,
        });
      }
    }
  },

  cancelDocumentTranslation: () => {
    const controller = get().docAbortController;
    if (controller) {
      controller.abort();
      set({
        docAbortController: null,
        isTranslatingDoc: false,
        docProgress: null,
      });
    }
  },

  reset: () => {
    get().docAbortController?.abort();
    set(initialState());
  },
}));
