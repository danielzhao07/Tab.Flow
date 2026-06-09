import { useState, useEffect, useCallback, useRef } from 'react';
import { useHudState, loadHudData } from '@/lib/hooks/useHudState';
import { useTabActions } from '@/lib/hooks/useTabActions';
import { useKeyboardNav } from '@/lib/hooks/useKeyboardNav';
import { saveSettings } from '@/lib/settings';
import type { TabFlowSettings } from '@/lib/settings';
import type { UndoRecord } from '@/lib/types';
import { TabGrid } from './TabGrid';
import { BottomBar } from './BottomBar';
import { WindowStrip } from './WindowStrip';
import { WorkspaceSection } from './WorkspaceSection';
import { AnalyticsBar } from './AnalyticsBar';
import { UndoToast } from './UndoToast';
import { Toast } from './Toast';
import { CommandPalette, useCommands } from './CommandPalette';
import { GroupSuggestions } from './GroupSuggestions';
import { SettingsPanel } from './SettingsPanel';
import { GroupEditor } from './GroupEditor';
import { ContextMenu, type ContextMenuItem } from './ContextMenu';
import { checkHealth } from '@/lib/api-client';
import { getStoredTokens, type TokenSet } from '@/lib/auth';
import { markReactReady, hideLoadingOverlay } from '@/lib/hud-bridge';
import { AiAgentPanel, AiThinkingBar } from './AiAgentPanel';
import { WelcomeOnboarding } from './WelcomeOnboarding';
import { ReviewPrompt } from './ReviewPrompt';
import type { AgentResult, AgentAction } from '@/lib/agent';
import type { TabInfo } from '@/lib/types';
import { DragProvider } from '@/lib/hooks/useDragContext';
import { track } from '@/lib/telemetry';
import { ErrorBoundary } from './ErrorBoundary';

