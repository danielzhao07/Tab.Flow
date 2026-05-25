import { useEffect, useMemo, useRef, useState } from 'react';
import type { TabInfo } from '@/lib/types';
import type { TabActions } from '@/lib/hooks/useTabActions';
import type { SmartSuggestion, GroupAddSuggestion } from '@/lib/group-utils';
import { getDomain, getSmartSuggestions, getGroupAddSuggestions, looksLikeOwnerName } from '@/lib/group-utils';
import { useDragContext } from '@/lib/hooks/useDragContext';

const GROUP_COLORS: Record<string, string> = {
  blue: '#8ab4f8', cyan: '#78d9ec', green: '#81c995', yellow: '#fdd663',
  orange: '#fcad70', red: '#f28b82', pink: '#ff8bcb', purple: '#c58af9',
  grey: '#9aa0a6',
};

function colorNameFromHex(hex: string): string {
  for (const [name, value] of Object.entries(GROUP_COLORS)) {
    if (value === hex) return name;
  }
  return 'grey';
}

// Largest a single group should get. Groups can be sizeable when many tabs truly
// share a subject (e.g. lots of social-media tabs), but cap it so one group never
// swallows "too many" tabs.
const MAX_GROUP_SIZE = 12;

// Synonyms collapsed to one concept so same-category groups merge even when their
// labels differ ("Outlook Mail" + "Email" -> both carry "email"). Brand/provider
// words are left as-is.
const LABEL_SYNONYM: Record<string, string> = {
  mail: 'email', emails: 'email', inbox: 'email', webmail: 'email', gmail: 'email',
  videos: 'video', vids: 'video',
};
// When two groups merge and the only difference is a provider word, the clean
// category name wins (e.g. "Outlook Mail" + "Email" -> "Email").
const CANONICAL_DISPLAY: Record<string, string> = { email: 'Email', video: 'Videos' };

// Best-of-both merge for the hybrid grouping. The AI groups lead; subsequent
// groups (more AI, then heuristic) either MERGE into an existing same-concept
// group - growing it and keeping the cleaner category name - or are added as a
// new group for a gap. A tab lands in at most one group (first claim wins) and
// near-duplicate / same-category names never form a second pill.
function mergeHybrid(
  ai: SmartSuggestion[],
  heuristic: SmartSuggestion[],
  ungroupedIds: Set<number>,
): SmartSuggestion[] {
  const claimed = new Set<number>();
  const out: SmartSuggestion[] = [];
  const outTokens: Set<string>[] = []; // aligned with `out`, for dup/merge lookup
  const tokenize = (s: string) =>
    new Set([...s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)].map((w) => LABEL_SYNONYM[w] ?? w));
  // Two labels are near-duplicates when one's words are a subset of the other's
  // ("Docs" vs "React Docs", "Email" vs "Outlook Mail"). Token-subset, not
  // substring, so short names don't falsely collide (e.g. "AI" vs "Email").
  const isSubset = (a: Set<string>, b: Set<string>) => {
    for (const w of a) if (!b.has(w)) return false;
    return true;
  };
  const dupIndex = (toks: Set<string>) => {
    for (let i = 0; i < outTokens.length; i++) {
      const u = outTokens[i];
      const [small, big] = toks.size <= u.size ? [toks, u] : [u, toks];
      if (isSubset(small, big)) return i;
    }
    return -1;
  };
  // Pick the label to keep when group `incoming` merges into existing group `dup`.
  // Default to the MORE SPECIFIC (more words) label - "React Docs" beats "Docs" -
  // but if the shared concept has a canonical category name, that wins, so a bare
  // provider qualifier is dropped ("Outlook Mail" -> "Email").
  const chooseLabel = (incToks: Set<string>, incLabel: string, dupIdx: number) => {
    const exToks = outTokens[dupIdx];
    const small = incToks.size <= exToks.size ? incToks : exToks;
    if (small.size === 1) {
      const canonical = CANONICAL_DISPLAY[[...small][0]];
      if (canonical) return canonical;
    }
    return incToks.size > exToks.size ? incLabel : out[dupIdx].label;
  };

  const take = (groups: SmartSuggestion[]) => {
    for (const g of groups) {
      const ids = g.tabIds.filter((id) => ungroupedIds.has(id) && !claimed.has(id));
      if (ids.length < 2) continue;
      const toks = tokenize(g.label);
      if (toks.size === 0) continue;

      const dup = dupIndex(toks);
      if (dup >= 0) {
        // Same concept as an existing group: fold these tabs in (bigger group, up
        // to the cap) and keep the better name.
        const target = out[dup];
        target.label = chooseLabel(toks, g.label, dup);
        outTokens[dup] = new Set([...outTokens[dup], ...toks]);
        for (const id of ids) {
          if (target.tabIds.length >= MAX_GROUP_SIZE) break;
          claimed.add(id);
          target.tabIds.push(id);
        }
        continue;
      }

      const capped = ids.slice(0, MAX_GROUP_SIZE);
      capped.forEach((id) => claimed.add(id));
      outTokens.push(toks);
      out.push({ label: g.label, tabIds: capped });
    }
  };

  take(ai);
  take(heuristic);
  return out.slice(0, 8);
}

