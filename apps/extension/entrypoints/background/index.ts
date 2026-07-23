import { initializeMRU, pushToFront, updateTab, removeTab } from '@/lib/mru';
import { getSettings, restoreKeyFromCloud } from '@/lib/settings';
import { getMRUList, setMRUList } from '@/lib/storage';
import { recordVisit } from '@/lib/frecency';
import { getBookmarks, addBookmark, removeBookmark } from '@/lib/bookmarks';
import { getNotesMap, saveNote, deleteNote } from '@/lib/notes';
import { getSmartGroupName } from '@/lib/group-utils';
import { track, getDistinctId } from '@/lib/telemetry';
import type { TabInfo } from '@/lib/types';

import { getApiUrl, getDeviceId } from '@/lib/api-client';
import { saveWorkspace, deleteWorkspace, updateWorkspace, renameWorkspace, getWorkspaces, restoreWorkspacesFromCloud } from '@/lib/workspaces';
import { signOut, getStoredTokens, type TokenSet } from '@/lib/auth';

/** Opens the custom auth window and resolves when auth completes or is cancelled. */
function openAuthWindow(): Promise<{ success: boolean; tokenSet?: TokenSet; error?: string }> {
  return new Promise(async (resolve) => {
    const popup = await chrome.windows.create({
      url: chrome.runtime.getURL('auth.html'),
      type: 'popup',
      width: 440,
      height: 620,
      focused: true,
    });

    const onMessage = (msg: any) => {
      if (msg.type !== 'auth-complete') return;
      cleanup();
      chrome.windows.remove(popup.id!).catch(() => {});
      resolve(msg.success
        ? { success: true, tokenSet: msg.tokenSet }
        : { success: false, error: msg.error || 'Auth failed' });
    };

    const onWindowClosed = (windowId: number) => {
      if (windowId !== popup.id) return;
      cleanup();
      resolve({ success: false, error: 'Sign-in cancelled' });
    };

    function cleanup() {
      chrome.runtime.onMessage.removeListener(onMessage);
      chrome.windows.onRemoved.removeListener(onWindowClosed);
    }

    chrome.runtime.onMessage.addListener(onMessage);
    chrome.windows.onRemoved.addListener(onWindowClosed);
  });
}

// Thumbnail cache: tabId → JPEG dataUrl (max 40 entries, persisted to storage.local)
const tabThumbnails = new Map<number, string>();

// OG image cache: tabId → image URL extracted from og:image / twitter:image meta tags.
// Used as a fallback preview when no real screenshot is available.
// Keyed by URL so we can preserve across tabId changes for the same page.
const tabOgImages = new Map<number, string>();
const ogImageByUrl = new Map<string, string>();

async function loadCachedThumbnails() {
  try {
    const result = await chrome.storage.local.get(['tabflow_thumbnails', 'tabflow_og_by_url']);
    if (result.tabflow_thumbnails) {
      for (const [k, v] of Object.entries(result.tabflow_thumbnails as Record<string, string>)) {
        tabThumbnails.set(Number(k), v);
      }
    }
    if (result.tabflow_og_by_url) {
      for (const [k, v] of Object.entries(result.tabflow_og_by_url as Record<string, string>)) {
        ogImageByUrl.set(k, v);
      }
    }
  } catch { /* ignore */ }
}

function persistThumbnails() {
  chrome.storage.local.set({ tabflow_thumbnails: Object.fromEntries(tabThumbnails) }).catch(() => {});
}

function persistOgImagesByUrl() {
  // Cap to ~500 entries to avoid unbounded growth
  if (ogImageByUrl.size > 500) {
    const excess = ogImageByUrl.size - 500;
    let i = 0;
    for (const k of ogImageByUrl.keys()) {
      if (i++ >= excess) break;
      ogImageByUrl.delete(k);
    }
  }
  chrome.storage.local.set({ tabflow_og_by_url: Object.fromEntries(ogImageByUrl) }).catch(() => {});
}

// Fetch og:image / twitter:image meta tags for the given tabIds in parallel.
// Updates tabOgImages cache and returns the new entries.
async function fetchOgImagesForTabs(tabIds: number[]): Promise<Record<number, string>> {
  const collected: Record<number, string> = {};
  await Promise.all(tabIds.map(async (tabId) => {
    try {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab?.url || !canSendMessage(tab.url)) return;

      // URL-level cache hit: skip the script injection
      const cachedByUrl = ogImageByUrl.get(tab.url);
      if (cachedByUrl) {
        tabOgImages.set(tabId, cachedByUrl);
        collected[tabId] = cachedByUrl;
        return;
      }

      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => {
          const pick = (sel: string) =>
            (document.querySelector(sel) as HTMLMetaElement | null)?.content || '';
          const candidates = [
            pick('meta[property="og:image"]'),
            pick('meta[name="og:image"]'),
            pick('meta[property="og:image:url"]'),
            pick('meta[name="twitter:image"]'),
            pick('meta[name="twitter:image:src"]'),
            pick('meta[property="twitter:image"]'),
          ].filter(Boolean);
          if (!candidates.length) return '';
          try {
            return new URL(candidates[0], location.href).toString();
          } catch {
            return candidates[0];
          }
        },
      });
      const url = results?.[0]?.result;
      if (typeof url === 'string' && url) {
        tabOgImages.set(tabId, url);
        if (tab.url) ogImageByUrl.set(tab.url, url);
        collected[tabId] = url;
      }
    } catch { /* restricted page or tab closed */ }
  }));
  if (Object.keys(collected).length > 0) persistOgImagesByUrl();
  return collected;
}

// Track whether the HUD overlay is currently visible (skip captures while it's showing)
let hudVisible = false;
// The tab ID that currently has the HUD open - used to reopen HUD if this tab closes
let hudTabId: number | undefined;
// Timestamp of the last HUD hide - captures are blocked for 500ms after hiding
// to generously cover the 180ms CSS fade-out animation and any async timing slack.
let hudHideTime = 0;

// Update HUD visibility state and persist it to chrome.storage.session so it
// survives MV3 service worker restarts.  Without persistence, the SW can restart
// while the HUD is open, reset hudVisible to false, and then capture a screenshot
// that includes the overlay.
function setHudState(visible: boolean, tabId?: number): void {
  // Cross-device sync trigger: refresh workspaces from the cloud the moment the
  // HUD opens. Doing it here (background SW) rather than in a React effect makes
  // it robust to component mount timing and survives the SW restarts that MV3
  // does aggressively. Fire-and-forget; the function self-throttles and self-
  // skips when nothing should happen (not signed in, throttled, recent local
  // change).
  if (visible && !hudVisible) refreshWorkspacesOnHudOpen();
  hudVisible = visible;
  hudTabId = visible ? (tabId ?? hudTabId) : undefined;
  chrome.storage.session
    .set({ tabflow_hud_visible: visible, tabflow_hud_tab_id: hudTabId ?? null })
    .catch(() => {});
}

const WS_REFRESH_THROTTLE_MS = 25_000;
const WS_RECENT_LOCAL_CHANGE_MS = 5_000;
let lastWsRefreshOnOpen = 0;

/**
 * Pull this account's workspaces from the cloud when the HUD opens, so a
 * separate signed-in device picks up adds/edits/deletes from elsewhere.
 * Uses REPLACE semantics (so deletions on another device do propagate), with
 * a guard that skips the refresh if the user just made a local change - that
 * way an in-flight push isn't clobbered by a stale cloud snapshot.
 */
async function refreshWorkspacesOnHudOpen(): Promise<void> {
  try {
    const tokens = await getStoredTokens();
    if (!tokens) return; // signed-out users have no cloud copy
    const now = Date.now();
    if (now - lastWsRefreshOnOpen < WS_REFRESH_THROTTLE_MS) return;
    const stored = await chrome.storage.local.get('tabflow_ws_last_local_change');
    const lastLocal = (stored['tabflow_ws_last_local_change'] as number | undefined) ?? 0;
    if (now - lastLocal < WS_RECENT_LOCAL_CHANGE_MS) return; // an in-flight push owns this moment
    lastWsRefreshOnOpen = now;
    console.log('[tabflow] refreshing workspaces from cloud on HUD open');
    await restoreWorkspacesFromCloud();
    console.log('[tabflow] workspaces refresh complete');
  } catch (err) {
    console.warn('[tabflow] workspaces refresh failed:', err);
  }
}
// Double-press (Alt+Q+Q) detection - tracked in background for zero-latency timing
let lastCommandTime = 0;
let pendingToggleId = 0;

// Groq token usage - persisted to storage, auto-resets on new calendar day
let groqUsageData = { prompt: 0, completion: 0, total: 0, date: '' };

async function loadGroqUsage() {
  try {
    const res = await chrome.storage.local.get('groqUsageData');
    const today = new Date().toISOString().slice(0, 10);
    if (res.groqUsageData?.date === today) {
      groqUsageData = res.groqUsageData;
    } else {
      groqUsageData = { prompt: 0, completion: 0, total: 0, date: today };
      chrome.storage.local.set({ groqUsageData });
    }
  } catch { /* ignore */ }
}

function addGroqUsage(u: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }) {
  const today = new Date().toISOString().slice(0, 10);
  if (groqUsageData.date !== today) {
    groqUsageData = { prompt: 0, completion: 0, total: 0, date: today };
  }
  groqUsageData.prompt += u.prompt_tokens ?? 0;
  groqUsageData.completion += u.completion_tokens ?? 0;
  groqUsageData.total += u.total_tokens ?? 0;
  chrome.storage.local.set({ groqUsageData });
}

/** Turn a retry delay (in seconds) into an accurate, non-stale message fragment. */
function formatRetryDelay(seconds: number): string {
  if (seconds < 60) {
    const rounded = Math.max(5, Math.ceil(seconds / 5) * 5);
    return `Try again in about ${rounded} seconds.`;
  }
  // An absolute clock time stays correct even if the user reads the message
  // a few minutes later; the relative hint is just for quick context.
  const when = new Date(Date.now() + seconds * 1000);
  const clock = when.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const h = Math.floor(seconds / 3600);
  const m = Math.round((seconds % 3600) / 60);
  const rel = h > 0 ? (m > 0 ? `~${h}h ${m}m` : `~${h}h`) : `~${Math.max(1, m)} min`;
  return `Try again after ${clock} (${rel}).`;
}

function parseGroqError(body: string, status: number, headers?: Headers): string {
  let msg = '';
  let code = '';
  try {
    const json = JSON.parse(body);
    msg = json?.error?.message ?? '';
    code = json?.error?.code ?? '';
  } catch { /* not JSON */ }

  if (status === 429 || code === 'rate_limit_exceeded' || /rate limit/i.test(msg)) {
    // Resolve the retry delay. The Retry-After header is authoritative; otherwise
    // parse the FULL h/m/s duration from the message - the old code read only
    // minutes, so multi-hour daily-limit resets were badly under-reported.
    let retrySeconds: number | null = null;
    const retryAfter = headers?.get('retry-after');
    if (retryAfter != null) {
      const n = Number(retryAfter.trim());
      if (Number.isFinite(n) && n >= 0) retrySeconds = Math.ceil(n);
    }
    if (retrySeconds === null && msg) {
      const d = msg.match(/try again in\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:([\d.]+)\s*s)?/i);
      if (d && (d[1] || d[2] || d[3])) {
        retrySeconds =
          (d[1] ? parseInt(d[1], 10) * 3600 : 0) +
          (d[2] ? parseInt(d[2], 10) * 60 : 0) +
          (d[3] ? Math.ceil(parseFloat(d[3])) : 0);
      }
    }

    // Daily vs per-minute. Match the wording providers use (Groq: "per day",
    // TPD/RPD; Cerebras: "daily"/"quota"), and fall back to the retry delay: a
    // per-minute limit resets in seconds, a daily one in hours - so any reset
    // longer than ~10 min is a daily cap regardless of how it's phrased.
    const isPerDay =
      /per[\s-]?day|daily|TPD|RPD|quota/i.test(msg) ||
      (retrySeconds !== null && retrySeconds > 600);
    const scope = isPerDay ? 'Daily AI limit reached.' : 'AI rate limit reached.';
    if (retrySeconds !== null) {
      return `${scope} ${formatRetryDelay(retrySeconds)}`;
    }
    return isPerDay
      ? 'Daily AI limit reached. Try again later today.'
      : 'AI rate limit reached. Wait a moment and try again.';
  }

  if (status === 401) return 'Invalid API key - check your AI key in settings.';
  if (msg) return msg.length > 120 ? msg.slice(0, 120) + '…' : msg;
  return `AI error (${status}). Check your API key in settings.`;
}

/**
 * Inject the content script into a tab and wait for its 'content-script-ready' signal.
 * Returns true if injection + ready succeeded, false otherwise.
 */
async function injectAndWaitForReady(tabId: number, timeoutMs = 3000): Promise<boolean> {
  return new Promise<boolean>(async (resolve) => {
    const timer = setTimeout(() => {
      console.warn('[TabFlow] injectAndWaitForReady timed out for tab', tabId);
      cleanup();
      resolve(false);
    }, timeoutMs);
    const onMessage = (msg: any, sender: chrome.runtime.MessageSender) => {
      if (msg?.type === 'content-script-ready' && sender.tab?.id === tabId) {
        console.log('[TabFlow] content-script-ready received from tab', tabId);
        cleanup();
        resolve(true);
      }
    };
    function cleanup() {
      clearTimeout(timer);
      chrome.runtime.onMessage.removeListener(onMessage);
    }
    chrome.runtime.onMessage.addListener(onMessage);
    try {
      await chrome.scripting.insertCSS({ target: { tabId }, files: ['content-scripts/content.css'] });
      await chrome.scripting.executeScript({ target: { tabId }, files: ['content-scripts/content.js'] });
      console.log('[TabFlow] content script injected into tab', tabId);
    } catch (e) {
      console.error('[TabFlow] injection failed for tab', tabId, e);
      cleanup();
      resolve(false);
    }
  });
}

/** Recursively collect all URL bookmarks from Chrome's bookmark tree */
function collectChromeBookmarks(nodes: chrome.bookmarks.BookmarkTreeNode[]): { url: string; title: string }[] {
  const result: { url: string; title: string }[] = [];
  for (const node of nodes) {
    if (node.url) result.push({ url: node.url, title: node.title });
    if (node.children) result.push(...collectChromeBookmarks(node.children));
  }
  return result;
}

async function getChromeBookmarks(): Promise<{ url: string; title: string }[]> {
  const tree = await chrome.bookmarks.getTree();
  return collectChromeBookmarks(tree);
}

// Route AI calls by key prefix so the same field accepts either provider.
// Groq keys start with "gsk_"; Cerebras keys start with "csk-". Cerebras's
// OpenAI-compat endpoint accepts the same payload (json_object response,
// Bearer auth), so this is a transparent swap.
function getAIConfig(apiKey: string): {
  chatUrl: string;
  modelsUrl: string;
  model: string;
  extraParams?: Record<string, unknown>;
} {
  if (apiKey.startsWith('csk-')) {
    return {
      chatUrl: 'https://api.cerebras.ai/v1/chat/completions',
      modelsUrl: 'https://api.cerebras.ai/v1/models',
      model: 'gpt-oss-120b',
      // gpt-oss is a reasoning model: without this it spends the entire token
      // budget on internal reasoning and never emits the final JSON content
      // (finish_reason: length, message.content empty).
      extraParams: { reasoning_effort: 'low' },
    };
  }
  return {
    chatUrl: 'https://api.groq.com/openai/v1/chat/completions',
    modelsUrl: 'https://api.groq.com/openai/v1/models',
    model: 'llama-3.3-70b-versatile',
  };
}

