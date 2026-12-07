// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Daily limit per person (plan section 8: "requests per person and day").
 *
 * The limit lives in the store, not in process memory: a restart of the service
 * must not reset the count. The key holds day and person; counters of other days
 * are removed on the first access of the day, so that the store does not grow
 * without bound.
 */

import type { StateStore } from "../config/store.ts";

const PREFIX = "agent.daily.";
const DAY_KEY = "agent.daily.day";
const REFUND_PREFIX = "agent.refunds.";
/** At most this many runs per day are credited (abuse brake). */
const MAX_REFUNDS = 5;

export interface DailyLimitResult {
  allowed: boolean;
  used: number;
  remaining: number;
}

function dayOf(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

export class DailyLimiter {
  readonly #store: StateStore;
  readonly #perDay: number;
  readonly #now: () => number;

  constructor(options: { state: StateStore; perDay: number; now?: () => number }) {
    this.#store = options.state;
    this.#perDay = Math.max(0, Math.trunc(options.perDay));
    this.#now = options.now ?? Date.now;
  }

  /** Counts a request and says whether it is still within the daily frame. */
  take(userId: string): DailyLimitResult {
    const day = dayOf(this.#now());
    this.#cleanup(day);
    const key = `${PREFIX}${day}.${userId}`;
    const stored = Number(this.#store.get(key) ?? 0);
    const used = Number.isFinite(stored) && stored > 0 ? Math.trunc(stored) : 0;
    if (used >= this.#perDay) return { allowed: false, used, remaining: 0 };
    const next = used + 1;
    this.#store.set(key, String(next));
    return { allowed: true, used: next, remaining: this.#perDay - next };
  }

  usedToday(userId: string): number {
    const value = Number(this.#store.get(`${PREFIX}${dayOf(this.#now())}.${userId}`) ?? 0);
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
  }

  /**
   * Returns a counted request when the run never reached the model (for
   * instance: the person only had direct conversations). A provider outage
   * counts, by contrast: it cost the request. At most MAX_REFUNDS per day and
   * person are credited — a refund is not an endless loop.
   */
  refund(userId: string): void {
    const day = dayOf(this.#now());
    const used = this.usedToday(userId);
    if (used <= 0) return;
    const refundKey = `${REFUND_PREFIX}${day}.${userId}`;
    const refunds = Number(this.#store.get(refundKey) ?? 0);
    if (Number.isFinite(refunds) && refunds >= MAX_REFUNDS) return;
    const key = `${PREFIX}${day}.${userId}`;
    if (used <= 1) this.#store.delete(key);
    else this.#store.set(key, String(used - 1));
    this.#store.set(refundKey, String((Number.isFinite(refunds) ? refunds : 0) + 1));
  }

  #cleanup(day: string): void {
    if (this.#store.get(DAY_KEY) === day) return;
    const keep = `${PREFIX}${day}.`;
    const keepRefunds = `${REFUND_PREFIX}${day}.`;
    for (const [key] of this.#store.list()) {
      if (key.startsWith(PREFIX) && !key.startsWith(keep) && key !== DAY_KEY) this.#store.delete(key);
      if (key.startsWith(REFUND_PREFIX) && !key.startsWith(keepRefunds)) this.#store.delete(key);
    }
    this.#store.set(DAY_KEY, day);
  }
}
