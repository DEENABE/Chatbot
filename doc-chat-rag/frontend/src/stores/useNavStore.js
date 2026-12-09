import { create } from 'zustand';

export const NAV_TABS = [
  'chat',
  'agents',
  'prompts',
  'translator',
  'workspace',
  'reports',
  'history',
  'settings',
];
export const WORKSPACE_TABS = ['knowledge', 'memories', 'diagnostics'];
export const SETTINGS_TABS = [
  'profile',
  'appearance',
  'backups',
  'license',
  'audit',
  'diagnostics',
  'about',
];

const STORAGE_KEYS = {
  workspace: 'chanakya-nav-workspace',
  settings: 'chanakya-nav-settings',
};

function readStored(key, allowed, fallback) {
  try {
    const value = window.localStorage.getItem(key);
    return allowed.includes(value) ? value : fallback;
  } catch {
    return fallback;
  }
}

function writeStored(key, value) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    /* ignore storage restrictions */
  }
}

export const useNavStore = create((set) => ({
  tab: 'chat',
  workspaceTab: readStored(STORAGE_KEYS.workspace, WORKSPACE_TABS, 'knowledge'),
  settingsTab: readStored(STORAGE_KEYS.settings, SETTINGS_TABS, 'profile'),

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

  openWorkspace: (workspaceTab) => {
    if (WORKSPACE_TABS.includes(workspaceTab)) {
      writeStored(STORAGE_KEYS.workspace, workspaceTab);
      set({ tab: 'workspace', workspaceTab });
    } else {
      set({ tab: 'workspace' });
    }
  },

  openSettings: (settingsTab) => {
    if (SETTINGS_TABS.includes(settingsTab)) {
      writeStored(STORAGE_KEYS.settings, settingsTab);
      set({ tab: 'settings', settingsTab });
    } else {
      set({ tab: 'settings' });
    }
  },
}));