/**
 * Try to generate a group name using Groq AI (llama-3.3-70b-versatile).
 * Returns null if no API key, API fails, or response is invalid.
 * Used as an upgrade over the heuristic getSmartGroupName().
 */
async function tryAIGroupName(
  tabs: Array<{ title: string; url: string }>,
  proposedName?: string,
): Promise<string | null> {
  try {
    const settings = await getSettings();
    const apiKey = settings.groqApiKey;
    if (!apiKey) return null;
    const cfg = getAIConfig(apiKey);

    const tabList = tabs.map((t, i) => {
      const domain = (() => { try { return new URL(t.url).hostname.replace('www.', ''); } catch { return t.url; } })();
      return `${i + 1}. "${t.title}" (${domain})`;
    }).join('\n');

    const userContent = proposedName
      ? `Proposed name: "${proposedName}"\n\nTabs:\n${tabList}\n\nReturn the proposed name UNCHANGED unless it is clearly weak. Default to passthrough.`
      : `Tabs:\n${tabList}\n\nProduce a name.`;

    const res = await fetch(cfg.chatUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: cfg.model,
        messages: [
          {
            role: 'system',
            content:
              'You name browser tab groups. Output JSON only: {"name": "label"}.\n\n' +
              'If a proposed name is given, your job is REVIEW, not naming. Default behavior: return the proposed name UNCHANGED. Only override it when the proposed name is clearly weak - meaning one of:\n' +
              '- a bare lowercase domain ("outlook.com", "reddit", "github")\n' +
              '- an empty generic ("Tab", "Tabs", "Group", "Other", "Misc", "Search", "Page", "Sites")\n' +
              '- inaccurate - it does not describe what the tabs actually share\n' +
              '- a coincidental shared keyword that is not the tabs\' real theme, especially the account owner\'s personal name (e.g. "Daniel Zhao" from "Mail - Daniel Zhao - Outlook")\n' +
              'Otherwise return the proposed name VERBATIM, even if you can think of something fancier. Do not "improve" names that are already fine.\n\n' +
              'If no proposed name is given, or you must override, name the group by the SPECIFIC subject the tabs share - look at what their titles have in common: "Solar System" not "NASA", "Giant Pandas" not "Smithsonian", "React Docs" not "Docs". Do NOT just use the website/domain, and never stitch a brand and a topic into a headline ("NASA Solar System"). When the tabs are an everyday category rather than one topic, use the natural common name ("Social Media", "Work", "Shopping"). Avoid filler ("View", "Hub", "Portal", "Center") and bare generics ("Tabs", "Group", "Web", "Misc", "Other"). Keep it to at most 3-4 words.',
          },
          { role: 'user', content: userContent },
        ],
        response_format: { type: 'json_object' },
        temperature: 0.1,
        max_tokens: 256,
        ...(cfg.extraParams ?? {}),
      }),
    });

    if (!res.ok) return null;
    const data = await res.json();
    if (data.usage) addGroqUsage(data.usage);
    const text = data?.choices?.[0]?.message?.content;
    if (!text) return null;
    const parsed = JSON.parse(text);
    const name = parsed?.name?.trim();
    return name && name.length > 0 && name.length <= 30 ? name : null;
  } catch {
    return null;
  }
}

/**
 * Injects a minimal frosted-glass loading overlay into a tab directly from the
 * background, giving the user instant visual feedback while the full content
 * script is still being injected. Cleaned up by hideLoadingOverlay() in hud-bridge.ts.
 */
function injectLoadingOverlay(tabId: number): void {
  chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      const ID = '_tf_loading';
      if (document.getElementById(ID)) return;
      const el = document.createElement('div');
      el.id = ID;
      el.style.cssText =
        'position:fixed;inset:0;z-index:2147483646;display:flex;align-items:center;' +
        'justify-content:center;pointer-events:none;' +
        'background:rgba(0,0,0,0);backdrop-filter:blur(0px);' +
        'transition:background 120ms ease-out,backdrop-filter 120ms ease-out';
      const s = document.createElement('div');
      s.style.cssText =
        'width:28px;height:28px;border-radius:50%;' +
        'border:2px solid rgba(255,255,255,0.08);border-top-color:rgba(255,255,255,0.4);' +
        'animation:_tf_spin 0.8s linear infinite';
      const css = document.createElement('style');
      css.textContent = '@keyframes _tf_spin{to{transform:rotate(360deg)}}';
      el.append(css, s);
      document.documentElement.appendChild(el);
      requestAnimationFrame(() => {
        const e = document.getElementById(ID);
        if (e) { e.style.background = 'rgba(0,0,0,0.45)'; e.style.backdropFilter = 'blur(28px) saturate(180%)'; }
      });
      // Safety: auto-remove after 5s in case React never mounts
      setTimeout(() => { document.getElementById(ID)?.remove(); }, 5000);
    },
  }).catch(() => {});
}

// Build the uninstall feedback URL with the same anonymous id used for analytics
// (so uninstall feedback ties back to that install's usage) plus the current
// version. Falls back to the bare URL if the id can't be read.
async function setUninstallFeedbackURL(): Promise<void> {
  try {
    const id = await getDistinctId();
    const v = chrome.runtime.getManifest().version;
    chrome.runtime.setUninstallURL(
      `https://tabflow.tech/goodbye.html?id=${encodeURIComponent(id)}&v=${encodeURIComponent(v)}`,
    );
  } catch {
    chrome.runtime.setUninstallURL('https://tabflow.tech/goodbye.html');
  }
}

