# Pre-Launch Quick Wins

Status legend: `[ ]` pending · `[~]` in progress · `[x]` done

## Tier 1 - fast, high impact

- [x] **1. Auto-open settings when `@` is pressed without a key** *(also fixes a current bug)*
  - In [HudOverlay.tsx](apps/extension/components/hud/HudOverlay.tsx) `handleAiSubmit`, on `res?.error === 'no-key'` call `setShowSettings(true)`. The setting panel's new GroqKeyCard becomes the immediate next thing the user sees.

- [x] **2. PostHog `ai.key_added` event**
  - Fire `track('ai.key_added')` in [SettingsPanel.tsx](apps/extension/components/hud/SettingsPanel.tsx) `GroqKeyCard` when validation succeeds. This is the most important conversion metric for the launch funnel.

- [x] **4. Welcome page Groq key section**
  - Add a "Want AI? Get a free Groq key (60 seconds)" block in [welcome/index.html](apps/extension/entrypoints/welcome/index.html). Numbered steps with a direct button to `console.groq.com/keys`.

## Tier 2 - half-day each

- [x] **5. Error boundary around the HUD**
  - New file [components/hud/ErrorBoundary.tsx](apps/extension/components/hud/ErrorBoundary.tsx). Wrap each major section in [HudOverlay.tsx](apps/extension/components/hud/HudOverlay.tsx) (TabGrid, AiAgentPanel, WorkspaceSection, AnalyticsBar, CommandPalette, SettingsPanel). One panel crashing must not unmount the rest.

- [x] **7. Grid loading skeleton (200 ms)**
  - In [TabGrid.tsx](apps/extension/components/hud/TabGrid.tsx), render grey placeholder cards for the first ~200 ms instead of the empty state. Smooths the HUD open animation.

## Tier 3 - full day each, high wow

- ~~**8. Light mode**~~ - removed per user; HUD stays dark-only.
  - Extract HUD colors into CSS custom properties in [content/style.css](apps/extension/entrypoints/content/style.css). Add `[data-theme="light"]` override. New `theme: 'dark' | 'light' | 'system'` setting. Toggle in SettingsPanel. Apply `data-theme` on shadow root in [content/index.tsx](apps/extension/entrypoints/content/index.tsx). Subscribe to `matchMedia('(prefers-color-scheme: light)')` for system mode.

- [x] **9. Drag tab onto another tab to create a group** *(gesture: hold Shift while dragging; dashed purple outline + "+ Group" badge appears on hover target; drop creates a group with both tabs)*
  - Already partly works for dropping onto group cards. Extend in [GridCard.tsx](apps/extension/components/hud/GridCard.tsx) + [useDragContext.ts](apps/extension/lib/hooks/useDragContext.ts): when dragging tab→tab, show a dashed accent border + "+ group" label, and on drop, call the existing `group-tabs` chrome.runtime action with both tabIds and a deterministic group name (e.g. shared domain or "New group").

## Out of scope (per user)

- ~~3. Onboarding pulse on the `?` icon~~ - skipped
- ~~6. Empty states with hints~~ - skipped