export function HudOverlay() {
  const s = useHudState();
  const a = useTabActions(s);
  const [authUser, setAuthUser] = useState<TokenSet | null>(null);
  const [authLoading, setAuthLoading] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [setupPromptDismissed, setSetupPromptDismissed] = useState(false);
  const [showWelcome, setShowWelcome] = useState(false);
  const [showReview, setShowReview] = useState(false);
  const [searchFocusSignal, setSearchFocusSignal] = useState(0);
  const [aiMode, setAiMode] = useState(false);
  const [aiQuery, setAiQuery] = useState('');
  const [aiPending, setAiPending] = useState(false);
  const [agentResult, setAgentResult] = useState<AgentResult | null>(null);
  const [completedCount, setCompletedCount] = useState(0);
  const [groqUsage, setGroqUsage] = useState<{ prompt: number; completion: number; total: number; date?: string } | null>(null);
  const [wsRefreshKey, setWsRefreshKey] = useState(0);
  const promptHistoryRef = useRef<string[]>([]);
  const aiExecutingRef = useRef(false);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; items: ContextMenuItem[] } | null>(null);

  // TabGrid computes adaptive cols (depends on container size) and reports it back
  const [cols, setCols] = useState(1);
  const onColsComputed = useCallback((c: number) => setCols(c), []);

  const panelRef = useCallback((node: HTMLDivElement | null) => {
    if (node) {
      requestAnimationFrame(() => s.setAnimatingIn(true));
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useKeyboardNav(s, a, cols);

  useEffect(() => {
    s.setSelectedIndex(0);
  }, [s.query]); // eslint-disable-line react-hooks/exhaustive-deps

  // Re-check the welcome flag every time the HUD opens, not just on mount. The
  // HudOverlay component is mounted once per page (at content-script inject
  // time) and never unmounts, so a [] effect would only sample storage at that
  // moment. That meant tabs which were already open when the user completed
  // the tour on a different tab still had showWelcome=true cached, and the
  // tour reappeared the next time Alt+Q was pressed there.
  //
  // We also use this open event to: (a) bump a local "HUD opens" counter, and
  // (b) decide whether to show the review prompt. Everything stays in
  // chrome.storage.local; no data leaves the device.
  useEffect(() => {
    if (!s.visible) return;
    track('hud.opened');
    // Show review when EITHER of these is met:
    //   - 24 HUD opens AND signed in AND Cerebras key saved (engaged user
    //     who's fully set up), OR
    //   - ~3 days since first use (gave it time to form an opinion).
    //
    // Privacy note for the Chrome Web Store reviewer: every value read here
    // (`tabflow_hud_open_count`, `tabflow_first_use_ts`,
    // `tabflow_review_dismissed`, `tabflow_review_snoozed_until`, plus the
    // local-only `authUser` / `groqApiKey` state) lives exclusively in
    // chrome.storage.local. None of it leaves the device. The only outbound
    // action from this flow is the user-initiated click on the "Rate on Web
    // Store" button, which calls chrome.tabs.create with the public CWS
    // listing URL. No browsing data, no analytics, no server pings.
    const REVIEW_POWER_USER_OPENS = 24;
    const REVIEW_DAYS_THRESHOLD = 3;
    chrome.storage.local.get([
      'tabflow_welcome_seen',
      'tabflow_hud_open_count',
      'tabflow_first_use_ts',
      'tabflow_review_dismissed',
      'tabflow_review_snoozed_until',
    ]).then((r) => {
      setShowWelcome(!r.tabflow_welcome_seen);

      const now = Date.now();
      const nextCount = ((r.tabflow_hud_open_count as number | undefined) ?? 0) + 1;
      const updates: Record<string, unknown> = { tabflow_hud_open_count: nextCount };
      if (!r.tabflow_first_use_ts) updates.tabflow_first_use_ts = now;
      chrome.storage.local.set(updates).catch(() => {});

      // Review eligibility: tour finished + threshold opens + threshold days +
      // not previously dismissed + not currently snoozed.
      if (!r.tabflow_welcome_seen) return;
      if (r.tabflow_review_dismissed) return;
      const snoozedUntil = r.tabflow_review_snoozed_until as number | undefined;
      if (snoozedUntil && snoozedUntil > now) return;
      const firstUseTs = (r.tabflow_first_use_ts as number | undefined) ?? now;
      const daysSinceFirst = (now - firstUseTs) / (24 * 60 * 60 * 1000);
      const isPowerUser =
        nextCount >= REVIEW_POWER_USER_OPENS && !!authUser && !!s.settings?.groqApiKey;
      if (isPowerUser || daysSinceFirst >= REVIEW_DAYS_THRESHOLD) {
        setShowReview(true);
      }
    }).catch(() => {});
  }, [s.visible]);

  // Cross-tab sync: when the tour is finished on any tab and welcome_seen flips
  // to true, immediately hide the tour on every other open tab.
  useEffect(() => {
    const onChange = (changes: { [k: string]: chrome.storage.StorageChange }, area: string) => {
      if (area !== 'local') return;
      if (changes.tabflow_welcome_seen?.newValue) setShowWelcome(false);
    };
    chrome.storage.onChanged.addListener(onChange);
    return () => chrome.storage.onChanged.removeListener(onChange);
  }, []);

  // Poll tab list every 750ms while HUD is visible - catches external closes/creates
  // that may not reach the content-script message listener (e.g. chrome:// tab constraints).
  // Delayed start: skip the first 600ms so the initial fetchTabs() completes without competing polls.
  useEffect(() => {
    if (!s.visible) return;
    let intervalId: ReturnType<typeof setInterval> | undefined;
    const delayId = setTimeout(() => {
      intervalId = setInterval(() => { if (!aiExecutingRef.current) s.fetchTabs(); }, 750);
    }, 600);
    return () => {
      clearTimeout(delayId);
      if (intervalId) clearInterval(intervalId);
    };
  }, [s.visible]); // eslint-disable-line react-hooks/exhaustive-deps


  // Load prompt history from storage on mount (shared across tabs + sessions)
  useEffect(() => {
    chrome.storage.local.get('tabflow_prompt_history').then((result) => {
      if (Array.isArray(result.tabflow_prompt_history)) {
        promptHistoryRef.current = result.tabflow_prompt_history;
      }
    }).catch(() => {});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Keep auth state in sync with the stored token, regardless of HOW sign-in
  // happened. The token write is the single source of truth, so this fires for
  // the Google OAuth popup too - not just the in-panel email/password button
  // (whose success only flowed back through the sign-in message response).
  useEffect(() => {
    const onStorage = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area !== 'local' || !('tabflow_tokens' in changes)) return;
      setAuthUser((changes.tabflow_tokens.newValue as TokenSet | undefined) ?? null);
    };
    chrome.storage.onChanged.addListener(onStorage);
    return () => chrome.storage.onChanged.removeListener(onStorage);
  }, []);

  // Listen for messages from background
  useEffect(() => {
    // Helper: everything that needs to happen when the HUD opens.
    // Critical path (tabs + data) fires first; thumbnails, health, auth are deferred.
    const openHud = () => {
      // Clean up any lingering loading overlay (e.g. injected by background before React mounted)
      hideLoadingOverlay();
      // Critical: show tabs ASAP
      s.fetchTabs();
      loadHudData(s);
      // Non-blocking: these can arrive after the grid is visible
      s.fetchRecentTabs();
      s.loadUndoStack();
      chrome.storage.local.get('tabflow_prompt_history').then((result) => {
        if (Array.isArray(result.tabflow_prompt_history)) {
          promptHistoryRef.current = result.tabflow_prompt_history;
        }
      }).catch(() => {});
      // Deferred: thumbnails and auth don't block the initial render
      requestAnimationFrame(() => {
        chrome.runtime.sendMessage({ type: 'get-all-thumbnails' }).then((res) => {
          if (res?.thumbnails) {
            s.setThumbnails(new Map(
              Object.entries(res.thumbnails).map(([k, v]) => [Number(k), v as string])
            ));
          }
          if (res?.ogImages) {
            s.setOgImages(new Map(
              Object.entries(res.ogImages).map(([k, v]) => [Number(k), v as string])
            ));
          }
        }).catch(() => {});
        getStoredTokens().then(setAuthUser);
      });
    };

    // Check if toggle-hud arrived before React mounted (race condition fix)
    if (markReactReady()) {
      s.setVisible(true);
      openHud();
    }

    const listener = (message: { type: string; tabId?: number; title?: string }) => {
      if (message.type === 'hide-hud') {
        s.hide();
        setGroqUsage(null);
        return;
      }

      if (message.type === 'toggle-hud') {
        if (!s.visible) {
          s.setVisible(true);
          openHud();
        } else {
          s.hide();
          setGroqUsage(null);
        }
      }

      if (message.type === 'tab-removed' && s.visible && message.tabId && !aiExecutingRef.current) {
        const tid = message.tabId;
        if (s.pendingExtensionCloseIdsRef.current.has(tid)) {
          // Extension-initiated close - closeTab() already handling animation + removal
          s.pendingExtensionCloseIdsRef.current.delete(tid);
        } else {
          // Chrome-native close - show UndoToast and animate exit
          if (message.title) {
            const t = message.title;
            s.setUndoToast({ message: `Closed "${t.length > 30 ? t.slice(0, 30) + '…' : t}"` });
          }
          s.setClosingTabIds((prev) => new Set([...prev, tid]));
          setTimeout(() => {
            s.setTabs((prev) => {
              const next = prev.filter((t) => t.tabId !== tid);
              s.setSelectedIndex((idx) => Math.min(idx, Math.max(0, next.length - 1)));
              return next;
            });
            s.setClosingTabIds((prev) => {
              const next = new Set(prev);
              next.delete(tid);
              return next;
            });
          }, 300);
        }
        s.setSelectedTabs((prev) => {
          if (!prev.has(tid)) return prev;
          const next = new Set(prev);
          next.delete(tid);
          return next;
        });
      }
      if (message.type === 'tab-created' && s.visible && !aiExecutingRef.current) {
        s.fetchTabs();
      }
      if (message.type === 'tabs-updated' && s.visible && !aiExecutingRef.current) {
        s.fetchTabs();
        chrome.runtime.sendMessage({ type: 'get-windows' }).then((res) => {
          if (res?.windows) s.setOtherWindows(res.windows);
        }).catch(() => {});
      }
      if (message.type === 'thumbnails-updated' && s.visible && (message as any).thumbnails) {
        s.setThumbnails(new Map(
          Object.entries((message as any).thumbnails).map(([k, v]) => [Number(k), v as string])
        ));
      }
      if (message.type === 'og-images-updated' && s.visible && (message as any).ogImages) {
        s.setOgImages(new Map(
          Object.entries((message as any).ogImages).map(([k, v]) => [Number(k), v as string])
        ));
      }
      if (message.type === 'workspace-updated' && s.visible) {
        setWsRefreshKey((k) => k + 1);
      }
    };

    chrome.runtime.onMessage.addListener(listener);
    return () => chrome.runtime.onMessage.removeListener(listener);
  }, [s]); // eslint-disable-line react-hooks/exhaustive-deps

  const commands = useCommands({
    closeDuplicates: a.closeDuplicates,
    closeSelectedTabs: a.closeSelectedTabs,
    groupSelectedTabs: a.groupSelectedTabs,
    ungroupSelectedTabs: a.ungroupSelectedTabs,
    reopenLastClosed: a.reopenLastClosed,
    toggleWindowFilter: () => s.setWindowFilter((p) => p === 'all' ? 'current' : 'all'),
    cycleSortMode: () => s.setSortMode((p) => p === 'mru' ? 'title' : 'mru'),
    selectAll: a.selectAll,
  });

  const executeAction = useCallback(async (action: AgentAction) => {
    switch (action.type) {
      case 'group-tabs':
        await chrome.runtime.sendMessage({ type: 'group-tabs', payload: { tabIds: action.tabIds, title: action.title, color: action.color || 'blue' } });
        break;
      case 'open-urls-in-group':
        await chrome.runtime.sendMessage({ type: 'open-urls-in-group', payload: { urls: action.urls, title: action.title, color: action.color || 'blue' } });
        break;
      case 'close-tab':
        a.closeTab(action.tabId);
        break;
      case 'close-tabs':
        for (const tabId of action.tabIds) {
          a.closeTab(tabId);
        }
        s.setUndoToast({ message: `Closed ${action.tabIds.length} tabs` });
        break;
      case 'keep-tabs': {
        // The model only lists which tabs to KEEP; we deterministically close
        // every other tab in the same window the agent saw. Pinned tabs are
        // always kept. This avoids the model mis-enumerating a long close list.
        const keep = new Set(action.tabIds);
        const universe = s.currentWindowId
          ? s.tabs.filter((t) => t.windowId === s.currentWindowId)
          : s.tabs;
        const toClose = universe.filter((t) => !keep.has(t.tabId) && !t.isPinned);
        // Safety: refuse to wipe the whole window from an empty/garbage keep list.
        if (keep.size === 0 || toClose.length >= universe.length) break;
        for (const t of toClose) a.closeTab(t.tabId);
        s.setUndoToast({ message: `Closed ${toClose.length} tab${toClose.length === 1 ? '' : 's'}` });
        break;
      }
      case 'open-url':
        await chrome.runtime.sendMessage({ type: 'open-url', payload: { url: action.url } });
        break;
      case 'pin-tab':
        a.togglePin(action.tabId, action.pinned);
        break;
      case 'mute-tab':
        await chrome.runtime.sendMessage({ type: 'mute-tab', payload: { tabId: action.tabId, muted: action.muted } });
        break;
      case 'bookmark-tab': {
        const tab = s.tabs.find((t) => t.tabId === action.tabId);
        if (tab) {
          await chrome.runtime.sendMessage({ type: 'bookmark-tab', payload: { url: tab.url, title: tab.title, folder: action.folder } });
          // Refresh bookmarked URLs so the star badge updates immediately
          const bRes = await chrome.runtime.sendMessage({ type: 'get-bookmarks' }).catch(() => null);
          if (bRes?.bookmarks) s.setBookmarkedUrls(new Set(bRes.bookmarks.map((b: { url: string }) => b.url)));
        }
        break;
      }
      case 'reopen-last-closed':
        await a.reopenLastClosed();
        break;
      case 'switch-tab':
        await chrome.runtime.sendMessage({ type: 'switch-tab', payload: { tabId: action.tabId } });
        break;
      case 'move-to-new-window':
        await chrome.runtime.sendMessage({ type: 'move-to-window', payload: { tabId: action.tabId, windowId: -1 } });
        break;
      case 'move-tabs-to-new-window':
        await chrome.runtime.sendMessage({ type: 'move-tabs-to-new-window', payload: { tabIds: action.tabIds } });
        break;
      case 'reload-tab':
        await chrome.runtime.sendMessage({ type: 'reload-tab', payload: { tabId: action.tabId } });
        break;
      case 'ungroup-tabs':
        await chrome.runtime.sendMessage({ type: 'ungroup-tabs', payload: { tabIds: action.tabIds } });
        break;
      case 'split-view':
        await chrome.runtime.sendMessage({ type: 'split-view', payload: { tabId1: action.tabId1, tabId2: action.tabId2 } });
        break;
      case 'merge-windows':
        await chrome.runtime.sendMessage({ type: 'merge-windows' });
        break;
      case 'create-workspace':
        if (!authUser) { s.addToast('Sign in to save workspaces', 'error'); break; }
        await chrome.runtime.sendMessage({ type: 'create-workspace', payload: { name: action.name } });
        break;
      case 'update-workspace':
        if (!authUser) { s.addToast('Sign in to use workspaces', 'error'); break; }
        await chrome.runtime.sendMessage({ type: 'update-workspace', payload: { workspaceId: action.workspaceId } });
        break;
      case 'rename-workspace':
        if (!authUser) { s.addToast('Sign in to use workspaces', 'error'); break; }
        await chrome.runtime.sendMessage({ type: 'rename-workspace', payload: { workspaceId: action.workspaceId, name: action.name } });
        break;
      case 'delete-workspace':
        if (!authUser) { s.addToast('Sign in to use workspaces', 'error'); break; }
        await chrome.runtime.sendMessage({ type: 'delete-workspace', payload: { workspaceId: action.workspaceId } });
        break;
      case 'duplicate-tab':
        await chrome.runtime.sendMessage({ type: 'duplicate-tab', payload: { tabId: action.tabId } });
        break;
      case 'close-by-domain':
        await chrome.runtime.sendMessage({ type: 'close-by-domain', payload: { domain: action.domain, excludeTabId: action.keepTabId } });
        break;
      case 'rename-group':
        await chrome.runtime.sendMessage({ type: 'rename-group', payload: { groupId: action.groupId, title: action.title, color: action.color } });
        break;
      case 'focus-window':
        await chrome.runtime.sendMessage({ type: 'focus-window', payload: { windowId: action.windowId } });
        break;
      case 'discard-tabs': {
        const discardRes = await chrome.runtime.sendMessage({ type: 'discard-tabs', payload: { tabIds: action.tabIds } });
        if (discardRes?.discardedCount === 0) {
          setAgentResult((prev) => prev ? { ...prev, message: 'No inactive tabs to suspend - all tabs are currently active or pinned.' } : prev);
        }
        break;
      }
    }
  }, [a, s]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleAiSubmit = useCallback(async (query: string) => {
    // Save to prompt history (newest first, max 50, deduped, persisted across tabs)
    promptHistoryRef.current = [query, ...promptHistoryRef.current.filter((q) => q !== query).slice(0, 49)];
    chrome.storage.local.set({ tabflow_prompt_history: promptHistoryRef.current }).catch(() => {});
    track('ai.prompt_submitted', { query_length: query.length });
    setAiPending(true);
    setAgentResult(null);
    setCompletedCount(0);
    setAiQuery('');
    try {
      // Only send current-window tabs to the agent - prevents it from touching other windows
      const agentTabs = s.currentWindowId
        ? s.tabs.filter((t) => t.windowId === s.currentWindowId)
        : s.tabs;
      const res = await chrome.runtime.sendMessage({
        type: 'ai-agent',
        payload: { query, tabs: agentTabs, windows: s.otherWindows, signedIn: !!authUser },
      });
      if (res?.error === 'no-key') {
        track('ai.no_key');
        setAgentResult({
          message: 'AI needs a free Cerebras key - opening settings…',
          actions: [],
        });
        setAiPending(false);
        // Auto-open settings so the BYOK card is one paste away.
        setShowSettings(true);
        return;
      }
      if (res?.error) {
        setAgentResult({ message: `Error: ${res.error}`, actions: [] });
        setAiPending(false);
        return;
      }
      const result: AgentResult = { message: res.message, actions: res.actions ?? [] };
      setAgentResult(result);
      setAiPending(false);
      if (res.usage) {
        setGroqUsage(res.usage);
      }

      // Snapshot full tab state before AI execution for undo
      const tabsBefore = new Map(s.tabs.map((t) => [t.tabId, {
        url: t.url,
        groupId: t.groupId, groupTitle: t.groupTitle || '', groupColor: t.groupColor || '',
        isPinned: t.isPinned, isMuted: t.isMuted, isDiscarded: t.isDiscarded,
        windowId: t.windowId,
      }]));

      // Suppress all intermediate tab refetches during action execution
      // so the grid only reflows once at the end
      aiExecutingRef.current = true;
      for (let i = 0; i < result.actions.length; i++) {
        await executeAction(result.actions[i]);
        setCompletedCount(i + 1);
      }
      aiExecutingRef.current = false;
      // Single fetch after all actions complete - one reflow
      await s.fetchTabs();

      // Build a single undo record by diffing before/after state
      const tabsAfterRes = await chrome.runtime.sendMessage({ type: 'get-tabs' });
      const tabsAfter: TabInfo[] = tabsAfterRes?.tabs ?? [];
      const afterMap = new Map(tabsAfter.map((t: TabInfo) => [t.tabId, t]));

      // Newly opened tabs (exist after but not before) → undo = close them
      const openedTabIds: number[] = [];
      for (const t of tabsAfter) {
        if (!tabsBefore.has(t.tabId)) openedTabIds.push(t.tabId);
      }
      // Closed tabs (existed before but gone now) → undo = reopen by URL
      const closedUrls: string[] = [];
      for (const [tabId, before] of tabsBefore) {
        if (!afterMap.has(tabId) && before.url) closedUrls.push(before.url);
      }
      // Newly grouped (wasn't in a group before, now is) → undo = ungroup
      const newlyGrouped: number[] = [];
      for (const t of tabsAfter) {
        const before = tabsBefore.get(t.tabId);
        if (t.groupId && before && !before.groupId) newlyGrouped.push(t.tabId);
      }
      // Newly ungrouped (was in a group before, now isn't) → undo = re-group
      const newlyUngrouped = new Map<number, { groupId: number; tabIds: number[]; groupTitle: string; groupColor: string }>();
      for (const [tabId, before] of tabsBefore) {
        const after = afterMap.get(tabId);
        if (before.groupId && after && !after.groupId) {
          const g = newlyUngrouped.get(before.groupId);
          if (g) g.tabIds.push(tabId);
          else newlyUngrouped.set(before.groupId, { groupId: before.groupId, tabIds: [tabId], groupTitle: before.groupTitle, groupColor: before.groupColor });
        }
      }
      // Pin changes → undo = restore original pin state
      const pinChanges: Array<{ tabId: number; wasPinned: boolean }> = [];
      for (const [tabId, before] of tabsBefore) {
        const after = afterMap.get(tabId);
        if (after && after.isPinned !== before.isPinned) {
          pinChanges.push({ tabId, wasPinned: before.isPinned });
        }
      }
      // Mute changes → undo = restore original mute state
      const muteChanges: Array<{ tabId: number; wasMuted: boolean }> = [];
      for (const [tabId, before] of tabsBefore) {
        const after = afterMap.get(tabId);
        if (after && after.isMuted !== before.isMuted) {
          muteChanges.push({ tabId, wasMuted: before.isMuted });
        }
      }
      // Discarded/suspended tabs → undo = reload them
      const discardedTabIds: number[] = [];
      for (const [tabId, before] of tabsBefore) {
        const after = afterMap.get(tabId);
        if (after && after.isDiscarded && !before.isDiscarded) {
          discardedTabIds.push(tabId);
        }
      }
      // Moved tabs (windowId changed) → undo = move back
      const movedTabs: Array<{ tabId: number; originalWindowId: number }> = [];
      for (const [tabId, before] of tabsBefore) {
        const after = afterMap.get(tabId);
        if (after && after.windowId !== before.windowId) {
          movedTabs.push({ tabId, originalWindowId: before.windowId });
        }
      }

      const hasChanges = closedUrls.length > 0 || openedTabIds.length > 0 ||
        newlyGrouped.length > 0 || newlyUngrouped.size > 0 ||
        pinChanges.length > 0 || muteChanges.length > 0 ||
        discardedTabIds.length > 0 || movedTabs.length > 0;

      if (hasChanges) {
        const batchRecord = {
          type: 'ai-batch' as const,
          label: `AI: ${query.length > 30 ? query.slice(0, 30) + '…' : query}`,
          timestamp: Date.now(),
          closedUrls,
          openedTabIds,
          grouped: newlyGrouped,
          ungrouped: [...newlyUngrouped.values()],
          pinChanges,
          muteChanges,
          discardedTabIds,
          movedTabs,
        };
        // Replace the entire stack: drop any individual records pushed by
        // sub-actions during AI execution and prepend the single batch record.
        const stored = await chrome.storage.local.get('tabflow_undo_stack').catch(() => ({}));
        const existingStack: UndoRecord[] = Array.isArray((stored as Record<string, unknown>).tabflow_undo_stack)
          ? (stored as Record<string, unknown>).tabflow_undo_stack as UndoRecord[] : [];
        // Filter out any records created DURING this AI execution (by timestamp)
        const preAiStack = existingStack.filter((r) => r.timestamp < batchRecord.timestamp - 30_000);
        const newStack = [batchRecord, ...preAiStack].slice(0, 20);
        s.setUndoStack(newStack);
        s.setUndoToast({ message: batchRecord.label });
      }

      chrome.runtime.sendMessage({ type: 'get-windows' }).then((windowsRes) => {
        if (windowsRes?.windows) s.setOtherWindows(windowsRes.windows);
      }).catch(() => {});
      // Clear the agent panel after a beat so it doesn't linger, but DO NOT
      // drop AI mode here. If the user is already typing their next prompt
      // when this timer fires (very common - they're fast), force-exiting AI
      // mode would yank them mid-typing into the regular search bar. They can
      // exit AI mode explicitly via the @ button or Esc.
      setTimeout(() => {
        setAgentResult(null);
      }, 2500);
    } catch {
      aiExecutingRef.current = false;
      setAgentResult({ message: 'Something went wrong. Please try again.', actions: [] });
      setAiPending(false);
    }
  }, [s, executeAction]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleSettingChange = useCallback(async (patch: Partial<TabFlowSettings>) => {
    const updated = await saveSettings(patch);
    s.setSettings(updated);
    if ('groqApiKey' in patch) {
      chrome.runtime.sendMessage({ type: 'reset-groq-usage' }).catch(() => {});
      setGroqUsage(null);
    }
  }, [s]);  // eslint-disable-line react-hooks/exhaustive-deps

  if (!s.visible) return null;

  return (
    <DragProvider>
    <div
      className="fixed inset-0 flex flex-col"
      style={{
        zIndex: 2147483647,
        backgroundColor: s.animatingIn ? 'rgba(0,0,0,0.45)' : 'rgba(0,0,0,0)',
        backdropFilter: s.animatingIn ? 'blur(28px) saturate(180%)' : 'blur(0px)',
        transition: 'background-color 120ms ease-out, backdrop-filter 120ms ease-out',
      }}
      onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; }}
      onDrop={(e) => e.preventDefault()}
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          setShowSettings(false);
          setCtxMenu(null);
          setGroqUsage(null);
          s.hide();
        }
      }}
      onKeyDown={(e) => {
        // Prevent keystrokes from leaking to the underlying page while HUD is open
        e.stopPropagation();
      }}
      onKeyUp={(e) => e.stopPropagation()}
      onKeyPress={(e) => e.stopPropagation()}
    >
      <div
        ref={panelRef}
        className="flex flex-col w-full h-full"
        style={{
          opacity: s.animatingIn ? 1 : 0,
          transform: s.animatingIn ? 'translateY(0)' : 'translateY(10px)',
          transition: 'opacity 120ms ease-out, transform 120ms ease-out',
        }}
      >
        {/* Setup prompt (top-right): nudge to finish whatever's missing - sign-in,
            AI key, or both. Dismissable; hidden once setup is complete or the
            settings panel is open. */}
        {(() => {
          const needsSignIn = !authUser;
          const needsKey = !s.settings?.groqApiKey;
          if (showSettings || setupPromptDismissed || (!needsSignIn && !needsKey)) return null;
          const message = needsSignIn && needsKey
            ? 'Sign in or create an account, and add your Cerebras key to unlock the AI assistant.'
            : needsSignIn
              ? 'Sign in or create an account to sync your tabs, workspaces, and settings across devices.'
              : 'Add your free Cerebras key to unlock the AI assistant.';
          return (
            <div
              className="absolute"
              style={{
                top: 52, right: 16, zIndex: 2147483647, width: 300,
                background: 'rgba(20,28,46,0.97)',
                border: '1px solid rgba(59,130,246,0.4)',
                borderRadius: 12,
                boxShadow: '0 8px 32px rgba(0,0,0,0.45), 0 0 0 1px rgba(59,130,246,0.10)',
                padding: '12px 14px',
              }}
              onClick={(e) => e.stopPropagation()}
            >
              <button
                onClick={(e) => { e.stopPropagation(); setSetupPromptDismissed(true); }}
                title="Dismiss"
                className="absolute flex items-center justify-center transition-colors"
                style={{ top: 6, right: 6, width: 20, height: 20, borderRadius: 6, color: 'rgba(255,255,255,0.4)', background: 'transparent', cursor: 'pointer', outline: 'none', border: 'none' }}
                onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.color = 'rgba(255,255,255,0.85)'; (e.currentTarget as HTMLElement).style.background = 'rgba(255,255,255,0.08)'; }}
                onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.color = 'rgba(255,255,255,0.4)'; (e.currentTarget as HTMLElement).style.background = 'transparent'; }}
              >
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><path d="M18 6L6 18M6 6l12 12" /></svg>
              </button>
              <div className="text-[12px] font-semibold" style={{ color: 'rgba(135,195,255,0.95)', marginBottom: 4, paddingRight: 16 }}>Complete your setup</div>
              <div className="text-[11.5px]" style={{ color: 'rgba(255,255,255,0.62)', lineHeight: 1.5 }}>{message}</div>
              <button
                onClick={(e) => { e.stopPropagation(); setShowSettings(true); }}
                className="text-[11px] font-medium transition-colors"
                style={{ marginTop: 9, padding: '5px 12px', borderRadius: 8, background: 'rgba(59,130,246,0.9)', color: '#fff', cursor: 'pointer', outline: 'none', border: 'none' }}
                onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = 'rgba(96,150,235,1)'; }}
                onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = 'rgba(59,130,246,0.9)'; }}
              >
                Open settings
              </button>
            </div>
          );
        })()}

        {showWelcome && (
          <WelcomeOnboarding
            onDismiss={() => setShowWelcome(false)}
            onSettingsToggle={(show) => setShowSettings(show)}
            onFocusSearch={() => setSearchFocusSignal((n) => n + 1)}
            signedIn={!!authUser}
            searchQuery={s.query}
            onCloseHud={s.hide}
            hasKey={!!s.settings?.groqApiKey}
            aiMode={aiMode}
          />
        )}

        {/* Review prompt: shows once the user is past onboarding (welcome tour
            finished + threshold opens or days). Doesn't require sign-in or a
            Cerebras key - many users run heuristically without either and we
            still want their reviews. All eligibility state lives in
            chrome.storage.local - nothing is sent anywhere; the only outbound
            action is the user-initiated click that opens the Chrome Web Store
            listing. */}
        {showReview && !showWelcome && !showSettings && (
          <ReviewPrompt onClose={() => setShowReview(false)} />
        )}

        {/* Top bar: logo + tab count + analytics (left) · gear (right) - in flow so grid doesn't overlap */}
        <div className="shrink-0 flex items-center justify-between px-4 pt-3 pb-1" style={{ zIndex: 2147483646 }}>
          <div className="flex items-center gap-3">
            <button
              onClick={(e) => { e.stopPropagation(); window.open('https://www.tabflow.tech', '_blank'); }}
              className="text-[11px] font-semibold text-white/40 tracking-wider uppercase hover:text-white/70 transition-colors cursor-pointer"
            >tab.flow</button>
            <span
              className="text-[10px] text-white/20 px-1.5 py-0.5 rounded-md"
              style={{ background: 'rgba(255,255,255,0.06)' }}
            >
              {s.displayTabs.length}
            </span>
            {!s.settings?.hideTodayTabs && <AnalyticsBar tabs={s.tabs} onSwitch={s.hide} />}
          </div>
          <button
            onClick={(e) => {
              e.stopPropagation();
              if (!showSettings) {
                chrome.runtime.sendMessage({ type: 'get-groq-usage' }).then((res) => {
                  if (res?.usage) setGroqUsage(res.usage);
                }).catch(() => {});
              }
              setShowSettings((p) => !p);
            }}
            className={`relative w-8 h-8 rounded-xl flex items-center justify-center transition-colors${
              (!authUser || !s.settings?.groqApiKey) && !showSettings ? ' tabflow-gear-glow' : ''
            }`}
            style={{
              background: showSettings ? 'rgba(255,255,255,0.12)' : 'rgba(255,255,255,0.06)',
              border: '1px solid rgba(255,255,255,0.10)',
              color: showSettings ? 'rgba(255,255,255,0.75)' : 'rgba(255,255,255,0.35)',
            }}
            title={(!authUser || !s.settings?.groqApiKey)
              ? 'Finish setup: sign in and add your Cerebras key'
              : 'Settings'}
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.75}
                d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"
              />
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.75} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
            </svg>
            {/* Setup reminder: sign in + Groq key not done yet */}
            {!showSettings && (!authUser || !s.settings?.groqApiKey) && (
              <span
                className="absolute tabflow-setup-dot"
                style={{
                  top: -3, right: -3, width: 10, height: 10, borderRadius: '50%',
                  background: '#38bdf8',
                }}
              />
            )}
          </button>
        </div>

        {/* Settings panel */}
        {showSettings && (
          <ErrorBoundary section="SettingsPanel">
          <SettingsPanel
            authUser={authUser}
            authLoading={authLoading}
            authError={authError}
            onSignIn={async () => {
              setAuthLoading(true);
              setAuthError(null);
              try {
                const res = await chrome.runtime.sendMessage({ type: 'sign-in' });
                if (res?.success) {
                  setAuthUser(res.tokenSet);
                } else {
                  setAuthError(res?.error || 'Sign-in failed');
                }
              } catch (e: any) {
                setAuthError(e?.message || 'Sign-in failed');
              } finally {
                setAuthLoading(false);
              }
            }}
            onSignOut={async () => {
              await chrome.runtime.sendMessage({ type: 'sign-out' });
              setAuthUser(null);
            }}
            settings={s.settings}
            onSettingChange={handleSettingChange}
            onClose={() => setShowSettings(false)}
            groqUsage={groqUsage}
          />
          </ErrorBoundary>
        )}

        {/* Tab grid - floats directly on backdrop */}
        <div className="flex-1 min-h-0 overflow-hidden px-6 pb-2">
          {s.isCommandMode ? (
            <ErrorBoundary section="CommandPalette">
              <CommandPalette
                query={s.commandQuery}
                commands={commands}
                onClose={() => s.setQuery('')}
              />
            </ErrorBoundary>
          ) : s.loading ? (
            <div
              className="flex flex-wrap gap-2 p-2 overflow-hidden"
              style={{ height: '100%' }}
              aria-hidden="true"
            >
              {Array.from({ length: 24 }).map((_, i) => (
                <div
                  key={i}
                  className="rounded-lg"
                  style={{
                    flex: '1 1 180px',
                    minWidth: 140,
                    height: 90,
                    background: 'rgba(255,255,255,0.04)',
                    border: '1px solid rgba(255,255,255,0.05)',
                    animation: `tabflowSkeleton 1.2s ease-in-out ${i * 30}ms infinite`,
                  }}
                />
              ))}
            </div>
          ) : (
            <ErrorBoundary section="TabGrid">
              <TabGrid
                tabs={s.displayTabs}
                selectedIndex={s.selectedIndex}
                selectedTabs={s.selectedTabs}
                bookmarkedUrls={s.bookmarkedUrls}
                duplicateUrls={s.duplicateUrls}
                notesMap={s.notesMap}
                actions={a}
                onColsComputed={onColsComputed}
                thumbnails={s.thumbnails}
                ogImages={s.ogImages}
                closingTabIds={s.closingTabIds}
                onContextMenuOpen={(x, y, items) => setCtxMenu({ x, y, items })}
                onEditGroup={(g) => s.setGroupEditor({ mode: 'edit', groupId: g.groupId, initialName: g.title, initialColor: g.color })}
              />
            </ErrorBoundary>
          )}
        </div>

        {/* Bottom section: workspaces + search - pinned to bottom */}
        <div className="shrink-0">
          <GroupSuggestions
            tabs={s.currentWindowId
              ? s.tabs.filter((t) => t.windowId === s.currentWindowId)
              : s.tabs}
            actions={a}
            selectedTabs={s.selectedTabs}
            groupFilter={s.groupFilter}
            aiEnabled={!!s.settings?.groqApiKey}
            onEditGroup={(g) => s.setGroupEditor({ mode: 'edit', groupId: g.groupId, initialName: g.title, initialColor: g.color })}
            onGroupFilterToggle={(gid) => s.setGroupFilter((prev) => {
              const next = new Set(prev);
              if (next.has(gid)) next.delete(gid);
              else next.add(gid);
              return next;
            })}
          />
          <ErrorBoundary section="WorkspaceSection">
            <WorkspaceSection key={wsRefreshKey} tabs={s.displayTabs} onRestore={s.hide} authUser={authUser} onRequestSignIn={() => setShowSettings(true)} addToast={s.addToast} />
          </ErrorBoundary>

          {agentResult && (
            <ErrorBoundary section="AiAgentPanel">
              <AiAgentPanel
                message={agentResult.message}
                actions={agentResult.actions}
                completedCount={completedCount}
                onDismiss={() => { setAgentResult(null); setAiMode(false); }}
                usage={groqUsage ?? undefined}
              />
            </ErrorBoundary>
          )}
          {aiPending && <AiThinkingBar />}

          <ErrorBoundary section="WindowStrip">
            <WindowStrip
              windows={s.otherWindows}
              currentWindowId={s.currentWindowId}
              actions={a}
            />
          </ErrorBoundary>

          <BottomBar
            query={aiMode ? aiQuery : s.query}
            onQueryChange={aiMode ? setAiQuery : s.setQuery}
            isAiMode={aiMode}
            onAiClick={() => { setAiMode((p) => !p); setAiQuery(''); }}
            onAiSubmit={handleAiSubmit}
            promptHistory={promptHistoryRef.current}
            focusSignal={searchFocusSignal}
          />
        </div>
      </div>

      {ctxMenu && (
        <ContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          items={ctxMenu.items}
          onClose={() => setCtxMenu(null)}
        />
      )}

      {s.undoToast && (
        <UndoToast
          key={s.undoToast.message}
          message={s.undoToast.message}
          onUndo={() => { a.undo(); }}
          onDismiss={() => s.setUndoToast(null)}
        />
      )}

      {s.toasts.map((t, i) => (
        <Toast
          key={t.id}
          {...t}
          index={i}
          onDismiss={(id) => s.setToasts((prev) => prev.filter((tt) => tt.id !== id))}
        />
      ))}
      {s.groupEditor && (s.groupEditor.mode === 'create' ? (
        <GroupEditor
          heading="Name this group"
          subheading={`These ${s.groupEditor.tabIds.length} tabs don't share an obvious theme, so we couldn't think of a name`}
          initialName={s.groupEditor.suggestedName}
          initialColor={s.groupEditor.suggestedColor}
          saveLabel="Create group"
          onCancel={() => s.setGroupEditor(null)}
          onSave={({ name, color }) => {
            const { tabIds } = s.groupEditor as { mode: 'create'; tabIds: number[]; suggestedName: string; suggestedColor: string };
            s.setGroupEditor(null);
            a.createGroupWithName(tabIds, name, color);
          }}
        />
      ) : (
        <GroupEditor
          heading="Rename group"
          initialName={s.groupEditor.initialName}
          initialColor={s.groupEditor.initialColor}
          saveLabel="Save"
          onCancel={() => s.setGroupEditor(null)}
          onSave={({ name, color }) => {
            const { groupId } = s.groupEditor as { mode: 'edit'; groupId: number; initialName: string; initialColor: string };
            s.setGroupEditor(null);
            a.updateGroup(groupId, name, color);
          }}
        />
      ))}
    </div>
    </DragProvider>
  );
}