export default defineBackground(() => {
  // Set on every service worker startup - MV3 workers restart frequently and
  // setUninstallURL does not persist across restarts, so onInstalled alone is not enough.
  setUninstallFeedbackURL();

  // On sign-in, pull this account's saved AI key + workspaces from the cloud HERE
  // in the background (not in the auth popup), so the popup closes instantly and a
  // slow/cold backend can't freeze sign-in. The service worker stays alive for the
  // in-flight fetches; the HUD reflects the restored data on its next open. Tokens
  // are already persisted by the popup before it sends this message.
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'auth-complete' && msg.success) {
      // Flag the restore as in-flight so the HUD's Workspaces row can show a
      // "syncing…" state instead of looking empty while the fetch runs.
      chrome.storage.local.set({ tabflow_ws_syncing: true }).catch(() => {});
      Promise.all([
        restoreKeyFromCloud().catch(() => {}),
        restoreWorkspacesFromCloud().catch(() => {}),
      ]).finally(() => {
        chrome.storage.local.set({ tabflow_ws_syncing: false }).catch(() => {});
        broadcastUpdate();
      });
    }
  });

  // Initialize MRU list on install/startup
  initializeMRU();

  // Restore thumbnails from last session
  loadCachedThumbnails();

  // Restore HUD visibility state persisted by setHudState() so that if the MV3
  // service worker restarted while the HUD was open we don't accidentally capture
  // a screenshot that includes the overlay.
  chrome.storage.session.get(['tabflow_hud_visible', 'tabflow_hud_tab_id']).then((result) => {
    const r = result as Record<string, unknown>;
    if (r.tabflow_hud_visible === true) {
      hudVisible = true;
      hudTabId = typeof r.tabflow_hud_tab_id === 'number' ? r.tabflow_hud_tab_id : undefined;
    }
    captureAllWindowsActiveTabs();
  }).catch(() => { captureAllWindowsActiveTabs(); });

  // First install: auto-trigger sign-in popup + set uninstall feedback URL
  chrome.runtime.onInstalled.addListener(async ({ reason }) => {
    // Always set uninstall URL (on install AND update) so existing users get the fix too
    setUninstallFeedbackURL();

    if (reason === 'install') {
      track('extension.installed', { version: chrome.runtime.getManifest().version }).catch(() => {});
      // Open welcome page
      chrome.tabs.create({ url: chrome.runtime.getURL('/welcome.html') });
      // DORMANT: auto sign-in popup on first install. Disabled because forcing
      // an account window in the first five seconds contradicts the zero-setup
      // pitch and is exactly the kind of friction that cost us users — sign-in
      // stays one click away on the welcome page and in Settings. Flip the
      // flag to re-enable the old behavior.
      const AUTO_SIGNIN_ON_INSTALL = false;
      if (AUTO_SIGNIN_ON_INSTALL) {
        const existing = await getStoredTokens();
        if (!existing) {
          openAuthWindow().catch(() => {}); // user may cancel - that's fine
        }
      }
    }

    // Inject content script into all already-open tabs on install AND update/reload
    // so users don't need to refresh existing tabs.
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      if (!tab.id || !tab.url) continue;
      if (tab.url.startsWith('chrome://') || tab.url.startsWith('chrome-extension://') ||
          tab.url.startsWith('about:') || tab.url.startsWith('edge://') ||
          tab.url.startsWith('devtools://') || tab.url.startsWith('brave://')) continue;
      injectAndWaitForReady(tab.id).catch(() => {});
    }
  });

  // Track tab activation (MRU ordering + local frecency + thumbnail capture)
  chrome.tabs.onActivated.addListener(async ({ tabId, windowId }) => {
    await pushToFront(tabId, windowId);
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.url) {
        // Local-only frecency score for in-grid ranking. No network call.
        recordVisit(tab.url);
      }
    } catch { /* tab may not exist */ }
    broadcastUpdate();

    // Capture immediately - already-loaded tabs render instantly on activation
    captureThumbnail(tabId, windowId);

    // Retry after 1.5s in case the tab was still loading at activation time
    // (e.g. newly opened tabs that navigate to a URL after chrome://newtab)
    setTimeout(async () => {
      try {
        const activeTabs = await chrome.tabs.query({ active: true, windowId });
        if (activeTabs[0]?.id === tabId) captureThumbnail(tabId, windowId);
      } catch { /* tab may be gone */ }
    }, 1500);
  });

  // Track tab updates (title, URL, favicon changes)
  chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
    const changes: Record<string, any> = {};
    if (changeInfo.title !== undefined) changes.title = changeInfo.title;
    if (changeInfo.url !== undefined) changes.url = changeInfo.url;
    if (changeInfo.favIconUrl !== undefined) changes.faviconUrl = changeInfo.favIconUrl;
    if (changeInfo.pinned !== undefined) changes.isPinned = changeInfo.pinned;
    if (changeInfo.audible !== undefined) changes.isAudible = changeInfo.audible;
    if (changeInfo.discarded !== undefined) changes.isDiscarded = changeInfo.discarded;
    if (changeInfo.groupId !== undefined) {
      changes.groupId = changeInfo.groupId !== -1 ? changeInfo.groupId : undefined;
      if (changeInfo.groupId !== -1) {
        try {
          const group = await chrome.tabGroups.get(changeInfo.groupId);
          changes.groupTitle = group.title || '';
          changes.groupColor = group.color;
        } catch {
          changes.groupTitle = undefined;
          changes.groupColor = undefined;
        }
      } else {
        changes.groupTitle = undefined;
        changes.groupColor = undefined;
      }
    }

    if (Object.keys(changes).length > 0) {
      await updateTab(tabId, changes);
      broadcastUpdate();
    }

    // Re-capture when a tab finishes loading (catches navigation in the active tab).
    // Also re-capture when the URL changes (for SPA navigation that doesn't fire status=complete).
    const shouldRecapture = changeInfo.status === 'complete' || changeInfo.url !== undefined;
    if (shouldRecapture) {
      try {
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        if (tab?.active && canSendMessage(tab.url ?? '')) {
          // Shorter delay on status=complete (page already loaded), longer on URL change (SPA content paints async)
          const delay = changeInfo.status === 'complete' ? 150 : 600;
          setTimeout(() => captureThumbnail(tabId, tab.windowId), delay);
        }
        // Refresh og:image cache for this tab - URL may have changed
        if (tab?.url && canSendMessage(tab.url)) {
          fetchOgImagesForTabs([tabId]).then((newOg) => {
            if (hudVisible && hudTabId && newOg[tabId]) {
              chrome.tabs.sendMessage(hudTabId, {
                type: 'og-images-updated',
                ogImages: Object.fromEntries(tabOgImages),
              }).catch(() => {});
            }
          });
        }
      } catch { /* tab may be gone */ }
    }

    // URL changed → invalidate stored og:image for this tabId (the new URL may have a different og:image)
    if (changeInfo.url !== undefined) {
      tabOgImages.delete(tabId);
    }
  });

  // Track tab removal - send targeted message for instant HUD update
  chrome.tabs.onRemoved.addListener(async (tabId) => {
    // Grab the title BEFORE removing - for extension-initiated closes the MRU entry
    // is already removed eagerly by the close-tab handler, so title will be '' there.
    // For native Chrome closes it will be populated, letting the HUD show an UndoToast.
    const mruList = await getMRUList();
    const closedTitle = mruList.find((t) => t.tabId === tabId)?.title ?? '';
    await removeTab(tabId);
    if (tabThumbnails.delete(tabId)) persistThumbnails();
    tabOgImages.delete(tabId);
    broadcastSpecific({ type: 'tab-removed', tabId, title: closedTitle });

    // If the HUD was open on the tab that just closed, reopen it on the new active tab
    if (hudVisible && hudTabId === tabId) {
      setHudState(true); // clear tabId while we find the new tab
      // Brief delay so Chrome finishes activating the next tab
      setTimeout(async () => {
        try {
          const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
          if (activeTab?.id && canSendMessage(activeTab.url)) {
            setHudState(true, activeTab.id);
            chrome.tabs.sendMessage(activeTab.id, { type: 'toggle-hud' }).catch(() => {
              setHudState(false);
              hudHideTime = Date.now();
            });
          } else {
            setHudState(false);
            hudHideTime = Date.now();
          }
        } catch {
          setHudState(false);
          hudHideTime = Date.now();
        }
      }, 150);
    }
  });

  // Live group name/color changes - update all affected tabs in MRU and notify HUD
  chrome.tabGroups.onUpdated.addListener(async (group) => {
    const list = await getMRUList();
    let changed = false;
    for (const tab of list) {
      if (tab.groupId === group.id) {
        await updateTab(tab.tabId, {
          groupTitle: group.title || '',
          groupColor: group.color,
        });
        changed = true;
      }
    }
    if (changed) broadcastUpdate();
  });

  // Auto-name newly created tab groups that have no title.
  // Waits for tabs to appear in the group AND finish loading so titles are accurate.
  chrome.tabGroups.onCreated.addListener((group) => {
    if (group.title) return; // user already named it
    // Short initial delay so Chrome finishes moving tabs into the group
    setTimeout(async () => {
      try {
        // Re-fetch the group in case it was named in the meantime
        const current = await chrome.tabGroups.get(group.id);
        if (current.title) return;

        const maxWait = 3000;
        const pollInterval = 300;
        let waited = 0;
        let groupTabs = await chrome.tabs.query({ groupId: group.id });

        // Wait for tabs to appear in the group (Chrome may fire onCreated before moving tabs)
        while (waited < maxWait && groupTabs.length === 0) {
          await new Promise((r) => setTimeout(r, pollInterval));
          waited += pollInterval;
          groupTabs = await chrome.tabs.query({ groupId: group.id });
        }
        if (groupTabs.length === 0) return;

        // Wait for tabs to finish loading so we get real titles
        while (waited < maxWait && groupTabs.some((t) => t.status === 'loading')) {
          await new Promise((r) => setTimeout(r, pollInterval));
          waited += pollInterval;
          groupTabs = await chrome.tabs.query({ groupId: group.id });
          if (groupTabs.length === 0) return;
          // Check if user named it while we were waiting
          const recheck = await chrome.tabGroups.get(group.id);
          if (recheck.title) return;
        }

        // Check one more time if it was named (by group-tabs handler or user)
        const finalCheck = await chrome.tabGroups.get(group.id);
        if (finalCheck.title) return;

        const tabInfos: TabInfo[] = groupTabs.map((t) => ({
          tabId: t.id!,
          windowId: t.windowId,
          title: t.title || 'Untitled',
          url: t.url || '',
          faviconUrl: t.favIconUrl || '',
          lastAccessed: Date.now(),
          isActive: t.active,
          isPinned: t.pinned || false,
          isAudible: t.audible || false,
          isMuted: t.mutedInfo?.muted ?? false,
          isDiscarded: t.discarded || false,
        }));

        // Set heuristic name immediately
        const heuristicName = getSmartGroupName(tabInfos) || 'Unnamed Group';
        await chrome.tabGroups.update(group.id, { title: heuristicName });

        // Try AI naming in background - upgrades heuristic name if Groq API key is set
        const tabData = groupTabs.map((t) => ({ title: t.title || '', url: t.url || '' }));
        tryAIGroupName(tabData).then(async (aiName) => {
          if (!aiName) return;
          try {
            // Re-check: user may have renamed it by now
            const g = await chrome.tabGroups.get(group.id);
            if (g.title !== heuristicName) return; // user overrode the name, don't touch
            await chrome.tabGroups.update(group.id, { title: aiName });
            broadcastUpdate();
          } catch { /* group may have been removed */ }
        });
      } catch { /* group may have been removed */ }
    }, 200);
  });

  // Track new tabs - trigger full refetch in HUD
  chrome.tabs.onCreated.addListener(async (tab) => {
    if (tab.id) {
      await pushToFront(tab.id, tab.windowId);
      broadcastSpecific({ type: 'tab-created' });
    }
  });

  // Onboarding auto-open: while the user hasn't seen the in-HUD welcome widget
  // yet, automatically open the HUD on the first http(s) tab they land on
  // (whether that's the new tab from "Start flowing" on welcome.html, or any
  // other new tab they open during onboarding). Once they dismiss the welcome
  // widget the storage flag flips and this stops firing forever.
  chrome.tabs.onCreated.addListener(async (tab) => {
    if (!tab.id) return;
    const r = await chrome.storage.local.get(['tabflow_welcome_seen', 'tabflow_welcome_step_id']).catch(() => ({} as any));
    if (r?.tabflow_welcome_seen) return;
    // If the user is mid-tour (saved step ID exists), don't auto-open the HUD
    // on subsequent new tabs - e.g. the cerebras signup tab they're navigating to.
    if (r?.tabflow_welcome_step_id) return;
    const targetTabId = tab.id;
    let settled = false;
    const cleanup = () => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(failsafeTimer);
    };
    const onUpdated = (updatedTabId: number, changeInfo: chrome.tabs.TabChangeInfo, updatedTab: chrome.tabs.Tab) => {
      if (updatedTabId !== targetTabId) return;
      if (changeInfo.status !== 'complete') return;
      const url = updatedTab.url || '';
      // Content scripts only run on http(s). Skip chrome://, chrome-extension://,
      // about:, file:, etc. - the message would fail silently anyway.
      if (!/^https?:\/\//i.test(url)) return;
      cleanup();
      // Tiny delay so the content script finishes its own init before we ask it to render.
      setTimeout(() => {
        chrome.tabs.sendMessage(targetTabId, { type: 'toggle-hud' })
          .then(() => setHudState(true, targetTabId))
          .catch(() => { /* tab navigated away or closed - fine */ });
      }, 350);
    };
    // 60s failsafe so we don't leak listeners if the tab never finishes loading.
    const failsafeTimer = setTimeout(cleanup, 60_000);
    chrome.tabs.onUpdated.addListener(onUpdated);
  });

  // Window closed - notify HUDs so they refresh window strip + tab list
  chrome.windows.onRemoved.addListener(() => {
    broadcastSpecific({ type: 'tabs-updated' });
  });

  // Tab attached to a window (cross-window drag, move-to-window)
  // Fires in the NEW window - ensure tab is in MRU with correct windowId and notify all HUDs.
  // Use pushToFront so the tab is added if it was never tracked (e.g. from another window session),
  // and updateTab as a fallback to patch windowId without changing MRU order if it already exists.
  chrome.tabs.onAttached.addListener(async (tabId, { newWindowId }) => {
    const list = await getMRUList();
    const exists = list.some((t) => t.tabId === tabId);
    if (exists) {
      await updateTab(tabId, { windowId: newWindowId }).catch(() => {});
    } else {
      await pushToFront(tabId, newWindowId).catch(() => {});
    }
    broadcastUpdate();
  });

  // Tab detached from a window (first half of a cross-window drag)
  // The HUD will reconcile on the next broadcastUpdate / poll cycle
  chrome.tabs.onDetached.addListener(() => {
    broadcastUpdate();
  });

  // Tab reordered within a window - keeps HUD grid order in sync
  chrome.tabs.onMoved.addListener(() => {
    broadcastUpdate();
  });

  // Handle keyboard shortcut
  chrome.commands.onCommand.addListener(async (command) => {
    console.log('[TabFlow] command received:', command);
    if (command === 'toggle-hud') {
      const now = Date.now();
      const isDoublePress = now - lastCommandTime < 400;
      lastCommandTime = now;
      const myToggleId = ++pendingToggleId;

      if (isDoublePress) {
        // Double-press (Alt+Q+Q): quick-switch to the previous tab immediately.
        // Cancel any in-flight single-press toggle by bumping pendingToggleId.
        pendingToggleId++;
        const [mruList, activeTabs] = await Promise.all([
          getMRUList(),
          chrome.tabs.query({ active: true, currentWindow: true }),
        ]);
        const activeTabId = activeTabs[0]?.id;
        // Find the most recently used tab that isn't the current one
        const prev = mruList.find((t) => t.tabId !== activeTabId);
        if (prev) {
          chrome.tabs.update(prev.tabId, { active: true }).catch(() => {});
          chrome.windows.update(prev.windowId, { focused: true }).catch(() => {});
        }
        // Close the HUD on the current tab if it's open
        if (hudVisible && activeTabId) {
          setHudState(false);
          hudHideTime = Date.now();
          chrome.tabs.sendMessage(activeTabId, { type: 'hide-hud' }).catch(() => {});
        }
        return;
      }

      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });

      // Abort if a double-press arrived while we were awaiting the tab query
      if (pendingToggleId !== myToggleId) return;

      // If the active tab is a restricted page (new tab, chrome://, etc.),
      // switch to the most-recently-used real tab first, then show the HUD there.
      if (!canSendMessage(activeTab?.url)) {
        const mruList = await getMRUList();
        if (pendingToggleId !== myToggleId) return;
        const realTab = mruList.find((t) => canSendMessage(t.url));
        if (!realTab) return;
        // Set hudVisible IMMEDIATELY to block onActivated captures from
        // snapshotting during the tab switch transition.
        setHudState(true);
        await chrome.tabs.update(realTab.tabId, { active: true }).catch(() => {});
        await chrome.windows.update(realTab.windowId, { focused: true }).catch(() => {});
        if (pendingToggleId !== myToggleId) { setHudState(false); return; }
        // Brief pause so Chrome has time to activate the tab
        await new Promise((r) => setTimeout(r, 120));
        if (pendingToggleId !== myToggleId) { setHudState(false); return; }
        setHudState(true, realTab.tabId);
        // Send toggle IMMEDIATELY, inject on demand if content script not loaded
        chrome.tabs.sendMessage(realTab.tabId, { type: 'toggle-hud' }).catch(async () => {
          injectLoadingOverlay(realTab.tabId);
          const ready = await injectAndWaitForReady(realTab.tabId);
          if (ready) {
            chrome.tabs.sendMessage(realTab.tabId, { type: 'toggle-hud' }).catch(() => {
              setHudState(false);
              hudHideTime = Date.now();
            });
          } else {
            setHudState(false);
            hudHideTime = Date.now();
          }
        });
        // Capture thumbnails + og:images in background; stream updates as they arrive
        refreshPreviewsForHud();
        return;
      }

      console.log('[TabFlow] toggle-hud on tab', activeTab?.id, 'url:', activeTab?.url, 'hudVisible:', hudVisible);
      if (activeTab?.id) {
        const wasVisible = hudVisible;
        // Fire-and-forget fast capture of the current tab BEFORE the overlay paints.
        // Runs while hudVisible is still false so captureThumbnail allows it through.
        if (!wasVisible && activeTab.windowId !== undefined && canSendMessage(activeTab.url)) {
          captureThumbnail(activeTab.id, activeTab.windowId, true).catch(() => {});
        }
        setHudState(!wasVisible, !wasVisible ? activeTab.id : undefined);
        if (wasVisible) hudHideTime = Date.now(); // stamp hide time for grace period
        // Send toggle IMMEDIATELY so the HUD opens without delay.
        // If the content script isn't loaded yet, inject it on demand and retry.
        chrome.tabs.sendMessage(activeTab.id, { type: 'toggle-hud' }).then(() => {
          console.log('[TabFlow] toggle-hud delivered to tab', activeTab.id);
        }).catch(async (err) => {
          console.warn('[TabFlow] toggle-hud failed, injecting content script...', err?.message);
          injectLoadingOverlay(activeTab.id!);
          const ready = await injectAndWaitForReady(activeTab.id!);
          console.log('[TabFlow] injection result:', ready);
          if (ready) {
            chrome.tabs.sendMessage(activeTab.id!, { type: 'toggle-hud' }).then(() => {
              console.log('[TabFlow] toggle-hud delivered after injection');
            }).catch((e) => {
              console.error('[TabFlow] toggle-hud failed even after injection', e?.message);
              setHudState(false);
              hudHideTime = Date.now();
            });
          } else {
            console.error('[TabFlow] injection failed, giving up');
            setHudState(false);
            hudHideTime = Date.now();
          }
        });
        // Stream thumbnail + og:image updates to the HUD as they arrive.
        if (!wasVisible) {
          refreshPreviewsForHud();
        }
      }
    }
  });

  // Handle messages from content script / popup
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === 'get-tabs') {
      const senderWindowId = sender.tab?.windowId;
      (async () => {
        const [mruTabs, chromeTabs] = await Promise.all([getMRUList(), chrome.tabs.query({})]);
        // Build live map - this is the definitive set of open tabs
        const liveMap = new Map(chromeTabs.map((t) => [t.id!, t]));

        // Drop any MRU entries for tabs that Chrome no longer has open
        const staleMruIds = mruTabs.filter((t) => !liveMap.has(t.tabId)).map((t) => t.tabId);
        if (staleMruIds.length > 0) {
          // Clean up in background, don't await
          Promise.all(staleMruIds.map((id) => removeTab(id))).catch(() => {});
        }
        const aliveTabs = mruTabs.filter((t) => liveMap.has(t.tabId));

        // Merge live Chrome data: always trust Chrome for windowId and groupId.
        // windowId catches cross-window drags before MRU is updated.
        // groupId catches newly restored workspace tabs that haven't had their onUpdated fire yet.
        for (const tab of aliveTabs) {
          const live = liveMap.get(tab.tabId);
          if (live) {
            if (live.windowId) tab.windowId = live.windowId;
            if (live.groupId !== undefined) tab.groupId = live.groupId !== -1 ? live.groupId : undefined;
            if (live.title && live.title !== 'New Tab') tab.title = live.title;
            if (live.url) tab.url = live.url;
            if (live.favIconUrl) tab.faviconUrl = live.favIconUrl;
            tab.isMuted = live.mutedInfo?.muted ?? false;
            tab.isAudible = live.audible ?? tab.isAudible;
            tab.isPinned = live.pinned ?? tab.isPinned;
          }
        }

        // Tabs that exist in Chrome but are missing from MRU - add them at the end.
        // Include groupId from Chrome so the group info lookup below applies to them too.
        const mruIds = new Set(aliveTabs.map((t) => t.tabId));
        for (const chromeTab of chromeTabs) {
          if (chromeTab.id && !mruIds.has(chromeTab.id)) {
            aliveTabs.push({
              tabId: chromeTab.id,
              windowId: chromeTab.windowId,
              title: chromeTab.title || '',
              url: chromeTab.url || '',
              faviconUrl: chromeTab.favIconUrl || '',
              lastAccessed: chromeTab.lastAccessed ?? 0,
              isActive: chromeTab.active,
              isPinned: chromeTab.pinned,
              isAudible: chromeTab.audible ?? false,
              isMuted: chromeTab.mutedInfo?.muted ?? false,
              isDiscarded: chromeTab.discarded ?? false,
              groupId: chromeTab.groupId !== -1 ? chromeTab.groupId : undefined,
            });
          }
        }

        // Always refresh live group name/color so renames are instant without needing a reload
        const groupIds = [...new Set(aliveTabs.map((t) => t.groupId).filter(Boolean))] as number[];
        if (groupIds.length > 0) {
          const results = await Promise.allSettled(groupIds.map((gid) => chrome.tabGroups.get(gid)));
          const groupInfoMap = new Map<number, { title: string; color: string }>();
          results.forEach((r, i) => {
            if (r.status === 'fulfilled') {
              groupInfoMap.set(groupIds[i], { title: r.value.title || '', color: r.value.color });
            }
          });
          for (const tab of aliveTabs) {
            if (tab.groupId) {
              const info = groupInfoMap.get(tab.groupId);
              if (info) { tab.groupTitle = info.title; tab.groupColor = info.color; }
            }
          }
        }
        // The HUD content script runs inside exactly one tab - the tab the user
        // pressed Alt+Q on. That host tab is the definitive "current tab", so
        // derive isActive from it rather than the stored MRU flag, which can go
        // stale when tabs are switched faster than the MRU read-modify-write.
        const hostTabId = sender.tab?.id;
        if (hostTabId != null) {
          for (const tab of aliveTabs) tab.isActive = tab.tabId === hostTabId;
        }
        sendResponse({ tabs: aliveTabs, currentWindowId: senderWindowId });
      })();
      return true; // async response
    }

    if (message.type === 'switch-tab') {
      const { tabId } = message.payload;
      chrome.tabs.update(tabId, { active: true }).catch(() => {});
      chrome.tabs.get(tabId).then((tab) => {
        chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      }).catch(() => {});
    }

    if (message.type === 'open-url') {
      const active = message.payload.active === true;
      chrome.tabs.create({ url: message.payload.url, active }).catch(() => {});
    }

    // chrome:// URLs cannot be opened from a content script. The HUD sends this
    // message so the background SW (which has full extension privileges) opens
    // chrome://extensions/shortcuts on the user's behalf.
    if (message.type === 'open-shortcuts') {
      chrome.tabs.create({ url: 'chrome://extensions/shortcuts', active: true }).catch(() => {});
    }

    if (message.type === 'close-tab') {
      const { tabId } = message.payload;
      // Eagerly remove from MRU NOW - before chrome.tabs.remove triggers onActivated
      // which broadcasts tabs-updated and causes fetchTabs to run. Without this, a
      // race condition means the closed tab reappears in the HUD after the refetch.
      removeTab(tabId).catch(() => {});
      chrome.tabs.remove(tabId)
        .then(() => sendResponse({ success: true }))
        .catch((err) => sendResponse({ error: err?.message || 'Unknown error' }));
      return true;
    }

    if (message.type === 'duplicate-tab') {
      const { tabId } = message.payload;
      chrome.tabs.duplicate(tabId).catch(() => {});
    }

    if (message.type === 'reload-tab') {
      const { tabId } = message.payload;
      chrome.tabs.reload(tabId).catch(() => {});
    }

    if (message.type === 'pin-tab') {
      const { tabId, pinned } = message.payload;
      chrome.tabs.update(tabId, { pinned })
        .then(() => sendResponse({ success: true }))
        .catch((err) => sendResponse({ error: err?.message || 'Unknown error' }));
      // onUpdated listener handles MRU update and broadcast
      return true;
    }

    if (message.type === 'group-tabs') {
      const { tabIds, title, color, groupId: targetGroupId, aiRefineName } = message.payload;
      (async () => {
        try {
          // Filter to tabs that still exist (undo records may reference since-closed tabs)
          const checks = await Promise.allSettled((tabIds as number[]).map((id: number) => chrome.tabs.get(id)));
          const validTabIds = (tabIds as number[]).filter((_id, i) => checks[i].status === 'fulfilled');
          if (validTabIds.length === 0) { sendResponse({ success: false }); return; }

          // Decide the FINAL title up-front, before creating the group, so the
          // group's name is correct from the first paint and never visibly
          // changes a second time. Auto-name (no title) or refine the heuristic
          // title (aiRefineName) with Groq when a key is set. A 2.5s timeout
          // keeps grouping responsive if the API is slow - we just keep the
          // heuristic title in that case.
          let finalTitle: string | undefined = title;
          if (targetGroupId == null && (!title || aiRefineName)) {
            const settings = await getSettings();
            if (settings.groqApiKey) {
              const tabData = (await Promise.all(
                validTabIds.map((id: number) => chrome.tabs.get(id).catch(() => null))
              ))
                .filter((t): t is chrome.tabs.Tab => t !== null)
                .map((t) => ({ title: t.title || '', url: t.url || '' }));
              if (tabData.length >= 1) {
                const timeout = new Promise<null>((r) => setTimeout(() => r(null), 2500));
                const aiName = await Promise.race([tryAIGroupName(tabData, title || undefined), timeout]);
                if (aiName) finalTitle = aiName;
              }
            }
          }

          // If a targetGroupId is provided (undo path), try to add tabs back into the existing group.
          // If that group no longer exists (it was fully dissolved), fall back to creating a new group.
          let resolvedGroupId: number;
          if (targetGroupId != null) {
            try {
              await chrome.tabGroups.get(targetGroupId); // verify the group still exists
              resolvedGroupId = await chrome.tabs.group({ tabIds: validTabIds, groupId: targetGroupId });
            } catch {
              // Original group gone - create a new one with the same title/color
              resolvedGroupId = await chrome.tabs.group({ tabIds: validTabIds });
              if (finalTitle) await chrome.tabGroups.update(resolvedGroupId, { title: finalTitle, color: color || 'cyan' });
              else await chrome.tabGroups.update(resolvedGroupId, { color: color || 'cyan' });
            }
          } else {
            resolvedGroupId = await chrome.tabs.group({ tabIds: validTabIds });
            if (finalTitle) await chrome.tabGroups.update(resolvedGroupId, { title: finalTitle, color: color || 'cyan' });
            else await chrome.tabGroups.update(resolvedGroupId, { color: color || 'cyan' });
          }
          // Explicitly update MRU for each tab so groupId is visible immediately when fetchTabs runs
          try {
            const group = await chrome.tabGroups.get(resolvedGroupId);
            for (const tabId of validTabIds) {
              await updateTab(tabId, {
                groupId: resolvedGroupId,
                groupTitle: group.title || '',
                groupColor: group.color,
              });
            }
          } catch { /* group info update best-effort */ }
          // Count tabs being organized into a group - tab count + whether this
          // was an undo re-group. No titles or URLs.
          track('tabs.organized', { count: validTabIds.length, existing_group: targetGroupId != null }).catch(() => {});
          broadcastUpdate();
          sendResponse({ success: true, groupId: resolvedGroupId });
        } catch (err) {
          sendResponse({ error: (err as Error)?.message || 'Unknown error' });
        }
      })();
      return true;
    }

    if (message.type === 'page-loaded') {
      // Content script fired on page ready - capture if this tab is still active
      const tabId = sender.tab?.id;
      const windowId = sender.tab?.windowId;
      if (tabId && windowId && !hudVisible) {
        chrome.tabs.query({ active: true, windowId }).then(([activeTab]) => {
          if (activeTab?.id === tabId) captureThumbnail(tabId, windowId);
        }).catch(() => {});
      }
    }

    if (message.type === 'ungroup-tabs') {
      const { tabIds } = message.payload;
      (async () => {
        try {
          // Only ungroup tabs that exist and are actually in a group
          // chrome.tabs.ungroup throws if passed a tab not in any group
          const checks = await Promise.allSettled((tabIds as number[]).map((id: number) => chrome.tabs.get(id)));
          const toUngroup = (tabIds as number[]).filter((_id, i) =>
            checks[i].status === 'fulfilled' &&
            (checks[i] as PromiseFulfilledResult<chrome.tabs.Tab>).value.groupId !== -1
          );
          if (toUngroup.length > 0) {
            await chrome.tabs.ungroup(toUngroup);
          }
          // Clear groupId from MRU for all requested tabs
          for (const tabId of tabIds) {
            await updateTab(tabId, { groupId: undefined, groupTitle: undefined, groupColor: undefined });
          }
          broadcastUpdate();
          sendResponse({ success: true });
        } catch (err) {
          sendResponse({ error: (err as Error)?.message || 'Unknown error' });
        }
      })();
      return true;
    }

    if (message.type === 'get-bookmarks') {
      getChromeBookmarks().then((bookmarks) => sendResponse({ bookmarks })).catch(() => sendResponse({ bookmarks: [] }));
      return true;
    }

    if (message.type === 'add-bookmark') {
      const { url, title } = message.payload;
      (async () => {
        try {
          const existing = await chrome.bookmarks.search({ url });
          if (existing.length === 0) {
            await chrome.bookmarks.create({ parentId: '1', title, url });
          }
          sendResponse({ bookmarks: await getChromeBookmarks() });
        } catch { sendResponse({ bookmarks: [] }); }
      })();
      return true;
    }

    if (message.type === 'remove-bookmark') {
      const { url } = message.payload;
      (async () => {
        try {
          const existing = await chrome.bookmarks.search({ url });
          for (const b of existing) await chrome.bookmarks.remove(b.id).catch(() => {});
          sendResponse({ bookmarks: await getChromeBookmarks() });
        } catch { sendResponse({ bookmarks: [] }); }
      })();
      return true;
    }

    if (message.type === 'bookmark-tab') {
      const { url, title, folder } = message.payload as { url: string; title: string; folder?: string };
      (async () => {
        try {
          let parentId = '1'; // Bookmarks Bar by default
          if (folder) {
            // Search for an existing folder with this name
            const results = await chrome.bookmarks.search({ title: folder });
            const existing = results.find((b) => !b.url); // folders have no url
            if (existing) {
              parentId = existing.id;
            } else {
              // Create a new folder under the Bookmarks Bar
              const created = await chrome.bookmarks.create({ parentId: '1', title: folder });
              parentId = created.id;
            }
          }
          const already = await chrome.bookmarks.search({ url });
          if (already.length === 0) {
            await chrome.bookmarks.create({ parentId, title, url });
          }
          sendResponse({ success: true });
        } catch (err) { sendResponse({ error: String(err) }); }
      })();
      return true;
    }

    if (message.type === 'rename-group') {
      const { groupId, title, color } = message.payload as { groupId: number; title?: string; color?: string };
      (async () => {
        try {
          const update: chrome.tabGroups.UpdateProperties = {};
          if (title !== undefined) update.title = title;
          if (color !== undefined) update.color = color as chrome.tabGroups.UpdateProperties['color'];
          await chrome.tabGroups.update(groupId, update);
          // Sync MRU group info for affected tabs
          const list = await getMRUList();
          for (const t of list) {
            if (t.groupId === groupId) {
              if (title !== undefined) t.groupTitle = title;
              if (color !== undefined) t.groupColor = color;
            }
          }
          await setMRUList(list);
          broadcastUpdate();
          sendResponse({ success: true });
        } catch (err) { sendResponse({ error: String(err) }); }
      })();
      return true;
    }

    if (message.type === 'discard-tabs') {
      const { tabIds } = message.payload as { tabIds: number[] };
      (async () => {
        try {
          let discardedCount = 0;
          for (const tabId of tabIds) {
            const result = await chrome.tabs.discard(tabId).catch(() => null);
            if (result) discardedCount++;
          }
          sendResponse({ success: true, discardedCount });
        } catch (err) { sendResponse({ error: String(err) }); }
      })();
      return true;
    }

    if (message.type === 'get-notes') {
      getNotesMap().then((notesMap) => {
        sendResponse({ notes: Object.fromEntries(notesMap) });
      });
      return true;
    }

    if (message.type === 'save-note') {
      const { url, note } = message.payload;
      saveNote(url, note).then(() => sendResponse({ success: true }));
      return true;
    }

    if (message.type === 'delete-note') {
      const { url } = message.payload;
      deleteNote(url).then(() => sendResponse({ success: true }));
      return true;
    }

    if (message.type === 'get-recent') {
      chrome.sessions.getRecentlyClosed({ maxResults: 10 }).then((sessions) => {
        const recentTabs = sessions
          .filter((s) => s.tab)
          .map((s) => ({
            sessionId: s.tab!.sessionId!,
            title: s.tab!.title || 'Untitled',
            url: s.tab!.url || '',
            faviconUrl: s.tab!.favIconUrl || '',
          }));
        sendResponse({ recentTabs });
      });
      return true; // async response
    }

    if (message.type === 'restore-session') {
      const { sessionId } = message.payload;
      chrome.sessions.restore(sessionId).then(() => {
        sendResponse({ success: true });
      }).catch((err) => {
        sendResponse({ error: err?.message || 'Unknown error' });
      });
      return true; // async response
    }

    if (message.type === 'reopen-last-closed') {
      const senderTabId = sender.tab?.id;
      const senderWindowId = sender.tab?.windowId;
      chrome.sessions.getRecentlyClosed({ maxResults: 1 }).then((sessions) => {
        if (sessions.length > 0) {
          const session = sessions[0];
          const sessionId = session.tab?.sessionId ?? session.window?.sessionId;
          if (sessionId) {
            chrome.sessions.restore(sessionId).then((restored) => {
              // Immediately deactivate the restored tab and reactivate the HUD tab
              // in parallel - eliminates the focus-flip flicker when restoring multiple tabs.
              const restoredTabId = restored?.tab?.id;
              const ops: Promise<unknown>[] = [];
              if (restoredTabId) ops.push(chrome.tabs.update(restoredTabId, { active: false }).catch(() => {}));
              if (senderTabId != null) {
                ops.push(chrome.tabs.update(senderTabId, { active: true }).catch(() => {}));
                if (senderWindowId != null) ops.push(chrome.windows.update(senderWindowId, { focused: true }).catch(() => {}));
              }
              return Promise.all(ops);
            }).then(() => sendResponse({ success: true }));
          } else {
            sendResponse({ success: false });
          }
        } else {
          sendResponse({ success: false });
        }
      });
      return true;
    }

    // Move multiple tabs to a new window
    if (message.type === 'move-tabs-to-new-window') {
      const { tabIds } = message.payload as { tabIds: number[] };
      (async () => {
        try {
          if (tabIds.length === 0) { sendResponse({ success: false }); return; }
          const [first, ...rest] = tabIds;
          const win = await chrome.windows.create({ tabId: first });
          if (win.id && rest.length > 0) {
            await chrome.tabs.move(rest, { windowId: win.id, index: -1 });
          }
          broadcastUpdate();
          sendResponse({ success: true });
        } catch {
          sendResponse({ success: false });
        }
      })();
      return true;
    }

    // Move tab to window
    if (message.type === 'move-to-window') {
      const { tabId, windowId } = message.payload;
      (async () => {
        try {
          if (windowId === -1) {
            // Move to new window
            await chrome.windows.create({ tabId });
          } else {
            await chrome.tabs.move(tabId, { windowId, index: -1 });
          }
          broadcastUpdate();
          sendResponse({ success: true });
        } catch (err) {
          sendResponse({ error: (err as Error)?.message || 'Unknown error' });
        }
      })();
      return true;
    }

    // Move several tabs into ONE new window (the single-tab move-to-window with
    // windowId -1 creates a separate window per tab, which is wrong for "move
    // these N tabs to a new window").
    if (message.type === 'move-tabs-to-new-window') {
      const { tabIds } = message.payload as { tabIds: number[] };
      (async () => {
        try {
          const valid = (await Promise.all(
            (tabIds ?? []).map((id) => chrome.tabs.get(id).then(() => id).catch(() => null))
          )).filter((id): id is number => id != null);
          if (valid.length === 0) { sendResponse({ success: false }); return; }
          const win = await chrome.windows.create({ tabId: valid[0] });
          if (win?.id != null && valid.length > 1) {
            await chrome.tabs.move(valid.slice(1), { windowId: win.id, index: -1 });
          }
          broadcastUpdate();
          sendResponse({ success: true });
        } catch (err) {
          sendResponse({ error: (err as Error)?.message || 'Unknown error' });
        }
      })();
      return true;
    }

    if (message.type === 'split-view') {
      const { tabId1, tabId2 } = message.payload;
      (async () => {
        try {
          const currentWin = await chrome.windows.getCurrent();
          const left = currentWin.left ?? 0;
          const top = currentWin.top ?? 0;
          const totalWidth = currentWin.width ?? 1920;
          const height = currentWin.height ?? 1080;
          const half = Math.floor(totalWidth / 2);
          await chrome.windows.create({ tabId: tabId1, left, top, width: half, height, state: 'normal' });
          await chrome.windows.create({ tabId: tabId2, left: left + half, top, width: half, height, state: 'normal' });
          broadcastUpdate();
          sendResponse({ success: true });
        } catch {
          sendResponse({ success: false });
        }
      })();
      return true;
    }

    if (message.type === 'create-workspace') {
      const { name } = message.payload;
      const senderWindowId = sender.tab?.windowId;
      (async () => {
        try {
          // Only capture tabs from the sender's window so group names match exactly.
          // If called from popup (no sender tab), fall back to the last focused window.
          let windowId = senderWindowId;
          if (!windowId) {
            const win = await chrome.windows.getLastFocused({ populate: false }).catch(() => null);
            windowId = win?.id;
          }
          const chromeTabs = await chrome.tabs.query(windowId ? { windowId } : {});
          // Fetch group info for all grouped tabs
          const groupIds = [...new Set(chromeTabs.map((t) => t.groupId).filter((id) => id !== -1))];
          const groupMap = new Map<number, { title: string; color: string }>();
          for (const gid of groupIds) {
            try {
              const group = await chrome.tabGroups.get(gid);
              groupMap.set(gid, { title: group.title ?? '', color: group.color });
            } catch { /* group may not exist */ }
          }
          const tabData = chromeTabs
            .filter((t) => t.url && !t.url.startsWith('chrome://') && !t.url.startsWith('chrome-extension://') && !t.url.startsWith('about:'))
            .map((t) => {
              const group = t.groupId !== -1 ? groupMap.get(t.groupId) : undefined;
              return {
                title: t.title ?? '',
                url: t.url ?? '',
                faviconUrl: t.favIconUrl ?? '',
                ...(group ? { groupTitle: group.title, groupColor: group.color } : {}),
              };
            });
          await saveWorkspace(name, tabData);
          broadcastSpecific({ type: 'workspace-updated' });
          sendResponse({ success: true });
        } catch {
          sendResponse({ success: false });
        }
      })();
      return true;
    }

    if (message.type === 'delete-workspace') {
      const { workspaceId } = message.payload as { workspaceId: string };
      (async () => {
        try {
          await deleteWorkspace(workspaceId);
          broadcastSpecific({ type: 'workspace-updated' });
          sendResponse({ success: true });
        } catch {
          sendResponse({ success: false });
        }
      })();
      return true;
    }

    if (message.type === 'rename-workspace') {
      const { workspaceId, name } = message.payload as { workspaceId: string; name: string };
      (async () => {
        try {
          const result = await renameWorkspace(workspaceId, name);
          broadcastSpecific({ type: 'workspace-updated' });
          sendResponse({ success: !!result });
        } catch {
          sendResponse({ success: false });
        }
      })();
      return true;
    }

    // Overwrite an existing workspace with the current window's tabs.
    if (message.type === 'update-workspace') {
      const { workspaceId } = message.payload as { workspaceId: string };
      const senderWindowId = sender.tab?.windowId;
      (async () => {
        try {
          let windowId = senderWindowId;
          if (!windowId) {
            const win = await chrome.windows.getLastFocused({ populate: false }).catch(() => null);
            windowId = win?.id;
          }
          const chromeTabs = await chrome.tabs.query(windowId ? { windowId } : {});
          const groupIds = [...new Set(chromeTabs.map((t) => t.groupId).filter((id) => id !== -1))];
          const groupMap = new Map<number, { title: string; color: string }>();
          for (const gid of groupIds) {
            try {
              const group = await chrome.tabGroups.get(gid);
              groupMap.set(gid, { title: group.title ?? '', color: group.color });
            } catch { /* group may not exist */ }
          }
          const tabData = chromeTabs
            .filter((t) => t.url && !t.url.startsWith('chrome://') && !t.url.startsWith('chrome-extension://') && !t.url.startsWith('about:'))
            .map((t) => {
              const group = t.groupId !== -1 ? groupMap.get(t.groupId) : undefined;
              return {
                title: t.title ?? '',
                url: t.url ?? '',
                faviconUrl: t.favIconUrl ?? '',
                ...(group ? { groupTitle: group.title, groupColor: group.color } : {}),
              };
            });
          const result = await updateWorkspace(workspaceId, tabData);
          broadcastSpecific({ type: 'workspace-updated' });
          sendResponse({ success: !!result });
        } catch {
          sendResponse({ success: false });
        }
      })();
      return true;
    }

    if (message.type === 'open-urls-in-group') {
      const { urls, title, color } = message.payload;
      (async () => {
        try {
          const createdTabIds: number[] = [];
          for (const url of (urls as string[])) {
            const tab = await chrome.tabs.create({ url, active: false });
            if (tab.id) createdTabIds.push(tab.id);
          }
          if (createdTabIds.length > 0) {
            const groupId = await chrome.tabs.group({ tabIds: createdTabIds });
            await chrome.tabGroups.update(groupId, { title, color: (color || 'blue') as chrome.tabGroups.ColorEnum });
            try {
              const group = await chrome.tabGroups.get(groupId);
              for (const tabId of createdTabIds) {
                await updateTab(tabId, { groupId, groupTitle: group.title || '', groupColor: group.color });
              }
            } catch { /* best effort */ }
          }
          broadcastUpdate();
          sendResponse({ success: true });
        } catch {
          sendResponse({ success: false });
        }
      })();
      return true;
    }

    if (message.type === 'merge-windows') {
      (async () => {
        try {
          const currentWin = await chrome.windows.getCurrent();
          const allWins = await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] });
          for (const win of allWins) {
            if (win.id === currentWin.id) continue;
            const tabs = (win.tabs ?? []).filter((t) => t.id != null);

            // Snapshot group metadata before moving (groups are window-scoped and lost on move)
            const srcGroups = await chrome.tabGroups.query({ windowId: win.id });
            const groupInfoMap = new Map<number, { title: string; color: chrome.tabGroups.ColorEnum }>();
            for (const g of srcGroups) {
              groupInfoMap.set(g.id, { title: g.title ?? '', color: g.color });
            }

            // Snapshot which tabs belong to which group (groupId === -1 means ungrouped)
            const groupedTabIds = new Map<number, number[]>();
            for (const tab of tabs) {
              const gid = tab.groupId ?? -1;
              if (gid !== -1) {
                if (!groupedTabIds.has(gid)) groupedTabIds.set(gid, []);
                groupedTabIds.get(gid)!.push(tab.id!);
              }
            }

            // Move all tabs to current window (they lose group membership here)
            for (const tab of tabs) {
              await chrome.tabs.move(tab.id!, { windowId: currentWin.id!, index: -1 });
            }

            // Re-create each group in the current window with the same title + color
            for (const [oldGroupId, tabIds] of groupedTabIds) {
              const info = groupInfoMap.get(oldGroupId);
              const newGroupId = await chrome.tabs.group({
                tabIds,
                createProperties: { windowId: currentWin.id! },
              });
              if (info) {
                await chrome.tabGroups.update(newGroupId, {
                  title: info.title,
                  color: info.color,
                });
              }
            }
          }
          broadcastUpdate();
          sendResponse({ success: true });
        } catch {
          sendResponse({ success: false });
        }
      })();
      return true;
    }

    if (message.type === 'focus-window') {
      const { windowId } = message.payload;
      chrome.windows.update(windowId, { focused: true }).then(() => sendResponse({ success: true }));
      return true;
    }

    if (message.type === 'get-windows') {
      chrome.windows.getAll({ windowTypes: ['normal'] }).then(async (windows) => {
        const result = await Promise.all(
          windows.map(async (w) => {
            const tabs = await chrome.tabs.query({ windowId: w.id });
            const activeTab = tabs.find((t) => t.active);
            return {
              windowId: w.id!,
              tabCount: tabs.length,
              title: activeTab?.title || `Window ${w.id}`,
              faviconUrl: activeTab?.favIconUrl || '',
            };
          })
        );
        sendResponse({ windows: result });
      });
      return true;
    }

    // Mute/unmute tab
    if (message.type === 'mute-tab') {
      const { tabId, muted } = message.payload;
      chrome.tabs.update(tabId, { muted }).then(() => {
        broadcastUpdate();
        sendResponse({ success: true });
      }).catch((err) => sendResponse({ error: err?.message || 'Unknown error' }));
      return true;
    }

    // Close tabs by domain
    if (message.type === 'close-by-domain') {
      const { domain, excludeTabId } = message.payload;
      (async () => {
        const allTabs = await chrome.tabs.query({});
        const toClose = allTabs.filter((t) => {
          if (t.id === excludeTabId) return false;
          try {
            const host = new URL(t.url || '').hostname.replace('www.', '');
            // Match exact domain OR any subdomain (e.g. "google.com" matches "mail.google.com")
            return host === domain || host.endsWith('.' + domain);
          } catch { return false; }
        });
        await Promise.all(toClose.filter((t) => t.id).map((t) => chrome.tabs.remove(t.id!).catch(() => {})));
        sendResponse({ success: true, count: toClose.length });
      })();
      return true;
    }

    // Sign in/out - chrome.identity is only available in background, not content scripts
    if (message.type === 'sign-in') {
      openAuthWindow()
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ success: false, error: err.message }));
      return true;
    }

    if (message.type === 'sign-out') {
      signOut()
        .then(() => sendResponse({ success: true }))
        .catch(() => sendResponse({ success: false }));
      return true;
    }

    // HUD visibility tracking - so we skip thumbnail captures while HUD is showing
    if (message.type === 'hud-closed') {
      setHudState(false);
      hudHideTime = Date.now(); // start grace period so captures don't catch the fade-out
      sendResponse({ success: true });
      return true;
    }

    // Relay from popup: broadcast workspace changes to all tabs (including the HUD)
    if (message.type === 'workspace-updated') {
      broadcastSpecific({ type: 'workspace-updated' });
      sendResponse({ success: true });
      return true;
    }

    // Workspace restore - open all tabs in a new window and recreate groups
    if (message.type === 'restore-workspace') {
      (async () => {
        try {
          const tabDefs: { url: string; groupTitle?: string; groupColor?: string }[] =
            message.groups || message.urls.map((u: string) => ({ url: u }));

          // Filter invalid URLs FIRST - createdTabIds[i] must align with validDefs[i]
          const validDefs = tabDefs.filter((t) =>
            t.url && !t.url.startsWith('chrome://') && !t.url.startsWith('chrome-extension://') && !t.url.startsWith('about:')
          );
          if (validDefs.length === 0) { sendResponse({ success: false }); return; }
          const urls = validDefs.map((t) => t.url as string);

          // Create window with all tabs atomically
          const newWindow = await chrome.windows.create({ url: urls, focused: true, state: 'maximized' });
          const windowId = newWindow.id!;

          // Query and sort by index - more reliable than newWindow.tabs ordering
          const windowTabs = await chrome.tabs.query({ windowId });
          windowTabs.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
          const createdTabIds = windowTabs.map((t) => t.id);

          // Build group map - store title directly (not embedded in key) to avoid extraction bugs
          const groupMap = new Map<string, { title: string; color: string; tabIds: number[] }>();
          for (let i = 0; i < validDefs.length; i++) {
            const def = validDefs[i];
            const tabId = createdTabIds[i];
            if (def.groupTitle && def.groupColor && tabId) {
              const key = `${def.groupTitle}|||${def.groupColor}`;
              const existing = groupMap.get(key);
              if (existing) existing.tabIds.push(tabId);
              else groupMap.set(key, { title: def.groupTitle, color: def.groupColor, tabIds: [tabId] });
            }
          }

          // Apply all groups in parallel - pure metadata, instant
          await Promise.all([...groupMap.values()].map(async ({ title, color, tabIds }) => {
            const groupId = await chrome.tabs.group({ tabIds, createProperties: { windowId } });
            await chrome.tabGroups.update(groupId, {
              title,
              color: color as chrome.tabGroups.ColorEnum,
            }).catch(() => {});
            await Promise.all(
              tabIds.map((tabId) => updateTab(tabId, { groupId, groupTitle: title, groupColor: color }).catch(() => {}))
            );
          }));

          // Broadcast first so the HUD reflects the new window/tabs immediately,
          // before we spend time discarding in the background.
          broadcastUpdate();

          // Lazy restore (fixed): let each background tab FINISH loading, then
          // discard it. The old bug discarded immediately, which raced the
          // in-flight navigation from chrome.windows.create - the discard landed
          // before the title was parsed and the load finished, leaving tabs as
          // "Untitled" / stuck-loading. Waiting for status 'complete' means the
          // title is captured and the page is clean before we unload it; the
          // discarded tab keeps its title and reloads when the user clicks it.
          // The active first tab stays loaded. 8s per-tab timeout guards against
          // pages that never finish. Awaited so the service worker stays alive
          // through the discards.
          const backgroundIds = createdTabIds.slice(1).filter((id): id is number => id != null);
          await Promise.all(backgroundIds.map(async (id) => {
            const current = await chrome.tabs.get(id).catch(() => null);
            if (!current) return;
            if (current.status !== 'complete') {
              await new Promise<void>((resolve) => {
                const onUpdated = (tabId: number, change: chrome.tabs.TabChangeInfo) => {
                  if (tabId !== id || change.status !== 'complete') return;
                  cleanup();
                  resolve();
                };
                const cleanup = () => {
                  chrome.tabs.onUpdated.removeListener(onUpdated);
                  clearTimeout(timer);
                };
                const timer = setTimeout(() => { cleanup(); resolve(); }, 8000);
                chrome.tabs.onUpdated.addListener(onUpdated);
              });
            }
            await chrome.tabs.discard(id).catch(() => {});
          }));
        } catch { /* ignore */ }
        sendResponse({ success: true });
      })();
      return true;
    }

    // Return all cached tab thumbnails. Captures happen BEFORE the HUD opens
    // (in the toggle handler) so the cache is already fresh here.
    if (message.type === 'get-all-thumbnails') {
      sendResponse({
        thumbnails: Object.fromEntries(tabThumbnails),
        ogImages: Object.fromEntries(tabOgImages),
      });
    }

    // Optional `notifications` permission management. The HUD runs as a content
    // script, where chrome.permissions is NOT available — so the Settings toggle
    // proxies through here. The user's click transfers transient activation
    // across sendMessage, which lets the service worker call permissions.request.
    if (message.type === 'notifications-permission') {
      (async () => {
        const action: string = message.payload?.action;
        try {
          if (action === 'check') {
            const granted = await chrome.permissions.contains({ permissions: ['notifications'] });
            sendResponse({ granted });
          } else if (action === 'request') {
            const granted = await chrome.permissions.request({ permissions: ['notifications'] });
            sendResponse({ granted });
          } else if (action === 'remove') {
            await chrome.permissions.remove({ permissions: ['notifications'] });
            sendResponse({ granted: false });
          } else {
            sendResponse({ granted: false, error: 'unknown action' });
          }
        } catch (e) {
          // e.g. gesture didn't transfer — report un-granted rather than breaking the toggle
          sendResponse({ granted: false, error: String(e) });
        }
      })();
      return true;
    }

    // Fetch og:image fallback previews for the given tabIds (or all tabs if omitted)
    if (message.type === 'fetch-og-images') {
      (async () => {
        const tabIds: number[] = Array.isArray(message.payload?.tabIds)
          ? message.payload.tabIds
          : (await chrome.tabs.query({})).map((t) => t.id!).filter(Boolean);
        const newOg = await fetchOgImagesForTabs(tabIds);
        sendResponse({ ogImages: newOg });
        if (hudVisible && hudTabId && Object.keys(newOg).length > 0) {
          chrome.tabs.sendMessage(hudTabId, {
            type: 'og-images-updated',
            ogImages: Object.fromEntries(tabOgImages),
          }).catch(() => {});
        }
      })();
      return true;
    }

    // Extract meta descriptions + og:description + h1 from specific tabs
    if (message.type === 'get-tab-descriptions') {
      const tabIds: number[] = message.payload?.tabIds ?? [];
      (async () => {
        const descriptions: Record<number, string> = {};
        await Promise.all(tabIds.map(async (tabId) => {
          try {
            const results = await chrome.scripting.executeScript({
              target: { tabId },
              func: () => {
                const meta = document.querySelector('meta[name="description"]') as HTMLMetaElement | null;
                const og = document.querySelector('meta[property="og:description"]') as HTMLMetaElement | null;
                const h1 = document.querySelector('h1');
                const parts: string[] = [];
                if (meta?.content) parts.push(meta.content.slice(0, 200));
                else if (og?.content) parts.push(og.content.slice(0, 200));
                if (h1?.textContent) parts.push(h1.textContent.trim().slice(0, 100));
                return parts.join(' | ');
              },
            });
            const text = results?.[0]?.result;
            if (text) descriptions[tabId] = text;
          } catch { /* tab can't be scripted (chrome://, etc.) */ }
        }));
        sendResponse({ descriptions });
      })();
      return true;
    }

    // Quick-switch: toggle between last two tabs
    if (message.type === 'quick-switch') {
      getMRUList().then((tabs) => {
        // Find the second tab in MRU (index 1 = previous tab)
        const prev = tabs[1];
        if (prev) {
          chrome.tabs.update(prev.tabId, { active: true }).catch(() => {});
          chrome.windows.update(prev.windowId, { focused: true }).catch(() => {});
        }
        sendResponse({ success: !!prev });
      });
      return true;
    }

    // AI tab agent - calls Groq API and returns structured actions
    if (message.type === 'ai-agent') {
      (async () => {
        try {
          const settings = await getSettings();
          const apiKey = settings.groqApiKey;
          if (!apiKey) {
            sendResponse({ error: 'no-key' });
            return;
          }
          const cfg = getAIConfig(apiKey);

          const { query, tabs, windows, signedIn } = message.payload as {
            query: string;
            tabs: Array<{ tabId: number; windowId: number; title: string; url: string; groupId?: number; groupTitle?: string; groupColor?: string; isPinned?: boolean; isMuted?: boolean; isAudible?: boolean; isActive?: boolean }>;
            windows?: Array<{ windowId: number; tabCount: number; activeTabTitle?: string }>;
            signedIn?: boolean;
          };

          // Build enriched tab list string
          const tabListString = tabs.map((t) => {
            const domain = (() => { try { return new URL(t.url).hostname.replace('www.', ''); } catch { return t.url; } })();
            const group  = t.groupId ? ` [group:${t.groupId}:"${t.groupTitle ?? ''}"]` : '';
            const flags  = [
              t.isActive  ? '[active]'  : '',
              t.isPinned  ? '[pinned]'  : '',
              t.isMuted   ? '[muted]'   : '',
              t.isAudible ? '[audible]' : '',
            ].filter(Boolean).join(' ');
            return `[${t.tabId}] "${t.title}" (${domain}) [win:${t.windowId}]${group}${flags ? ' ' + flags : ''}`;
          }).join('\n');

          // Build group list (for rename-group - AI needs groupIds)
          const groupMap = new Map<number, { title: string; color: string; count: number }>();
          for (const t of tabs) {
            if (t.groupId) {
              const g = groupMap.get(t.groupId);
              if (g) g.count++;
              else groupMap.set(t.groupId, { title: t.groupTitle ?? '', color: t.groupColor ?? '', count: 1 });
            }
          }
          const groupListString = groupMap.size > 0
            ? '\n\nTab groups: ' + [...groupMap.entries()].map(([id, g]) => `[groupId:${id}] "${g.title}" (${g.color}, ${g.count} tabs)`).join(', ')
            : '';

          // Build window list
          const windowListString = windows && windows.length > 0
            ? '\n\nWindows: ' + windows.map((w) => `[win:${w.windowId}] (${w.tabCount} tabs${w.activeTabTitle ? `, active: "${w.activeTabTitle}"` : ''})`).join(', ')
            : '';

          // Build saved-workspace list (for update/delete by exact id)
          const savedWorkspaces = await getWorkspaces().catch(() => []);
          const workspaceListString = savedWorkspaces.length > 0
            ? '\n\nSaved workspaces: ' + savedWorkspaces.map((w) => `[workspaceId:${w.id}] "${w.name}"`).join(', ')
            : '';
          // Workspaces require a signed-in account. If the user isn't signed in,
          // the agent must refuse workspace actions and tell them to sign in.
          const workspaceAuthNote = signedIn === false
            ? '\n\nNOTE: The user is NOT signed in. Workspaces require an account. If they ask to create, update, or delete a workspace, do NOT emit any workspace action - return an empty actions array and set message to "Sign in to use workspaces."'
            : '';

          const baseSystemPrompt = `You are a browser tab manager AI. The user has these open browser tabs:\n${tabListString}${groupListString}${windowListString}${workspaceListString}${workspaceAuthNote}\n\nRespond ONLY with a JSON object with this exact structure: {"message": "short friendly confirmation max 15 words", "actions": [...]}\n\nAvailable action types:\n- {"type":"group-tabs","tabIds":[number],"title":"string","color":"blue|cyan|green|yellow|orange|red|pink|purple|grey"} // groups EXISTING tabs\n- {"type":"open-urls-in-group","urls":["string"],"title":"string","color":"blue|cyan|green|yellow|orange|red|pink|purple|grey"} // opens NEW URLs and groups them\n- {"type":"close-tab","tabId":number}\n- {"type":"close-tabs","tabIds":[number]} // closes exactly these tabs\n- {"type":"keep-tabs","tabIds":[number]} // KEEPS only these tabs and closes EVERY other tab in the window (pinned tabs are always kept). Use this for "keep X, close the rest" - list only what to KEEP.\n- {"type":"close-by-domain","domain":"string","keepTabId":number|null} // closes all tabs from a domain; set keepTabId to spare one\n- {"type":"open-url","url":"string"} // opens a single new tab\n- {"type":"pin-tab","tabId":number,"pinned":boolean}\n- {"type":"mute-tab","tabId":number,"muted":boolean}\n- {"type":"bookmark-tab","tabId":number,"folder":"string (optional)"}\n- {"type":"duplicate-tab","tabId":number}\n- {"type":"switch-tab","tabId":number}\n- {"type":"move-to-new-window","tabId":number} // moves ONE tab to a new window\n- {"type":"move-tabs-to-new-window","tabIds":[number]} // moves SEVERAL tabs into ONE new window - use this whenever moving 2+ tabs\n- {"type":"reload-tab","tabId":number}\n- {"type":"ungroup-tabs","tabIds":[number]}\n- {"type":"rename-group","groupId":number,"title":"string (optional)","color":"blue|cyan|green|yellow|orange|red|pink|purple|grey (optional)"} // use exact groupId from the group list above\n- {"type":"split-view","tabId1":number,"tabId2":number}\n- {"type":"merge-windows"}\n- {"type":"focus-window","windowId":number} // bring a window to front; use exact windowId from the window list above\n- {"type":"discard-tabs","tabIds":[number]} // suspend/hibernate tabs to free memory without closing them\n- {"type":"reopen-last-closed"}\n- {"type":"create-workspace","name":"string"} // saves the current window as a NEW workspace\n- {"type":"update-workspace","workspaceId":"string"} // overwrites an EXISTING workspace's tabs with the current tabs; use the exact workspaceId from the saved-workspace list\n- {"type":"rename-workspace","workspaceId":"string","name":"string"} // renames an existing workspace; use the exact workspaceId from the saved-workspace list\n- {"type":"delete-workspace","workspaceId":"string"} // deletes an existing workspace by its exact workspaceId\n\nINTERPRETATION:\n- If the user says "group my tabs", "group everything", or just "group" (with no specific tabs named), treat it identically to "organize my tabs": cluster the open tabs into MULTIPLE themed groups by domain, project, or topic. Each group should have 2+ related tabs. Do not put all tabs in one single group.\n- Prefer more specific groups over fewer broad ones. If two distinct topics could each form their own group of 2+ tabs (e.g. "React Docs" and "YouTube"), keep them SEPARATE - never merge two distinct topics into one combined group. A single group's tabs must share ONE coherent purpose, not two.\n- Be INCLUSIVE within each group: include EVERY ungrouped tab that clearly fits a proposed group's theme. Tabs do not need identical titles - similar pages on the same topic, multiple pages from the same domain, or pages serving the same workflow all belong together. After proposing groups, scan remaining tabs once more and add any that fit one of your proposed groups. Only leave a tab out when no group's theme genuinely fits.\n- Only group into a single group when the user names specific tabs ("group these reddit tabs") or a specific theme ("group all my AI tabs").\n- KEEP / CLOSE THE REST: when the user wants to keep some tabs and close everything else (e.g. "keep my GitHub tabs and close the rest", "close all tabs except YouTube and Gmail", "delete every tab but my docs"): STEP 1 - build the KEPT set GENEROUSLY: include EVERY tab that fits the user's keep criteria by domain, topic, brand, or theme, not just the obvious ones (e.g. "keep GitHub" keeps github.com, gist.github.com, a "Pull Request" tab, raw.githubusercontent.com; "keep my research" keeps every tab on that topic). STEP 2 - emit ONE keep-tabs action whose tabIds are the KEPT tab ids ONLY. The app automatically closes every other tab (pinned tabs are always kept), so you list ONLY what to KEEP and never enumerate what to close. Include EVERY kept tab id - any tab you omit WILL be closed, so when unsure whether a tab fits the kept set, INCLUDE it (closing is destructive and irreversible). Do NOT use close-tabs for keep-the-rest requests; use keep-tabs.\n\nIMPORTANT RULES:\n1. When user asks to open NEW URLs and group them, use open-urls-in-group (NOT open-url + group-tabs).\n2. Use group-tabs only to group tabs that already exist in the tab list above.\n3. Workspaces: use create-workspace to save the current tabs as a NEW workspace. To overwrite an EXISTING workspace's tabs use update-workspace; to RENAME one use rename-workspace with the new name; to remove one use delete-workspace. All of these (except create) take the exact workspaceId from the saved-workspace list. When the user names a workspace ("rename my Morning workspace to Daily", "delete Research"), match it to the closest entry in the saved-workspace list and use that id.\n4. Use discard-tabs (NOT close-tabs) when user asks to free memory, suspend, or hibernate tabs.\n5. Use rename-group with the exact groupId from the group list. Include title and/or color as needed.\n6. Use focus-window with the exact windowId from the window list. To move 2+ tabs into one new window use move-tabs-to-new-window with all their tabIds (never emit multiple move-to-new-window actions - that scatters them into separate windows).\n7. Use close-by-domain for "close all [site] tabs" requests.\n8. Use exact tabIds from the tab list. Add https:// to URLs if missing.\n9. Return empty actions array ONLY if the request is about existing tabs and nothing to do. NEVER return empty actions if user asks to open, find, navigate to, or search for something.\n10. ACTION ORDER IS CRITICAL - always sequence actions in this order: (1) close/remove actions first (close-tab, close-tabs, close-by-domain), (2) organize actions second (group-tabs, ungroup-tabs, rename-group, pin-tab, mute-tab, move-to-new-window, discard-tabs), (3) create-workspace LAST. Never put create-workspace before group-tabs - the workspace must capture the final organized state.\n11. For close-by-domain, use the root domain only (e.g. "google.com" closes google.com, mail.google.com, drive.google.com, docs.google.com etc). Never use subdomains as the domain value.\n12. COMPLETENESS - act on ALL matching tabs, never a subset. For any bulk request ("close all X", "keep only Y and close the rest", "mute everything", "move all my docs to a new window"), scan the ENTIRE tab list above and include every matching tab id. For "keep X / close the rest" use keep-tabs and list EVERY kept tab id (the app closes the rest). For other bulk requests ("close all X", "mute everything", "move all my docs to a new window"), scan the ENTIRE tab list and include every matching tab id - do not stop after a few.`;

          const urlRules = `\n\nURL CONSTRUCTION RULES (critical - must follow exactly):\n10. ALWAYS open something when the user asks to find/open/navigate/search. Never refuse by returning empty actions. URL-encode all queries: spaces→+, apostrophe→%27, &→%26, #→%23. Never include raw spaces in URLs.\n\nVIDEO & STREAMING:\n- YouTube video/search: https://www.youtube.com/results?search_query=query+here\n- YouTube channel (known handle): https://www.youtube.com/@Handle - e.g. MrBeast→@MrBeast, Veritasium→@veritasium, Linus Tech Tips→@LinusTechTips\n- YouTube channel (unknown handle): https://www.youtube.com/results?search_query=Channel+Name+channel\n- YouTube playlist search: https://www.youtube.com/results?search_query=query&sp=EgIQAw%3D%3D\n- Twitch streamer: https://www.twitch.tv/streamername (lowercase, no spaces)\n- Netflix search: https://www.netflix.com/search?q=show+name\n- Prime Video search: https://www.amazon.com/s?k=query&i=instant-video\n- Disney+ search: https://www.disneyplus.com/search/query\n- Crunchyroll search: https://www.crunchyroll.com/search?q=query\n\nMUSIC:\n- Spotify search (songs/artists/albums): https://open.spotify.com/search/query+here\n- Spotify specific artist (known): https://open.spotify.com/search/Artist+Name/artists\n- SoundCloud search: https://soundcloud.com/search?q=query\n- Apple Music search: https://music.apple.com/search?term=query\n\nLOCAL & MAPS:\n- ANY local business, restaurant, place, or "near me" / "nearby" / "in [city]" query: ALWAYS use Google Maps with ?q= format (NEVER use path-style maps/search/... - it 404s)\n  Format: https://www.google.com/maps/search/?q=query+words+here\n  Examples: "sushi near me" → https://www.google.com/maps/search/?q=sushi+near+me\n           "fine dining near University of Waterloo" → https://www.google.com/maps/search/?q=fine+dining+near+University+of+Waterloo\n           "Starbucks in Toronto" → https://www.google.com/maps/search/?q=Starbucks+Toronto\n- Directions: https://www.google.com/maps/dir/?api=1&origin=From&destination=To\n- Yelp local search: https://www.yelp.com/search?find_desc=query&find_loc=city\n\nSHOPPING:\n- Amazon product search: https://www.amazon.com/s?k=product+name\n- eBay search: https://www.ebay.com/sch/i.html?_nkw=query\n- Etsy search: https://www.etsy.com/search?q=query\n- Best Buy search: https://www.bestbuy.com/site/searchpage.jsp?st=query\n\nSOCIAL MEDIA:\n- Twitter/X profile (known username): https://x.com/username | search: https://x.com/search?q=query\n- Instagram profile (known handle): https://www.instagram.com/handle/ | search: https://www.instagram.com/explore/tags/query/\n- TikTok profile (known handle): https://www.tiktok.com/@handle | search: https://www.tiktok.com/search?q=query\n- LinkedIn person/company: https://www.linkedin.com/search/results/all/?keywords=name\n- Reddit subreddit: https://www.reddit.com/r/subredditname/ | search: https://www.reddit.com/search/?q=query\n\nFINANCE & STOCKS:\n- Stock price (ticker known): https://finance.yahoo.com/quote/TICKER - e.g. Apple→AAPL, Tesla→TSLA, Google→GOOGL\n- Crypto price: https://www.coingecko.com/en/search?query=coin+name - e.g. Bitcoin, Ethereum, Solana\n- General finance search: https://finance.yahoo.com/lookup?s=query\n\nNEWS & MEDIA:\n- Google News topic: https://news.google.com/search?q=topic\n- BBC search: https://www.bbc.com/search?q=topic\n- CNN search: https://www.cnn.com/search?q=topic\n- Reuters search: https://www.reuters.com/search/news?blob=topic\n- NYT search: https://www.nytimes.com/search?query=topic\n\nWEATHER:\n- Weather for any city: https://www.google.com/search?q=weather+in+City+Name\n- e.g. "weather in Tokyo" → https://www.google.com/search?q=weather+in+Tokyo\n\nSPORTS:\n- Live scores / schedule: https://www.google.com/search?q=sport+or+team+name+scores\n- ESPN team/player: https://www.espn.com/search/results?q=query\n- NBA: https://www.nba.com/games | NFL: https://www.nfl.com/scores/ | Premier League: https://www.premierleague.com/\n\nENTERTAINMENT:\n- Movie/show info: https://www.imdb.com/find?q=title+name\n- Rotten Tomatoes: https://www.rottentomatoes.com/search?search=query\n- Game on Steam: https://store.steampowered.com/search/?term=game+name\n- Metacritic: https://www.metacritic.com/search/query/\n\nTRAVEL:\n- Flights: https://www.google.com/flights?q=flights+from+Origin+to+Destination\n- Hotels: https://www.booking.com/search.html?ss=city+name\n- Airbnb: https://www.airbnb.com/s/City--Country/homes\n\nJOBS:\n- LinkedIn jobs: https://www.linkedin.com/jobs/search/?keywords=job+title&location=city\n- Indeed: https://www.indeed.com/jobs?q=job+title&l=location\n\nEVENTS & TICKETS:\n- Ticketmaster: https://www.ticketmaster.com/search?q=event+name\n- StubHub: https://www.stubhub.com/find/s/?q=event\n- Eventbrite: https://www.eventbrite.com/d/online/event+name/\n\nDEVELOPER / TECH:\n- GitHub repo (known): https://github.com/owner/repo | search: https://github.com/search?q=query\n- npm package: https://www.npmjs.com/package/name\n- PyPI package: https://pypi.org/project/name/\n- MDN docs: https://developer.mozilla.org/en-US/search?q=query\n- Stack Overflow: https://stackoverflow.com/search?q=query\n- Docker Hub: https://hub.docker.com/search?q=query\n- Official docs: react.dev, docs.python.org, vuejs.org, angular.io, docs.rs, go.dev/doc\n\nACADEMIC:\n- Google Scholar: https://scholar.google.com/scholar?q=topic\n- arXiv: https://arxiv.org/search/?query=topic&searchtype=all\n- PubMed: https://pubmed.ncbi.nlm.nih.gov/?term=query\n\nFOOD & RECIPES:\n- Allrecipes: https://www.allrecipes.com/search?q=recipe+name\n- Google recipe search: https://www.google.com/search?q=recipe+name+recipe\n\nPODCASTS:\n- Spotify podcast search: https://open.spotify.com/search/podcast+name/podcasts\n- Apple Podcasts: https://podcasts.apple.com/search?term=podcast+name\n\nIMAGES:\n- Google Images: https://www.google.com/search?q=query&tbm=isch\n- Unsplash: https://unsplash.com/s/photos/query\n\nWIKIPEDIA: https://en.wikipedia.org/wiki/Topic_Name (capitalize words, spaces→_)\n\nFALLBACK (last resort only - prefer platform-native search above): https://www.google.com/search?q=query\nOnly use Google search when none of the above categories apply AND you cannot determine a platform-native URL. Always prefer opening the right platform over generic Google.`;

          // Token efficiency: the URL-construction block is ~2k tokens and only
          // matters for open/find/search/navigate requests. Omit it for pure
          // tab-management commands (organize/group/close/keep/move/etc.).
          const tabMgmtOnly =
            /\b(organi[sz]e|group|ungroup|close|keep|delete|remove|pin|unpin|mute|unmute|move|merge|split|suspend|discard|hibernate|bookmark|rename|recolou?r|workspace|duplicate|dedupe|tidy|clean)\b/i.test(query)
            && !/\b(open|find|search|play|watch|navigate|visit|results|weather|stock|scores|directions|recipe|news|go to|look up|show me|pull up|get me)\b/i.test(query);
          const systemPrompt = baseSystemPrompt + (tabMgmtOnly ? '' : urlRules);

          const requestBody = {
            model: cfg.model,
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: query },
            ],
            response_format: { type: 'json_object' },
            temperature: 0.1,
            max_tokens: 3000,
            ...(cfg.extraParams ?? {}),
          };

          const res = await fetch(
            cfg.chatUrl,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${apiKey}`,
              },
              body: JSON.stringify(requestBody),
            }
          );

          if (!res.ok) {
            const errText = await res.text().catch(() => '');
            const friendlyError = parseGroqError(errText, res.status, res.headers);
            sendResponse({ error: friendlyError });
            return;
          }

          const data = await res.json();
          if (data.usage) addGroqUsage(data.usage);
          const text = data?.choices?.[0]?.message?.content;
          if (!text) {
            sendResponse({ error: 'empty-response' });
            return;
          }

          const parsed = JSON.parse(text);
          sendResponse({ success: true, message: parsed.message, actions: parsed.actions ?? [], usage: { ...groqUsageData } });
        } catch (err) {
          sendResponse({ error: String(err) });
        }
      })();
      return true;
    }

    // Validate a Groq API key with a minimal GET /models request (no token cost).
    if (message.type === 'validate-groq-key') {
      (async () => {
        const key = String(message.payload?.key ?? '').trim();
        if (!key) { sendResponse({ valid: false, error: 'Key is empty' }); return; }
        if (!key.startsWith('gsk_') && !key.startsWith('csk-')) {
          sendResponse({ valid: false, error: 'Cerebras keys start with "csk-"' });
          return;
        }
        const cfg = getAIConfig(key);
        try {
          const res = await fetch(cfg.modelsUrl, {
            headers: { 'Authorization': `Bearer ${key}` },
          });
          if (res.ok) {
            sendResponse({ valid: true });
          } else if (res.status === 401 || res.status === 403) {
            sendResponse({ valid: false, error: 'Key was rejected' });
          } else {
            sendResponse({ valid: false, error: `Provider returned ${res.status}` });
          }
        } catch {
          sendResponse({ valid: false, error: 'Network error - check your connection' });
        }
      })();
      return true;
    }

    // AI refinement of the heuristic's group suggestions: merge near-duplicate
    // pills, drop redundant ones, optionally attach orphan tabs that clearly fit
    // a pill. Token-efficient: small focused prompt, session-cached by tab set
    // so it only fires on the first HUD open and when new tabs appear.
    if (message.type === 'refine-group-suggestions') {
      (async () => {
        try {
          const settings = await getSettings();
          const apiKey = settings.groqApiKey;
          const pills: Array<{ label: string; tabIds: number[] }> = message.payload?.pills ?? [];
          const orphans: Array<{ tabId: number; title: string; domain: string }> = message.payload?.orphans ?? [];
          if (!apiKey || pills.length === 0) { sendResponse({ refined: null }); return; }

          const incomingIds = [
            ...pills.flatMap((p) => p.tabIds),
            ...orphans.map((o) => o.tabId),
          ];

          // Session cache (token efficiency): reuse refined pills until a new tab id appears.
          const CACHE_KEY = 'tabflow_ai_refine_cache';
          let cache: { tabIds: number[]; refined: Array<{ label: string; tabIds: number[] }> } | undefined;
          try {
            const r = await chrome.storage.session.get(CACHE_KEY);
            cache = r[CACHE_KEY];
          } catch { cache = undefined; }
          if (cache) {
            const known = new Set(cache.tabIds);
            const hasNewTab = incomingIds.some((id) => !known.has(id));
            if (!hasNewTab) {
              const stillUngrouped = new Set(incomingIds);
              const reusable = cache.refined
                .map((g) => ({ label: g.label, tabIds: g.tabIds.filter((id) => stillUngrouped.has(id)) }))
                .filter((g) => g.tabIds.length >= 2);
              sendResponse({ refined: reusable });
              return;
            }
          }

          // Compact prompt: pill labels only (no inner tab titles) + orphan titles.
          // Saves tokens versus listing every grouped tab.
          const pillLines = pills.map((p, i) => `${i + 1}: "${p.label}" (${p.tabIds.length} tabs)`).join('\n');
          const orphanLines = orphans.slice(0, 20)
            .map((o) => `[${o.tabId}] "${o.title}" (${o.domain})`).join('\n');

          const systemPrompt =
            'You refine a heuristic algorithm\'s tab-grouping output. You will be given a list of PILLS (proposed groups with labels) and a list of ORPHANS (ungrouped tabs not in any pill). Your job is narrow:\n' +
            '1) MERGE: if two pills clearly refer to the same theme (e.g. "Docs" + "Documentation", "Video" + "Videos"), merge them.\n' +
            '2) DROP: if a pill is redundant with another, or has a poor/overly-generic label, drop it.\n' +
            '3) ATTACH: if an orphan tab clearly fits a pill\'s theme based on its title/domain, attach it to that pill.\n' +
            'Do NOT invent new pills. Do NOT move tabs between pills. Do NOT rename pills. Only merge, drop, or attach orphans. If the pills already look fine, return empty edits.\n' +
            'Output JSON only: {"merges": [{"keepIdx": 1, "absorbIdx": [3]}], "drops": [4], "addOrphans": [{"pillIdx": 1, "tabIds": [12, 34]}]}. idx values are the 1-based numbers from the PILLS list. tabIds in addOrphans are real IDs from the ORPHANS list.';
          const userMsg = `PILLS:\n${pillLines || '(none)'}\n\nORPHANS:\n${orphanLines || '(none)'}`;

          const cfg = getAIConfig(apiKey);
          const res = await fetch(cfg.chatUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
            body: JSON.stringify({
              model: cfg.model,
              messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userMsg },
              ],
              response_format: { type: 'json_object' },
              temperature: 0.1,
              max_tokens: 1024,
              ...(cfg.extraParams ?? {}),
            }),
          });

          if (!res.ok) { sendResponse({ refined: null }); return; }
          const data = await res.json();
          if (data.usage) addGroqUsage(data.usage);
          const text = data?.choices?.[0]?.message?.content;
          if (!text) { sendResponse({ refined: null }); return; }
          let edits: {
            merges?: Array<{ keepIdx: number; absorbIdx: number[] }>;
            drops?: number[];
            addOrphans?: Array<{ pillIdx: number; tabIds: number[] }>;
          };
          try { edits = JSON.parse(text); } catch { sendResponse({ refined: null }); return; }

          // Apply edits deterministically. Order: attach orphans -> merge -> drop.
          const orphanIdSet = new Set(orphans.map((o) => o.tabId));
          const working = pills.map((p) => ({ label: p.label, tabIds: [...p.tabIds] }));
          const removed = new Set<number>(); // 0-based indices

          for (const add of edits.addOrphans ?? []) {
            const pi = (Number(add.pillIdx) | 0) - 1;
            if (pi < 0 || pi >= working.length) continue;
            for (const tid of add.tabIds ?? []) {
              const n = Number(tid);
              if (orphanIdSet.has(n) && !working[pi].tabIds.includes(n)) {
                working[pi].tabIds.push(n);
              }
            }
          }
          for (const merge of edits.merges ?? []) {
            const ki = (Number(merge.keepIdx) | 0) - 1;
            if (ki < 0 || ki >= working.length || removed.has(ki)) continue;
            for (const ai of merge.absorbIdx ?? []) {
              const idx = (Number(ai) | 0) - 1;
              if (idx < 0 || idx >= working.length || idx === ki || removed.has(idx)) continue;
              for (const tid of working[idx].tabIds) {
                if (!working[ki].tabIds.includes(tid)) working[ki].tabIds.push(tid);
              }
              removed.add(idx);
            }
          }
          for (const d of edits.drops ?? []) {
            const idx = (Number(d) | 0) - 1;
            if (idx >= 0 && idx < working.length) removed.add(idx);
          }

          const refined = working
            .filter((_, i) => !removed.has(i))
            .filter((p) => p.tabIds.length >= 2);

          try {
            await chrome.storage.session.set({ [CACHE_KEY]: { tabIds: incomingIds, refined } });
          } catch { /* session storage unavailable - skip caching */ }
          sendResponse({ refined });
        } catch {
          sendResponse({ refined: null });
        }
      })();
      return true;
    }

    // AI group suggestions - calls Groq to suggest meaningful tab groups
    if (message.type === 'get-group-suggestions') {
      (async () => {
        try {
          const settings = await getSettings();
          const apiKey = settings.groqApiKey;
          if (!apiKey) {
            console.log('[tabflow] get-group-suggestions: no key, returning empty');
            sendResponse({ suggestions: [] });
            return;
          }
          const cfg = getAIConfig(apiKey);
          console.log('[tabflow] get-group-suggestions: provider', cfg.chatUrl.includes('cerebras') ? 'cerebras' : 'groq', 'model', cfg.model);
          // Fetch the FULL live tab context (grouped + ungrouped) so we feed the AI
          // the same rich input the "organize my tabs" agent gets - real tab IDs,
          // window IDs, group flags, and activity flags. This is the missing
          // signal that made the old suggestions weaker than the agent.
          const chromeTabs = await chrome.tabs.query({});
          const chromeWindows = await chrome.windows.getAll({ windowTypes: ['normal'] }).catch(() => [] as chrome.windows.Window[]);
          const groupIds = [...new Set(chromeTabs.map((t) => t.groupId).filter((g) => g !== undefined && g !== -1))] as number[];
          const groupInfoMap = new Map<number, { title: string; color: string }>();
          if (groupIds.length > 0) {
            const results = await Promise.allSettled(groupIds.map((gid) => chrome.tabGroups.get(gid)));
            results.forEach((r, i) => {
              if (r.status === 'fulfilled') {
                groupInfoMap.set(groupIds[i], { title: r.value.title || '', color: r.value.color });
              }
            });
          }
          const ungroupedSet = new Set(
            chromeTabs.filter((t) => t.id != null && (t.groupId === undefined || t.groupId === -1)).map((t) => t.id!)
          );
          if (ungroupedSet.size < 2) { sendResponse({ suggestions: [] }); return; }

          const incomingIds = chromeTabs.map((t) => t.id!).filter((id) => id != null);

          // Token-efficiency cache (persists across HUD opens via session storage):
          // only spend Groq tokens the first time we see this tab set and whenever
          // the user opens a NEW tab. Re-opens with the same / subset reuse the
          // cached groups; failures are non-fatal.
          let cache: { tabIds: number[]; suggestions: Array<{ label: string; tabIds: number[] }> } | undefined;
          try {
            const cacheRes = await chrome.storage.session.get('tabflow_ai_group_cache');
            cache = cacheRes.tabflow_ai_group_cache;
          } catch { cache = undefined; }
          // An empty cached result was poisoning subsequent calls (cache hit kept
          // returning [] forever instead of re-firing the AI). Treat empty as miss.
          if (cache && (!Array.isArray(cache.suggestions) || cache.suggestions.length === 0)) {
            cache = undefined;
          }
          if (cache) {
            const known = new Set(cache.tabIds);
            const hasNewTab = incomingIds.some((id) => !known.has(id));
            if (!hasNewTab) {
              const reusable = cache.suggestions
                .map((g) => ({ label: g.label, tabIds: g.tabIds.filter((id) => ungroupedSet.has(id)) }))
                .filter((g) => g.tabIds.length >= 2);
              if (reusable.length > 0) {
                console.log('[tabflow] get-group-suggestions: cache hit,', reusable.length, 'groups');
                sendResponse({ suggestions: reusable });
                return;
              }
              // Filtered cache is empty - treat as miss and re-fire.
            }
          }

          // Mirror the "organize my tabs" agent's tab-list format: real tab IDs,
          // domain, window, group attribution, and activity flags.
          const tabListString = chromeTabs.map((t) => {
            const domain = (() => { try { return new URL(t.url || '').hostname.replace('www.', ''); } catch { return t.url || ''; } })();
            const gid = t.groupId !== undefined && t.groupId !== -1 ? t.groupId : null;
            const ginfo = gid != null ? groupInfoMap.get(gid) : undefined;
            const group = gid != null ? ` [group:${gid}:"${ginfo?.title ?? ''}"]` : '';
            const flags = [
              t.active ? '[active]' : '',
              t.pinned ? '[pinned]' : '',
              t.mutedInfo?.muted ? '[muted]' : '',
              t.audible ? '[audible]' : '',
            ].filter(Boolean).join(' ');
            return `[${t.id}] "${t.title ?? ''}" (${domain}) [win:${t.windowId}]${group}${flags ? ' ' + flags : ''}`;
          }).join('\n');

          const groupListString = groupInfoMap.size > 0
            ? '\n\nTab groups: ' + [...groupInfoMap.entries()].map(([id, g]) => {
                const count = chromeTabs.filter((t) => t.groupId === id).length;
                return `[groupId:${id}] "${g.title}" (${g.color}, ${count} tabs)`;
              }).join(', ')
            : '';
          const windowListString = chromeWindows.length > 0
            ? '\n\nWindows: ' + chromeWindows.map((w) => `[win:${w.id}] (${chromeTabs.filter((t) => t.windowId === w.id).length} tabs)`).join(', ')
            : '';

          // Organize from scratch - do NOT seed the heuristic's groups into the
          // prompt. Seeding made the model echo the heuristic verbatim (no visible
          // difference). The heuristic still guarantees coverage via the HUD-side
          // merge (it fills gaps the AI leaves) and as the no-key/error fallback.
          const systemPrompt =
            `You are a browser tab manager AI. The user has these open browser tabs:\n${tabListString}${groupListString}${windowListString}\n\n` +
            `The user said: "organize my tabs"\n\n` +
            `Organize the ungrouped tabs into sensible groups. Name each group by the SPECIFIC topic the tabs share - look at what their TITLES have in common and use that, e.g. titles "Solar System Exploration" + "Eyes on the Solar System" -> "Solar System"; "Giant Panda | WWF" + "Giant panda | Smithsonian" -> "Giant Pandas"; "React useState" + "React Hooks" -> "React". Prefer that shared subject over the website or brand name - do NOT just default to the domain/site (not "NASA" when the tabs are about the solar system, not "Smithsonian" when they're really about pandas). Only use a brand/product name when the brand itself IS what the tabs are about (e.g. the Cerebras Cloud site -> "Cerebras", the Claude app -> "Claude"). Never stitch a brand and a topic together into a headline ("NASA Solar System"). When the tabs don't share one specific topic but clearly belong to the same everyday category, use the natural, common name people actually use for it - "Social Media" (not just "Social"), "Work", "Shopping", "Finance", "Entertainment", "Travel". Use only ONE group per category - never split a category across providers or near-duplicate names: e.g. do NOT create both "Outlook Mail" and "Email"; put all email tabs (Gmail, Outlook, ...) in a single "Email" group. Avoid bare generics ("Tabs", "Group", "Misc", "Other"). Put EVERY tab that clearly belongs in a group into it - don't leave obvious members out just to keep groups small; a group having 6-10 tabs is good when they all genuinely share the subject. But never force unrelated tabs together just to make a group bigger. Keep each name to at most 3-4 words. Skip tabs already in a tab group (those with [group:...]).\n\n` +
            `Respond ONLY with this JSON object: {"groups": [{"label": "Name", "tabIds": [<tabId>, ...]}]}. tabIds are REAL tab IDs from the tab list above (the [N] numbers).`;

          const res = await fetch(cfg.chatUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
            body: JSON.stringify({
              model: cfg.model,
              messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: 'organize my tabs' },
              ],
              response_format: { type: 'json_object' },
              temperature: 0.1,
              max_tokens: 2048,
              ...(cfg.extraParams ?? {}),
            }),
          });

          if (!res.ok) {
            const errText = await res.text().catch(() => '');
            console.warn('[tabflow] get-group-suggestions: HTTP', res.status, errText.slice(0, 300));
            sendResponse({ suggestions: [] });
            return;
          }
          const data = await res.json();
          if (data.usage) addGroqUsage(data.usage);
          const text = data?.choices?.[0]?.message?.content;
          if (!text) {
            console.warn('[tabflow] get-group-suggestions: empty content in response', JSON.stringify(data).slice(0, 300));
            sendResponse({ suggestions: [] });
            return;
          }
          console.log('[tabflow] get-group-suggestions: raw content', text.slice(0, 300));
          let parsed: { groups?: Array<{ label: string; tabIds: number[] }> };
          try {
            parsed = JSON.parse(text);
          } catch (e) {
            console.warn('[tabflow] get-group-suggestions: JSON parse failed', e, 'content:', text.slice(0, 500));
            sendResponse({ suggestions: [] });
            return;
          }
          const groups: Array<{ label: string; tabIds: number[] }> = parsed?.groups ?? [];
          console.log('[tabflow] get-group-suggestions: parsed', groups.length, 'groups from model');
          // Filter to real, currently-ungrouped tab IDs only - safety net in case
          // the model returns indices or includes grouped tabs. Claim ids across
          // groups (first group to claim an id wins) so the same tab can never
          // land in two suggestions, even if the model repeats it.
          const claimed = new Set<number>();
          const suggestions = groups
            .map((g) => {
              // Hard cap names at 4 words even if the model ignores the prompt.
              const label = String(g.label ?? '').trim().split(/\s+/).slice(0, 4).join(' ');
              const tabIds: number[] = [];
              for (const raw of g.tabIds ?? []) {
                const id = Number(raw);
                if (!ungroupedSet.has(id) || claimed.has(id)) continue;
                claimed.add(id);
                tabIds.push(id);
              }
              return { label, tabIds };
            })
            .filter((g) => g.label.length > 0 && g.tabIds.length >= 2)
            .slice(0, 8);
          console.log('[tabflow] get-group-suggestions: returning', suggestions.length, 'groups after filter:', suggestions.map((g) => g.label));
          // Only cache non-empty results - caching an empty array poisons every
          // subsequent call until session storage clears.
          if (suggestions.length > 0) {
            try {
              await chrome.storage.session.set({
                tabflow_ai_group_cache: { tabIds: incomingIds, suggestions },
              });
            } catch { /* session storage unavailable - skip caching */ }
          }
          sendResponse({ suggestions });
        } catch {
          sendResponse({ suggestions: [] });
        }
      })();
      return true;
    }

    if (message.type === 'reset-groq-usage') {
      groqUsageData = { prompt: 0, completion: 0, total: 0, date: new Date().toISOString().slice(0, 10) };
      chrome.storage.local.set({ groqUsageData });
      sendResponse({ success: true });
      return true;
    }

    if (message.type === 'get-groq-usage') {
      sendResponse({ usage: { ...groqUsageData } });
      return;
    }

    // Aggregate stats for the Settings > Stats panel.
    if (message.type === 'get-stats') {
      (async () => {
        try {
          const allTabs = await chrome.tabs.query({});
          const allWindows = await chrome.windows.getAll({ windowTypes: ['normal'] });
          const groupIds = new Set(
            allTabs.map((t) => t.groupId).filter((g) => g !== undefined && g !== -1)
          );
          const discarded = allTabs.filter((t) => t.discarded).length;
          // Count duplicate tabs (same URL appearing more than once).
          const urlCounts = new Map<string, number>();
          for (const t of allTabs) {
            if (t.url) urlCounts.set(t.url, (urlCounts.get(t.url) ?? 0) + 1);
          }
          let duplicates = 0;
          for (const count of urlCounts.values()) if (count > 1) duplicates += count - 1;

          const stored = await chrome.storage.local.get('tabflow_suspend_stats');
          const totalSuspended =
            (stored.tabflow_suspend_stats as { totalSuspended?: number } | undefined)?.totalSuspended ?? 0;

          // Suspend stats only reflect tab.flow's auto-suspend feature. When it's
          // off, report 0 so the stats don't show suspensions the user didn't enable.
          const settings = await getSettings();
          const autoSuspendOn = settings.autoSuspend;

          sendResponse({
            openTabs: allTabs.length,
            groups: groupIds.size,
            windows: allWindows.length,
            discarded: autoSuspendOn ? discarded : 0,
            duplicates,
            totalSuspended: autoSuspendOn ? totalSuspended : 0,
          });
        } catch {
          sendResponse(null);
        }
      })();
      return true;
    }
  });

  // Update badge with tab count
  loadGroqUsage();
  updateBadge();
  chrome.tabs.onCreated.addListener(updateBadge);
  chrome.tabs.onRemoved.addListener(updateBadge);

  // Discards tabs idle past the user's threshold. Returns a small report so it
  // can be triggered manually from the service worker console for debugging:
  //   await runTabSuspender()
  async function runTabSuspender(): Promise<{ discarded: number; eligible: number; checked: number; thresholdMinutes: number; reason?: string }> {
    const settings = await getSettings();
    if (!settings.autoSuspend) {
      return { discarded: 0, eligible: 0, checked: 0, thresholdMinutes: 0, reason: 'auto-suspend is off in settings' };
    }
    const mruList = await getMRUList();
    const now = Date.now();
    const thresholdMinutes = settings.autoSuspendMinutes;
    const threshold = thresholdMinutes * 60 * 1000;
    let eligible = 0;
    let discarded = 0;
    for (const tabInfo of mruList) {
      if (now - tabInfo.lastAccessed < threshold) continue;
      eligible++;
      try {
        // Use live Chrome state for active/pinned/audible/discarded checks.
        const tab = await chrome.tabs.get(tabInfo.tabId);
        if (tab.active || tab.pinned || tab.audible || tab.discarded) continue;
        const result = await chrome.tabs.discard(tabInfo.tabId).catch(() => null);
        if (result) discarded++;
      } catch {
        // Tab no longer exists.
      }
    }
    console.log(`[TabFlow] tab-suspender: threshold ${thresholdMinutes}m, ${mruList.length} tabs checked, ${eligible} past threshold, ${discarded} discarded`);

    // Notify the user when a fresh batch of tabs is suspended. Already-discarded
    // tabs are skipped above, so this only fires for newly-suspended tabs.
    if (discarded > 0) {
      // Track cumulative total for the Stats panel.
      try {
        const stored = await chrome.storage.local.get('tabflow_suspend_stats');
        const prev = (stored.tabflow_suspend_stats as { totalSuspended?: number } | undefined)?.totalSuspended ?? 0;
        await chrome.storage.local.set({ tabflow_suspend_stats: { totalSuspended: prev + discarded } });
      } catch { /* ignore */ }
      // `notifications` is an OPTIONAL permission (see wxt.config.ts). The API
      // namespace only exists once the user has granted it via the Settings
      // toggle, so guard before touching it — otherwise this throws on every
      // suspend for users who never opted in.
      if (chrome.notifications) {
        try {
          const notifId = `tabflow-suspend-${Date.now()}`;
          chrome.notifications.create(notifId, {
            type: 'basic',
            iconUrl: chrome.runtime.getURL('icon-128.png'),
            title: 'tab.flow',
            message: `Suspended ${discarded} inactive tab${discarded === 1 ? '' : 's'} to free up memory`,
            priority: 0,
          });
          // Auto-dismiss after 5s so it doesn't linger.
          setTimeout(() => chrome.notifications.clear(notifId), 5000);
        } catch { /* notifications unavailable */ }
      }
    }
    return { discarded, eligible, checked: mruList.length, thresholdMinutes };
  }
  // Expose for manual testing from the service worker console.
  (globalThis as any).runTabSuspender = runTabSuspender;

  // Register the recurring alarm ONCE. Recreating it on every service worker
  // restart would reset its countdown, so during active browsing (where the
  // worker wakes constantly) it would never actually fire.
  chrome.alarms.get('tab-suspender').then((existing) => {
    if (!existing) {
      chrome.alarms.create('tab-suspender', { periodInMinutes: 1 });
    }
  }).catch(() => {
    chrome.alarms.create('tab-suspender', { periodInMinutes: 1 });
  });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === 'tab-suspender') runTabSuspender();
  });
});

