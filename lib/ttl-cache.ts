// A small in-memory cache for work that public URLs would otherwise repeat on
// every hit: the health checks and the public dashboard's aggregates (JOA.40).
// One entry per key, per process. Concurrent callers share the same pending
// promise. A rejected promise is dropped, so the next call retries.
// The store sits on globalThis so a route handler and a page, which Next may
// bundle separately, still share one copy.

type Entry = { at: number; value: Promise<unknown> };
const g = globalThis as typeof globalThis & { __jbTtlCache?: Map<string, Entry> };
const store = (g.__jbTtlCache ??= new Map());

export function cachedFor<T>(key: string, ttlMs: number, load: () => Promise<T>, now = Date.now()): Promise<T> {
  const hit = store.get(key);
  if (hit && now - hit.at < ttlMs) return hit.value as Promise<T>;
  const value = load();
  value.catch(() => {
    if (store.get(key)?.value === value) store.delete(key);
  });
  store.set(key, { at: now, value });
  return value;
}

// Tests only.
export function clearTtlCache(): void {
  store.clear();
}
