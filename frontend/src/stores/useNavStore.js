// Navigation state for the main window: which top-level section
// (Chat / Prompts / Coding / Translator / Workspace / History / Settings) is open,
// which sub-section Workspace and Settings show, and whether the optional
// contextual right panel is open.
import { create } from 'zustand';

export const NAV_TABS = [
  'chat',
  'agents',
  'prompts',
  'coding',
  'translator',
  'workspace',
  'reports',
  'history',
  'settings',
];
export const WORKSPACE_TABS = [
  'files',
  'coding',
  'knowledge',
  'memories',
  'translator',
  'tasks',
  'apps',
  'diagnostics',
];
export const SETTINGS_TABS = [
  'profile',
  'appearance',
  'models',
  'software',
  'backups',
  'diagnostics',
  'about',
];
export const CONTEXT_PANEL_TABS = ['context', 'models', 'activity'];

const STORAGE_KEYS = {
  workspace: 'chanakya-nav-workspace',
  settings: 'chanakya-nav-settings',
  contextOpen: 'chanakya-context-panel-open',
  contextTab: 'chanakya-context-panel-tab',
};

function readStored(key, allowed, fallback) {
  try {
    const value = window.localStorage.getItem(key);
    return allowed.includes(value) ? value : fallback;
  } catch {
    return fallback;
  }
}

function readStoredBool(key, fallback = false) {
  try {
    const value = window.localStorage.getItem(key);
    if (value === 'true') return true;
    if (value === 'false') return false;
    return fallback;
  } catch {
    return fallback;
  }
}

function writeStored(key, value) {
  try {
    window.localStorage.setItem(key, String(value));
  } catch {
    /* storage unavailable */
  }
}

export const useNavStore = create((set) => ({
  tab: 'chat',
  workspaceTab: readStored(STORAGE_KEYS.workspace, WORKSPACE_TABS, 'files'),
  settingsTab: readStored(STORAGE_KEYS.settings, SETTINGS_TABS, 'profile'),
  contextPanelOpen: readStoredBool(STORAGE_KEYS.contextOpen, false),
  contextPanelTab: readStored(STORAGE_KEYS.contextTab, CONTEXT_PANEL_TABS, 'context'),

  setTab: (tab) => {
    if (NAV_TABS.includes(tab)) set({ tab });
  },

  setWorkspaceTab: (workspaceTab) => {
    if (!WORKSPACE_TABS.includes(workspaceTab)) return;
    writeStored(STORAGE_KEYS.workspace, workspaceTab);
    set({ workspaceTab });
  },

  setSettingsTab: (settingsTab) => {
    if (!SETTINGS_TABS.includes(settingsTab)) return;
    writeStored(STORAGE_KEYS.settings, settingsTab);
    set({ settingsTab });
  },

  toggleContextPanel: () =>
    set((state) => {
      const next = !state.contextPanelOpen;
      writeStored(STORAGE_KEYS.contextOpen, next);
      return { contextPanelOpen: next };
    }),

  setContextPanelOpen: (open) => {
    const next = Boolean(open);
    writeStored(STORAGE_KEYS.contextOpen, next);
    set({ contextPanelOpen: next });
  },

  setContextPanelTab: (contextPanelTab) => {
    if (!CONTEXT_PANEL_TABS.includes(contextPanelTab)) return;
    writeStored(STORAGE_KEYS.contextTab, contextPanelTab);
    set({ contextPanelTab });
  },

  openContextPanel: (contextPanelTab) => {
    writeStored(STORAGE_KEYS.contextOpen, true);
    if (CONTEXT_PANEL_TABS.includes(contextPanelTab)) {
      writeStored(STORAGE_KEYS.contextTab, contextPanelTab);
      set({ contextPanelOpen: true, contextPanelTab });
    } else {
      set({ contextPanelOpen: true });
    }
  },

  /** Open the Workspace page, optionally on a specific sub-section. */
  openWorkspace: (workspaceTab) => {
    if (WORKSPACE_TABS.includes(workspaceTab)) {
      writeStored(STORAGE_KEYS.workspace, workspaceTab);
      set({ tab: 'workspace', workspaceTab });
    } else {
      set({ tab: 'workspace' });
    }
  },

  /** Open the Settings page, optionally on a specific sub-section. */
  openSettings: (settingsTab) => {
    if (SETTINGS_TABS.includes(settingsTab)) {
      writeStored(STORAGE_KEYS.settings, settingsTab);
      set({ tab: 'settings', settingsTab });
    } else {
      set({ tab: 'settings' });
    }
  },
}));