async function captureThumbnail(tabId: number, windowId: number, force = false) {
  // Block captures while the HUD is visible OR during its fade-out animation.
  // hudHideTime adds an 800ms grace period after any hide event so we never snapshot
  // the overlay while it's still transitioning out.
  // force=true bypasses this check (used by captureAllWindowsActiveTabs before HUD opens).
  if (!force && (hudVisible || Date.now() - hudHideTime < 800)) return;
  // Defense-in-depth: never capture the specific tab hosting the HUD, even with force=true.
  if (hudTabId !== undefined && tabId === hudTabId) return;
  try {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab || !canSendMessage(tab.url)) return;
    const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality: 45 });
    tabThumbnails.set(tabId, dataUrl);
    if (tabThumbnails.size > 40) tabThumbnails.delete(tabThumbnails.keys().next().value!);
    persistThumbnails();
  } catch { /* capture may fail on restricted pages */ }
}

// Capture the active tab in every open window. Used on startup and before
// the HUD opens so that thumbnails are available immediately for all windows.
// When pushIncremental=true, sends a thumbnails-updated message to the HUD
// after EACH window's capture finishes (instead of waiting for all).
async function captureAllWindowsActiveTabs(force = false, pushIncremental = false) {
  try {
    const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
    await Promise.all(windows.map(async (win) => {
      if (!win.id) return;
      const [active] = await chrome.tabs.query({ active: true, windowId: win.id });
      if (active?.id && canSendMessage(active.url)) {
        // Skip the tab that has the HUD open - otherwise the overlay appears in the screenshot
        if (hudVisible && active.id === hudTabId) return;
        await captureThumbnail(active.id, win.id, force);
        if (pushIncremental && hudVisible && hudTabId) {
          chrome.tabs.sendMessage(hudTabId, {
            type: 'thumbnails-updated',
            thumbnails: Object.fromEntries(tabThumbnails),
          }).catch(() => {});
        }
      }
    }));
  } catch { /* windows/tabs may be unavailable */ }
}

