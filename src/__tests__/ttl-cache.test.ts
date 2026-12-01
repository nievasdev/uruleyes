/**
 * The in-memory cache of norm and ruling pages (ttl-cache.ts, R-66, R-69): entries expire after a
 * time to live, and past the maximum size the least recently used one is dropped. Pure: the clock
 * is injected.
 */
import { describe, it, expect } from "vitest";
import { createTtlCache } from "../api/ttl-cache";
import type { Clock } from "../comun/cooldown-limiter";

const TTL_MS = 300_000;
const ONE_MS = 1;
const MAX_ENTRIES = 2;
const START_MS = Date.parse("2026-12-01T00:00:00Z");

function fakeClock(): Clock & { advance(ms: number): void } {
  let now = START_MS;
  return { now: () => now, advance(ms: number) { now += ms; } };
}

function cacheWithClock() {
  const clock = fakeClock();
  const cache = createTtlCache<string>({ ttlMs: TTL_MS, maxEntries: MAX_ENTRIES, clock });
  return { clock, cache };
}

describe("createTtlCache", () => {
  describe("expiry", () => {
    it("returns what was stored", () => {
      const { cache } = cacheWithClock();
      cache.set("ley-1", "page 1");

      expect(cache.get("ley-1")).toBe("page 1");
    });

    it("returns nothing for a key never stored", () => {
      const { cache } = cacheWithClock();

      expect(cache.get("ley-1")).toBeUndefined();
    });

    it("still returns it at exactly its time to live", () => {
      const { clock, cache } = cacheWithClock();
      cache.set("ley-1", "page 1");

      clock.advance(TTL_MS);

      expect(cache.get("ley-1")).toBe("page 1");
    });

    it("forgets it one millisecond after its time to live", () => {
      const { clock, cache } = cacheWithClock();
      cache.set("ley-1", "page 1");

      clock.advance(TTL_MS + ONE_MS);

      expect(cache.get("ley-1")).toBeUndefined();
    });

    it("frees the slot of an expired entry, so it does not push out a live one", () => {
      const { clock, cache } = cacheWithClock();
      cache.set("expired", "old");
      clock.advance(TTL_MS + ONE_MS);
      cache.get("expired");

      cache.set("ley-1", "page 1");
      cache.set("ley-2", "page 2");

      expect(cache.get("ley-1")).toBe("page 1");
    });

    it("renews the time to live when a key is stored again", () => {
      const { clock, cache } = cacheWithClock();
      cache.set("ley-1", "old");
      clock.advance(TTL_MS);
      cache.set("ley-1", "new");

      clock.advance(TTL_MS);

      expect(cache.get("ley-1")).toBe("new");
    });
  });

  describe("size", () => {
    it("drops the oldest entry when one more than the maximum is stored", () => {
      const { cache } = cacheWithClock();
      cache.set("ley-1", "page 1");
      cache.set("ley-2", "page 2");

      cache.set("ley-3", "page 3");

      expect(cache.get("ley-1")).toBeUndefined();
      expect(cache.get("ley-2")).toBe("page 2");
      expect(cache.get("ley-3")).toBe("page 3");
    });

    it("keeps every entry up to the maximum", () => {
      const { cache } = cacheWithClock();
      cache.set("ley-1", "page 1");
      cache.set("ley-2", "page 2");

      expect(cache.get("ley-1")).toBe("page 1");
      expect(cache.get("ley-2")).toBe("page 2");
    });

    it("treats a read as a use: the least recently used entry goes first", () => {
      const { cache } = cacheWithClock();
      cache.set("ley-1", "page 1");
      cache.set("ley-2", "page 2");
      cache.get("ley-1");

      cache.set("ley-3", "page 3");

      expect(cache.get("ley-1")).toBe("page 1");
      expect(cache.get("ley-2")).toBeUndefined();
    });
  });
});
