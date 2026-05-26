import {
  pushWorkspaceToCloud,
  updateWorkspaceInCloud,
  deleteWorkspaceFromCloud,
  fetchWorkspacesFromCloud,
} from './api-client';

export interface Workspace {
  id: string;
  name: string;
  createdAt: number;
  tabs: { title: string; url: string; faviconUrl: string; groupTitle?: string; groupColor?: string }[];
}

const WORKSPACES_KEY = 'tabflow_workspaces';

export async function getWorkspaces(): Promise<Workspace[]> {
  const result = await chrome.storage.local.get(WORKSPACES_KEY);
  return result[WORKSPACES_KEY] || [];
}

export async function saveWorkspace(name: string, tabs: Workspace['tabs']): Promise<Workspace> {
  const workspace: Workspace = {
    id: crypto.randomUUID(),
    name,
    createdAt: Date.now(),
    tabs,
  };

  const workspaces = await getWorkspaces();
  workspaces.unshift(workspace);
  await chrome.storage.local.set({ [WORKSPACES_KEY]: workspaces });
  // Push to the cloud so it survives uninstall/reinstall + restores on other
  // devices when signed in. Fire-and-forget: never block the local save.
  pushWorkspaceToCloud(workspace).catch(() => {});
  return workspace;
}

export async function updateWorkspace(id: string, tabs: Workspace['tabs']): Promise<Workspace | null> {
  const workspaces = await getWorkspaces();
  const idx = workspaces.findIndex((w) => w.id === id);
  if (idx === -1) return null;
  workspaces[idx] = { ...workspaces[idx], tabs, createdAt: Date.now() };
  await chrome.storage.local.set({ [WORKSPACES_KEY]: workspaces });
  updateWorkspaceInCloud(id, { tabs }).catch(() => {});
  return workspaces[idx];
}

export async function renameWorkspace(id: string, name: string): Promise<Workspace | null> {
  const workspaces = await getWorkspaces();
  const idx = workspaces.findIndex((w) => w.id === id);
  if (idx === -1) return null;
  workspaces[idx] = { ...workspaces[idx], name };
  await chrome.storage.local.set({ [WORKSPACES_KEY]: workspaces });
  updateWorkspaceInCloud(id, { name }).catch(() => {});
  return workspaces[idx];
}

export async function deleteWorkspace(id: string): Promise<void> {
  const workspaces = await getWorkspaces();
  const filtered = workspaces.filter((w) => w.id !== id);
  await chrome.storage.local.set({ [WORKSPACES_KEY]: filtered });
  deleteWorkspaceFromCloud(id).catch(() => {});
}

/**
 * On sign-in, restore this account's workspaces from the cloud - the fix for
 * "uninstall + reinstall loses my workspaces." Replaces the local set with the
 * account's cloud set (so a different account shows its own, not a leftover
 * one). No-ops on fetch failure so a transient network/auth error never wipes
 * local workspaces. Does NOT re-push (we just read them back).
 */
export async function restoreWorkspacesFromCloud(): Promise<void> {
  let cloud;
  try {
    cloud = await fetchWorkspacesFromCloud();
  } catch {
    return; // best-effort: leave local workspaces untouched on failure
  }
  const restored: Workspace[] = cloud
    .map((w) => ({
      id: w.id,
      name: w.name,
      createdAt: w.createdAt ? new Date(w.createdAt).getTime() : Date.now(),
      tabs: (w.tabs ?? []).map((t) => ({
        title: t.title,
        url: t.url,
        faviconUrl: t.faviconUrl ?? '',
        groupTitle: t.groupTitle,
        groupColor: t.groupColor,
      })),
    }))
    .sort((a, b) => b.createdAt - a.createdAt); // newest first, matching local order
  await chrome.storage.local.set({ [WORKSPACES_KEY]: restored });
}

/**
 * Lightweight refresh used on HUD open so an already-signed-in second device
 * picks up workspaces added/edited elsewhere. Unlike restoreWorkspacesFromCloud,
 * this MERGES: cloud is authoritative for shared ids (latest name/tabs), but
 * local-only workspaces are kept - so a workspace the user just saved (whose
 * push may still be in flight) is never clobbered by a stale cloud snapshot.
 * Deletions from other devices propagate only on full sign-in, not via this
 * refresh - an acceptable trade for never losing in-flight local data.
 * No-ops on fetch failure.
 */
export async function refreshWorkspacesFromCloud(): Promise<void> {
  let cloud;
  try {
    cloud = await fetchWorkspacesFromCloud();
  } catch {
    return;
  }
  const local = await getWorkspaces();
  const byId = new Map<string, Workspace>(local.map((w) => [w.id, w]));
  for (const w of cloud) {
    const existing = byId.get(w.id);
    byId.set(w.id, {
      id: w.id,
      name: w.name,
      createdAt: w.createdAt ? new Date(w.createdAt).getTime() : (existing?.createdAt ?? Date.now()),
      tabs: (w.tabs ?? []).map((t) => ({
        title: t.title,
        url: t.url,
        faviconUrl: t.faviconUrl ?? '',
        groupTitle: t.groupTitle,
        groupColor: t.groupColor,
      })),
    });
  }
  const merged = [...byId.values()].sort((a, b) => b.createdAt - a.createdAt);
  await chrome.storage.local.set({ [WORKSPACES_KEY]: merged });
}
