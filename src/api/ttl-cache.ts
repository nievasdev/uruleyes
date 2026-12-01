/**
 * An in-memory cache with a time to live and a size cap: past `maxEntries`, the least recently
 * used entry is dropped (a read counts as a use; storing a key again renews its time but not its
 * place). Used for norm and ruling pages, which barely change.
 */
import { systemClock, type Clock } from "../comun/cooldown-limiter";

interface TtlCache<T> {
  get(key: string): T | undefined;
  set(key: string, value: T): void;
}

interface TtlCacheOptions {
  ttlMs: number;
  maxEntries: number;
  clock?: Clock;
}

export function createTtlCache<T>({ ttlMs, maxEntries, clock = systemClock }: TtlCacheOptions): TtlCache<T> {
  // A Map iterates in insertion order: the first key is always the least recently used one.
  const entries = new Map<string, { expiresAt: number; value: T }>();

  function get(key: string): T | undefined {
    const entry = entries.get(key);
    if (entry === undefined) return undefined;
    entries.delete(key);
    if (clock.now() > entry.expiresAt) return undefined;
    entries.set(key, entry);
    return entry.value;
  }

  function set(key: string, value: T): void {
    entries.set(key, { expiresAt: clock.now() + ttlMs, value });
    if (entries.size > maxEntries) entries.delete(entries.keys().next().value as string);
  }

  return { get, set };
}
