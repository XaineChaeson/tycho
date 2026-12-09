import { useSyncExternalStore } from 'react';

type InboxMark = { until: number };
type Marks = Readonly<Record<string, InboxMark>>;
const storageKey = 'tycho.v1.inboxMarks';
const eventName = 'tycho-inbox-marks-changed';
const empty: Marks = {};

function snapshot(): string {
  try { return localStorage.getItem(storageKey) ?? ''; } catch { return ''; }
}

let previousRaw = '';
let previousMarks = empty;
function current(): Marks {
  const raw = snapshot();
  if (raw === previousRaw) return previousMarks;
  previousRaw = raw;
  previousMarks = empty;
  try {
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      previousMarks = Object.fromEntries(Object.entries(value).filter(([, mark]) =>
        mark && typeof mark === 'object' && Number.isFinite(mark.until)));
    }
  } catch { /* A discarded browser preference starts with an empty view. */ }
  return previousMarks;
}

function subscribe(notify: () => void) {
  function storage(event: StorageEvent) {
    if (!event.key || event.key === storageKey) notify();
  }
  window.addEventListener(eventName, notify);
  window.addEventListener('storage', storage);
  return () => {
    window.removeEventListener(eventName, notify);
    window.removeEventListener('storage', storage);
  };
}

export function useInboxMarks(): Marks {
  return useSyncExternalStore(subscribe, current, () => empty);
}

function save(marks: Marks) {
  const now = Date.now();
  const active = Object.entries(marks).filter(([, mark]) => mark.until > now);
  localStorage.setItem(storageKey, JSON.stringify(Object.fromEntries(active)));
  window.dispatchEvent(new Event(eventName));
}

export function markInbox(keys: string[], mark: InboxMark): () => void {
  const before = current();
  const next = { ...before };
  for (const key of keys) next[key] = mark;
  save(next);
  return () => {
    const restored = { ...current() };
    for (const key of keys) {
      const latest = restored[key];
      if (latest?.until !== mark.until) continue;
      if (before[key]) restored[key] = before[key];
      else delete restored[key];
    }
    save(restored);
  };
}
