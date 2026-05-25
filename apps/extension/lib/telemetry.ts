/**
 * Hand-rolled PostHog telemetry.
 *
 * We don't use posthog-js because the HUD is injected into arbitrary host
 * pages (Gmail, Notion, etc.) via shadow DOM; the SDK touches document.head
 * and window globals, polluting the host page. A small `/capture` POST avoids
 * that risk.
 *
 * Privacy: only event names and small enums are sent. No URLs, no titles,
 * no prompt text.
 */

const POSTHOG_KEY = (import.meta as any).env?.WXT_POSTHOG_KEY ?? '';
const POSTHOG_HOST = (import.meta as any).env?.WXT_POSTHOG_HOST ?? 'https://us.i.posthog.com';

const DISTINCT_ID_KEY = 'tabflow_anon_id';
const QUEUE_KEY = 'tabflow_telemetry_queue';
const MAX_QUEUE = 100;

type Props = Record<string, string | number | boolean | null | undefined>;

interface QueuedEvent {
  event: string;
  properties: Props;
  timestamp: string;
}

let distinctIdCache: string | null = null;
let flushing = false;

export async function getDistinctId(): Promise<string> {
  if (distinctIdCache) return distinctIdCache;
  const result = await chrome.storage.local.get(DISTINCT_ID_KEY);
  let id = result[DISTINCT_ID_KEY] as string | undefined;
  if (!id) {
    id = crypto.randomUUID();
    await chrome.storage.local.set({ [DISTINCT_ID_KEY]: id });
  }
  distinctIdCache = id;
  return id;
}

async function drainQueue(): Promise<void> {
  if (flushing || !POSTHOG_KEY) return;
  flushing = true;
  try {
    const stored = await chrome.storage.local.get(QUEUE_KEY);
    const queue: QueuedEvent[] = stored[QUEUE_KEY] ?? [];
    if (queue.length === 0) return;

    const distinctId = await getDistinctId();
    const batch = queue.map((e) => ({
      event: e.event,
      properties: { ...e.properties, distinct_id: distinctId, $lib: 'tabflow-extension' },
      timestamp: e.timestamp,
    }));

    const res = await fetch(`${POSTHOG_HOST}/batch/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: POSTHOG_KEY, batch }),
    });

    if (res.ok) {
      await chrome.storage.local.set({ [QUEUE_KEY]: [] });
    }
    // On failure, leave the queue intact for next flush.
  } catch {
    // Network blip - try later.
  } finally {
    flushing = false;
  }
}

/**
 * Track an event. Buffers locally and flushes when online.
 * No-ops when WXT_POSTHOG_KEY isn't configured.
 */
export async function track(event: string, properties: Props = {}): Promise<void> {
  if (!POSTHOG_KEY) return;
  const stored = await chrome.storage.local.get(QUEUE_KEY);
  const queue: QueuedEvent[] = stored[QUEUE_KEY] ?? [];
  queue.push({ event, properties, timestamp: new Date().toISOString() });
  while (queue.length > MAX_QUEUE) queue.shift();
  await chrome.storage.local.set({ [QUEUE_KEY]: queue });
  drainQueue().catch(() => {});
}

if (typeof globalThis !== 'undefined' && 'addEventListener' in globalThis) {
  (globalThis as any).addEventListener?.('online', () => {
    drainQueue().catch(() => {});
  });
}
