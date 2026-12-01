/**
 * In-memory cooldown per key: at most one event per key per window. Used by POST /api/feedback
 * (one vote per hashed IP every 90 s). Unlike the per-IP rate limit in middleware.ts, which counts
 * N requests per window, this allows a single event and makes the key wait.
 */

export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

type CooldownResult = { allowed: true } | { allowed: false; waitMs: number };

interface CooldownLimiter {
  /** Takes the key's slot if it is free; a blocked attempt records nothing. */
  tryAcquire(key: string): CooldownResult;
}

interface CooldownOptions {
  windowMs: number;
  clock?: Clock;
  /** Last allowed attempt per key. Injected so callers (and tests) can see what it holds. */
  store?: Map<string, number>;
}

/** Keys that never come back would stay forever: expired ones are swept every this many grants. */
const SWEEP_EVERY_GRANTS = 5_000;

interface CooldownState {
  readonly windowMs: number;
  readonly clock: Clock;
  readonly store: Map<string, number>;
  grantsSinceSweep: number;
}

export function createCooldownLimiter({
  windowMs,
  clock = systemClock,
  store = new Map<string, number>(),
}: CooldownOptions): CooldownLimiter {
  const state: CooldownState = { windowMs, clock, store, grantsSinceSweep: 0 };
  return { tryAcquire: key => tryAcquire(state, key) };
}

function tryAcquire(state: CooldownState, key: string): CooldownResult {
  const now = state.clock.now();
  const elapsedMs = now - (state.store.get(key) ?? Number.NEGATIVE_INFINITY);
  if (elapsedMs < state.windowMs) return { allowed: false, waitMs: state.windowMs - elapsedMs };
  grant(state, key);
  return { allowed: true };
}

/** Records the attempt and, every few thousand grants, forgets the keys that already expired. */
function grant(state: CooldownState, key: string): void {
  const now = state.clock.now();
  state.store.set(key, now);
  state.grantsSinceSweep++;
  if (state.grantsSinceSweep < SWEEP_EVERY_GRANTS) return;
  sweepExpired(state.store, now - state.windowMs);
  state.grantsSinceSweep = 0;
}

/** Deletes every key whose last attempt is at or before `expiredUpTo`. */
function sweepExpired(store: Map<string, number>, expiredUpTo: number): void {
  for (const [key, lastAttempt] of store) {
    if (lastAttempt <= expiredUpTo) store.delete(key);
  }
}
