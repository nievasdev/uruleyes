/**
 * The per-key cooldown limiter (cooldown-limiter.ts) behind POST /api/feedback: at most one event
 * per key per window (R-49). Pure: the clock and the storage are injected, no real timers.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { createCooldownLimiter, systemClock, type Clock } from "../comun/cooldown-limiter";

const WINDOW_MS = 90_000;
const ONE_SECOND_MS = 1_000;
const SWEEP_EVERY = 5_000;
/** A realistic epoch time: a clock at 0 would hide bugs where a stored timestamp is falsy. */
const START_MS = Date.parse("2026-12-01T00:00:00Z");

function fakeClock(): Clock & { advance(ms: number): void } {
  let now = START_MS;
  return {
    now: () => now,
    advance(ms: number) { now += ms; },
  };
}

function limiterWithClock() {
  const clock = fakeClock();
  const store = new Map<string, number>();
  const limiter = createCooldownLimiter({ windowMs: WINDOW_MS, clock, store });
  return { clock, store, limiter };
}

describe("createCooldownLimiter", () => {
  describe("a single key", () => {
    it("allows the first attempt", () => {
      const { limiter } = limiterWithClock();

      expect(limiter.tryAcquire("ip-a")).toEqual({ allowed: true });
    });

    it("blocks a second attempt inside the window and says how long to wait", () => {
      const { clock, limiter } = limiterWithClock();
      limiter.tryAcquire("ip-a");

      clock.advance(ONE_SECOND_MS);

      expect(limiter.tryAcquire("ip-a")).toEqual({ allowed: false, waitMs: WINDOW_MS - ONE_SECOND_MS });
    });

    it("allows it again once the whole window has passed", () => {
      const { clock, limiter } = limiterWithClock();
      limiter.tryAcquire("ip-a");

      clock.advance(WINDOW_MS);

      expect(limiter.tryAcquire("ip-a")).toEqual({ allowed: true });
    });

    it("does not restart the window on a blocked attempt", () => {
      const { clock, limiter } = limiterWithClock();
      limiter.tryAcquire("ip-a");
      clock.advance(ONE_SECOND_MS);
      limiter.tryAcquire("ip-a");

      clock.advance(WINDOW_MS - ONE_SECOND_MS);

      expect(limiter.tryAcquire("ip-a")).toEqual({ allowed: true });
    });
  });

  describe("several keys", () => {
    it("gives each key its own cooldown", () => {
      const { clock, limiter } = limiterWithClock();
      limiter.tryAcquire("ip-a");
      clock.advance(ONE_SECOND_MS);

      expect(limiter.tryAcquire("ip-b")).toEqual({ allowed: true });
      expect(limiter.tryAcquire("ip-a").allowed).toBe(false);
    });
  });

  describe("defaults", () => {
    afterEach(() => vi.useRealTimers());

    it("uses the system clock when none is given", () => {
      vi.useFakeTimers({ now: START_MS });

      expect(systemClock.now()).toBe(START_MS);
    });
  });

  describe("memory", () => {
    it("sweeps expired keys after every few thousand allowed attempts", () => {
      const { clock, store, limiter } = limiterWithClock();
      limiter.tryAcquire("old-key");
      clock.advance(WINDOW_MS);

      for (let i = 1; i < SWEEP_EVERY; i++) limiter.tryAcquire(`key-${i}`);

      expect(store.has("old-key")).toBe(false);
    });

    it("keeps the keys that are still cooling down when it sweeps", () => {
      const { clock, store, limiter } = limiterWithClock();
      clock.advance(WINDOW_MS);

      for (let i = 0; i < SWEEP_EVERY; i++) limiter.tryAcquire(`key-${i}`);

      expect(store.size).toBe(SWEEP_EVERY);
    });

    it("sweeps again after the next few thousand grants, not only the first time", () => {
      const { clock, store, limiter } = limiterWithClock();
      for (let i = 0; i < SWEEP_EVERY; i++) limiter.tryAcquire(`first-${i}`);
      limiter.tryAcquire("old-key");
      clock.advance(WINDOW_MS);

      for (let i = 1; i < SWEEP_EVERY; i++) limiter.tryAcquire(`second-${i}`);

      expect(store.has("old-key")).toBe(false);
    });

    it("does not sweep before reaching the threshold", () => {
      const { clock, store, limiter } = limiterWithClock();
      limiter.tryAcquire("old-key");
      clock.advance(WINDOW_MS);

      for (let i = 1; i < SWEEP_EVERY - 1; i++) limiter.tryAcquire(`key-${i}`);

      expect(store.has("old-key")).toBe(true);
    });
  });
});
