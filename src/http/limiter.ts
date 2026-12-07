// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Per-key counters for the route throttles.
 *
 * Search, term suggestions and person suggestions need the same brake; before
 * this it stood twice in the code, line for line identical. A hardening on one
 * copy would not have reached the other.
 *
 * The table has an upper bound. When it is full, the entries whose window has
 * expired fall first — otherwise a ring of invented keys could displace the
 * running counters of real people and reopen their budget.
 */

/** Counters the service keeps; beyond that it is swept. */
const ENTRIES = 10_000;

export function perKeyLimiter(
  max: number,
  windowMs: number,
  now: () => number = Date.now,
): (key: string) => boolean {
  const hits = new Map<string, { count: number; reset: number }>();
  const sweep = (at: number): void => {
    for (const [key, entry] of hits) {
      if (entry.reset < at) hits.delete(key);
    }
  };
  return (key) => {
    const at = now();
    const entry = hits.get(key);
    if (entry === undefined || at > entry.reset) {
      if (hits.size >= ENTRIES && !hits.has(key)) {
        sweep(at);
        // When the table stays full, the new key is rejected: better to lock
        // briefly than to reset the running counters of others.
        if (hits.size >= ENTRIES) return false;
      }
      hits.set(key, { count: 1, reset: at + windowMs });
      return true;
    }
    if (entry.count >= max) return false;
    entry.count += 1;
    return true;
  };
}