interface GroupSuggestionsProps {
  tabs: TabInfo[];
  actions: TabActions;
  selectedTabs?: Set<number>;
  groupFilter?: Set<number>;
  onGroupFilterToggle?: (groupId: number) => void;
  // When a Groq key is set, skip the heuristic and show AI-organized pills directly.
  aiEnabled?: boolean;
  // Pencil edit on an existing group pill - opens the rename/recolor editor.
  onEditGroup?: (g: { groupId: number; title: string; color: string }) => void;
}

export function GroupSuggestions({
  tabs, actions, selectedTabs, groupFilter, onGroupFilterToggle, aiEnabled, onEditGroup,
}: GroupSuggestionsProps) {
  const drag = useDragContext();
  const [hoveredId, setHoveredId] = useState<number | string | null>(null);
  const [suggestions, setSuggestions] = useState<SmartSuggestion[]>([]);
  const [addSuggestions, setAddSuggestions] = useState<GroupAddSuggestion[]>([]);
  // Cache of the AI's groups keyed by the ungrouped tab-id set. Re-renders for the
  // same set re-show the AI groups instead of letting the heuristic clobber them,
  // and we only message the background when the set actually changes.
  const aiCache = useRef<{ sig: string; groups: SmartSuggestion[] } | null>(null);
  const requestedSig = useRef<string>('');
  const [aiActive, setAiActive] = useState(false);

  useEffect(() => {
    const existingTitles = new Set<string>();
    for (const tab of tabs) {
      if (tab.groupId && tab.groupTitle) existingTitles.add(tab.groupTitle.toLowerCase());
    }
    const ungrouped = tabs.filter((t) => !t.groupId);
    const grouped = tabs.filter((t) => !!t.groupId);
    setAddSuggestions(getGroupAddSuggestions(ungrouped, grouped));

    const sig = ungrouped.map((t) => t.tabId).sort((a, b) => a - b).join(',');
    const heuristicGroups = getSmartSuggestions(ungrouped, existingTitles);

    // No key: heuristic only, no roundtrip.
    if (!aiEnabled) {
      setSuggestions(heuristicGroups);
      setAiActive(false);
      return;
    }

    // Re-show the cached hybrid result for this tab set instead of re-firing.
    if (aiCache.current?.sig === sig) {
      setSuggestions(aiCache.current.groups);
      setAiActive(true);
      return;
    }
    if (requestedSig.current === sig) return;
    requestedSig.current = sig;

    if (ungrouped.length < 2) { setSuggestions([]); return; }

    // Show the heuristic instantly so the bar is never blank, then let the AI
    // refine it (it's seeded with these same groups, so the swap is smooth).
    setSuggestions(heuristicGroups);
    setAiActive(false);

    console.log('[tabflow] get-group-suggestions: calling AI for', ungrouped.length, 'tabs');
    chrome.runtime
      .sendMessage({ type: 'get-group-suggestions' })
      .then((resp: { suggestions?: Array<{ label: string; tabIds: number[] }> }) => {
        if (requestedSig.current !== sig) return;
        const ungroupedIds = new Set(ungrouped.map((t) => t.tabId));
        const titleById = new Map(tabs.map((t) => [t.tabId, t.title ?? '']));
        const aiGroups = (resp?.suggestions ?? [])
          .map((g) => ({ label: g.label, tabIds: g.tabIds.filter((id) => ungroupedIds.has(id)) }))
          .filter((g) => g.label && g.tabIds.length >= 2)
          // Strip name-labels the AI produces too (e.g. "Daniel Zhao"); the
          // heuristic gap-fill then re-clusters those tabs under a real name.
          .filter((g) => !looksLikeOwnerName(g.label.toLowerCase(), g.tabIds.map((id) => titleById.get(id) ?? '')));
        console.log('[tabflow] AI returned', aiGroups.length, 'groups:', aiGroups.map((g) => g.label));
        if (aiGroups.length > 0) {
          // Best of both: AI leads, heuristic fills any gaps the AI left.
          const merged = mergeHybrid(aiGroups, heuristicGroups, ungroupedIds);
          aiCache.current = { sig, groups: merged };
          setSuggestions(merged);
          setAiActive(true);
        } else {
          // AI returned nothing - keep the heuristic already on screen.
          setSuggestions(heuristicGroups);
          setAiActive(false);
        }
      })
      .catch((err) => {
        console.warn('[tabflow] get-group-suggestions failed:', err);
        if (requestedSig.current === sig) {
          setSuggestions(heuristicGroups);
          setAiActive(false);
        }
      });
  }, [tabs, aiEnabled]);

  const existingGroups = useMemo(() => {
    const groups = new Map<number, { groupId: number; title: string; color: string; count: number }>();
    for (const tab of tabs) {
      if (!tab.groupId) continue;
      const existing = groups.get(tab.groupId);
      if (existing) existing.count++;
      else groups.set(tab.groupId, {
        groupId: tab.groupId,
        title: tab.groupTitle || getDomain(tab.url),
        color: GROUP_COLORS[tab.groupColor ?? ''] ?? '#9aa0a6',
        count: 1,
      });
    }
    return [...groups.values()].slice(0, 6);
  }, [tabs]);

  // Use intersection with current tabs - avoids stale IDs from closed tabs inflating the count
  const effectiveSelectedCount = tabs.filter((t) => selectedTabs?.has(t.tabId)).length;
  const hasMultiSelect = effectiveSelectedCount > 1;
  const hasGroupedInSelection = hasMultiSelect && tabs.some((t) => selectedTabs!.has(t.tabId) && !!t.groupId);

  if (suggestions.length === 0 && existingGroups.length === 0 && addSuggestions.length === 0 && !hasMultiSelect) return null;

  return (
    <div
      className="flex items-center gap-1.5 px-3 py-1.5 shrink-0 overflow-x-auto"
      style={{ borderTop: '1px solid rgba(255,255,255,0.04)', background: 'rgba(0,0,0,0.18)' }}
    >
      <span className="text-[9px] uppercase tracking-wider shrink-0 mr-1" style={{ color: aiActive ? 'rgba(120,180,255,0.75)' : 'rgba(255,255,255,0.2)' }}>
        {aiActive ? 'Groups · ai' : 'Groups'}
      </span>

      {/* Existing groups */}
      {existingGroups.map((g) => {
        const isActive = groupFilter?.has(g.groupId) ?? false;
        const isHovered = hoveredId === g.groupId;

        return (
          <div
            key={g.groupId}
            className="flex items-stretch shrink-0 rounded-md overflow-hidden"
            style={{
              height: 26,
              background: isHovered || isActive ? g.color + '18' : g.color + '0c',
              border: `1px solid ${isActive ? g.color + '55' : isHovered ? g.color + '40' : g.color + '22'}`,
              boxShadow: isHovered ? `0 0 16px ${g.color}55, 0 0 32px ${g.color}22` : 'none',
              transform: isHovered ? 'scale(1.06)' : undefined,
              transition: 'background 200ms, border-color 200ms, box-shadow 200ms, transform 200ms',
            }}
            onMouseEnter={() => setHoveredId(g.groupId)}
            onMouseLeave={() => setHoveredId(null)}
            onDragOver={(e) => { e.preventDefault(); setHoveredId(g.groupId); }}
            onDragLeave={() => setHoveredId(null)}
            onDrop={(e) => {
              e.preventDefault();
              setHoveredId(null);
              if (drag.dragTabId != null) {
                const ids = drag.dragTabIds.length > 0 ? drag.dragTabIds : [drag.dragTabId];
                actions.addToGroup(ids, g.groupId, g.title, colorNameFromHex(g.color));
              }
            }}
          >
            {/* Colored left bar */}
            <div style={{ width: 3, background: g.color, opacity: isActive ? 1 : 0.7, flexShrink: 0 }} />

            {/* Filter button */}
            <button
              className="flex items-center gap-2 px-2.5"
              style={{ outline: 'none', cursor: 'pointer' }}
              onClick={() => onGroupFilterToggle?.(g.groupId)}
              title={isActive ? `Clear filter` : `Show only "${g.title}" tabs`}
            >
              <span className="text-[11px] font-medium" style={{ color: isActive ? g.color : 'rgba(255,255,255,0.65)' }}>
                {g.title}
              </span>
              <span className="text-[10px]" style={{ color: 'rgba(255,255,255,0.25)' }}>
                {g.count}
              </span>
            </button>

            {/* Edit (rename + recolor) button */}
            {onEditGroup && (
              <button
                className="flex items-center justify-center px-1.5 transition-colors"
                style={{
                  borderLeft: '1px solid rgba(255,255,255,0.06)',
                  color: 'rgba(255,255,255,0.2)',
                  outline: 'none',
                  cursor: 'pointer',
                }}
                onMouseEnter={(e) => {
                  (e.currentTarget as HTMLElement).style.color = g.color;
                  (e.currentTarget as HTMLElement).style.background = g.color + '14';
                }}
                onMouseLeave={(e) => {
                  (e.currentTarget as HTMLElement).style.color = 'rgba(255,255,255,0.2)';
                  (e.currentTarget as HTMLElement).style.background = 'transparent';
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  onEditGroup({ groupId: g.groupId, title: g.title, color: colorNameFromHex(g.color) });
                }}
                title={`Rename or recolor "${g.title}"`}
              >
                <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z" />
                </svg>
              </button>
            )}

            {/* Dissolve button */}
            <button
              className="flex items-center justify-center px-2 transition-colors"
              style={{
                borderLeft: '1px solid rgba(255,255,255,0.06)',
                color: 'rgba(255,255,255,0.2)',
                outline: 'none',
                cursor: 'pointer',
              }}
              onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.color = '#f28b82'; (e.currentTarget as HTMLElement).style.background = 'rgba(242,139,130,0.12)'; }}
              onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.color = 'rgba(255,255,255,0.2)'; (e.currentTarget as HTMLElement).style.background = 'transparent'; }}
              onClick={() => actions.dissolveGroup(g.groupId)}
              title={`Ungroup all "${g.title}" tabs`}
            >
              <svg width="8" height="8" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
                <path d="M18 6L6 18M6 6l12 12" />
              </svg>
            </button>
          </div>
        );
      })}

      {/* Add-to-group suggestions */}
      {addSuggestions.length > 0 && existingGroups.length > 0 && (
        <div className="w-px h-3.5 bg-white/10 shrink-0 mx-0.5" />
      )}
      {addSuggestions.map((sg) => {
        const color = GROUP_COLORS[sg.groupColor] ?? '#9aa0a6';
        const isHovered = hoveredId === `add-${sg.groupId}`;
        return (
          <button
            key={`add-${sg.groupId}`}
            className="flex items-center gap-2 px-2.5 shrink-0 rounded-md transition-all"
            style={{
              height: 26,
              border: `1px solid ${isHovered ? color + '40' : color + '22'}`,
              background: isHovered ? color + '18' : color + '0c',
              boxShadow: isHovered ? `0 0 16px ${color}55, 0 0 32px ${color}22` : 'none',
              transform: isHovered ? 'scale(1.06)' : undefined,
              transition: 'background 200ms, border-color 200ms, box-shadow 200ms, transform 200ms',
              outline: 'none',
              cursor: 'pointer',
            }}
            onMouseEnter={() => setHoveredId(`add-${sg.groupId}`)}
            onMouseLeave={() => setHoveredId(null)}
            onDragOver={(e) => { e.preventDefault(); setHoveredId(`add-${sg.groupId}`); }}
            onDragLeave={() => setHoveredId(null)}
            onDrop={(e) => {
              e.preventDefault();
              setHoveredId(null);
              if (drag.dragTabId != null) {
                const ids = drag.dragTabIds.length > 0 ? drag.dragTabIds : [drag.dragTabId];
                actions.addToGroup(ids, sg.groupId, sg.groupTitle, sg.groupColor);
              }
            }}
            onClick={() => actions.addToGroup(sg.tabIds, sg.groupId, sg.groupTitle, sg.groupColor)}
            title={`Add ${sg.tabIds.length} tab${sg.tabIds.length > 1 ? 's' : ''} to "${sg.groupTitle}"`}
          >
            <span className="text-[11px] font-medium" style={{ color: isHovered ? color : 'rgba(255,255,255,0.55)' }}>
              + {sg.groupTitle}
            </span>
            <span className="text-[10px]" style={{ color: 'rgba(255,255,255,0.25)' }}>
              {sg.tabIds.length}
            </span>
          </button>
        );
      })}

      {/* Divider */}
      {(existingGroups.length > 0 || addSuggestions.length > 0) && (suggestions.length > 0 || hasMultiSelect) && (
        <div className="w-px h-3.5 bg-white/10 shrink-0 mx-0.5" />
      )}

      {/* Multi-select actions */}
      {hasMultiSelect && (
        <>
          <button
            className="flex items-center gap-1.5 px-2.5 shrink-0 rounded-md transition-all"
            style={{
              height: 26,
              border: '1px solid rgba(255,255,255,0.10)',
              background: hoveredId === 'group-sel' ? 'rgba(255,255,255,0.09)' : 'rgba(255,255,255,0.04)',
              boxShadow: hoveredId === 'group-sel' ? '0 0 8px rgba(255,255,255,0.08)' : 'none',
              transition: 'background 150ms, box-shadow 150ms',
              outline: 'none',
              cursor: 'pointer',
            }}
            onMouseEnter={() => setHoveredId('group-sel')}
            onMouseLeave={() => setHoveredId(null)}
            onClick={() => actions.groupSelectedTabs()}
            title={`Group ${effectiveSelectedCount} selected tabs`}
          >
            <span className="text-[11px] text-white/50">Group {effectiveSelectedCount}</span>
          </button>

          {hasGroupedInSelection && (
            <button
              className="flex items-center gap-1.5 px-2.5 shrink-0 rounded-md transition-all"
              style={{
                height: 26,
                border: '1px solid rgba(255,255,255,0.10)',
                background: hoveredId === 'ungroup-sel' ? 'rgba(255,255,255,0.09)' : 'rgba(255,255,255,0.04)',
                boxShadow: hoveredId === 'ungroup-sel' ? '0 0 8px rgba(255,255,255,0.08)' : 'none',
                transition: 'background 150ms, box-shadow 150ms',
                outline: 'none',
                cursor: 'pointer',
              }}
              onMouseEnter={() => setHoveredId('ungroup-sel')}
              onMouseLeave={() => setHoveredId(null)}
              onClick={() => actions.ungroupSelectedTabs()}
              title={`Ungroup ${effectiveSelectedCount} selected tabs`}
            >
              <span className="text-[11px] text-white/50">Ungroup</span>
            </button>
          )}
        </>
      )}

      {/* Smart suggestions */}
      {suggestions.map((sg) => (
        <button
          key={sg.label}
          className="flex items-center gap-2 px-2.5 shrink-0 rounded-md transition-all"
          style={{
            height: 26,
            border: '1px solid rgba(255,255,255,0.07)',
            background: hoveredId === sg.label ? 'rgba(255,255,255,0.07)' : 'rgba(255,255,255,0.03)',
            boxShadow: hoveredId === sg.label ? '0 0 16px rgba(255,255,255,0.12), 0 0 32px rgba(255,255,255,0.05)' : 'none',
            transform: hoveredId === sg.label ? 'scale(1.06)' : undefined,
            transition: 'background 200ms, box-shadow 200ms, transform 200ms',
            outline: 'none',
            cursor: 'pointer',
          }}
          onMouseEnter={() => setHoveredId(sg.label)}
          onMouseLeave={() => setHoveredId(null)}
          onDragOver={(e) => { e.preventDefault(); setHoveredId(sg.label); }}
          onDragLeave={() => setHoveredId(null)}
          onDrop={(e) => {
            e.preventDefault();
            setHoveredId(null);
            if (drag.dragTabId != null) {
              const ids = drag.dragTabIds.length > 0 ? drag.dragTabIds : [drag.dragTabId];
              const allIds = [...new Set([...sg.tabIds, ...ids])];
              actions.groupSuggestionTabs(allIds, sg.label);
            }
          }}
          onClick={() => actions.groupSuggestionTabs(sg.tabIds, sg.label)}
          title={`Group ${sg.tabIds.length} tabs → "${sg.label}"`}
        >
          <span className="text-[11px] text-white/35">{sg.label}</span>
          <span className="text-[10px] text-white/20">{sg.tabIds.length}</span>
        </button>
      ))}
    </div>
  );
}
