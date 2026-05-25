import { syncSettingsToCloud, fetchSettingsFromCloud } from './api-client';

export interface TabFlowSettings {
  searchThreshold: number; // 0.0 (exact) to 1.0 (loose), default 0.4
  maxResults: number; // max tabs shown in HUD
  showPinnedTabs: boolean;
  showUrls: boolean;
  theme: 'dark' | 'light';
  autoSuspend: boolean; // auto-discard inactive tabs
  autoSuspendMinutes: number; // minutes of inactivity before discarding
  gridColumns: number; // 0 = auto (responsive), otherwise fixed column count
  hideTodayTabs: boolean; // hide tabs last accessed today
  groqApiKey?: string; // Groq API key for AI tab agent
}

const SETTINGS_KEY = 'tabflow_settings';

const DEFAULT_SETTINGS: TabFlowSettings = {
  searchThreshold: 0.4,
  maxResults: 50,
  showPinnedTabs: true,
  showUrls: true,
  theme: 'dark',
  autoSuspend: false,
  autoSuspendMinutes: 30,
  gridColumns: 0,
  hideTodayTabs: false,
  groqApiKey: '',
};

export async function getSettings(): Promise<TabFlowSettings> {
  const result = await chrome.storage.local.get(SETTINGS_KEY);
  return { ...DEFAULT_SETTINGS, ...result[SETTINGS_KEY] };
}

export async function saveSettings(settings: Partial<TabFlowSettings>): Promise<TabFlowSettings> {
  const current = await getSettings();
  const updated = { ...current, ...settings };
  await chrome.storage.local.set({ [SETTINGS_KEY]: updated });
  syncSettingsToCloud(updated as unknown as Record<string, unknown>).catch(() => {});
  return updated;
}

/**
 * On sign-in, restore this account's saved AI key from the cloud. Only the key
 * is restored (other settings stay local). If the account has a saved key, it's
 * applied; if it has none, the local key is cleared to empty so a previous
 * account's key never leaks into a different account. No-ops on fetch failure,
 * so a transient network/auth error never wipes a valid local key. Does NOT
 * re-push to the cloud (we just read it back).
 */
export async function restoreKeyFromCloud(): Promise<void> {
  let cloud: Record<string, unknown> | null;
  try {
    cloud = await fetchSettingsFromCloud();
  } catch {
    return; // best-effort: leave local settings untouched on failure
  }
  const cloudKey = cloud && typeof cloud.groqApiKey === 'string' ? cloud.groqApiKey : '';
  const current = await getSettings();
  await chrome.storage.local.set({ [SETTINGS_KEY]: { ...current, groqApiKey: cloudKey } });
}