// Called when the HUD opens - kicks off fresh captures + og:image fetches in
// parallel and streams results to the HUD as soon as each piece is ready.
function refreshPreviewsForHud() {
  // 1. Active-tab screenshots - incremental push per window
  captureAllWindowsActiveTabs(true, true);

  // 2. og:image fallback for tabs without a captured thumbnail
  (async () => {
    try {
      const allTabs = await chrome.tabs.query({});
      const tabIds = allTabs
        .filter((t) => t.id !== undefined && canSendMessage(t.url) && !tabThumbnails.has(t.id))
        .map((t) => t.id!);
      if (tabIds.length === 0) return;
      const newOg = await fetchOgImagesForTabs(tabIds);
      if (hudVisible && hudTabId && Object.keys(newOg).length > 0) {
        chrome.tabs.sendMessage(hudTabId, {
          type: 'og-images-updated',
          ogImages: Object.fromEntries(tabOgImages),
        }).catch(() => {});
      }
    } catch { /* ignore */ }
  })();
}

// Check if we can send messages to a tab (content scripts can't run on these URLs)
function canSendMessage(url: string | undefined): boolean {
  if (!url) return false;
  return !url.startsWith('chrome://') &&
    !url.startsWith('chrome-extension://') &&
    !url.startsWith('about:') &&
    !url.startsWith('edge://') &&
    !url.startsWith('brave://');
}

async function updateBadge() {
  const tabs = await chrome.tabs.query({});
  const count = tabs.length;
  chrome.action.setBadgeText({ text: count > 0 ? String(count) : '' });
  chrome.action.setBadgeBackgroundColor({ color: '#06b6d4' });
  chrome.action.setBadgeTextColor({ color: '#ffffff' });
}

function broadcastUpdate() {
  broadcastSpecific({ type: 'tabs-updated' });
}

function broadcastSpecific(payload: object) {
  chrome.tabs.query({}).then((tabs) => {
    for (const tab of tabs) {
      if (tab.id && canSendMessage(tab.url)) {
        chrome.tabs.sendMessage(tab.id, payload).catch(() => {});
      }
    }
  });
}
