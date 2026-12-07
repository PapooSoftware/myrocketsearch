// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Shared counter per key (K-018): search, term suggestions and person
 * suggestions need the same brake. Until now it stood twice in the code, line
 * for line — a hardening on one copy would not have reached the other.
 *
 * What is checked is the window, the upper bound and what happens when the
 * table is full: then EXPIRED entries fall first, not simply the oldest.
 */

import { describe, expect, it } from "vitest";
import { perKeyLimiter } from "../../src/http/limiter.ts";

function clock(start = 1_000_000): { now: () => number; advance: (ms: number) => void } {
  let value = start;
  return { now: () => value, advance: (ms) => (value += ms) };
}

describe("perKeyLimiter", () => {
  it("allows up to the upper bound and blocks afterwards", () => {
    const time = clock();
    const allow = perKeyLimiter(2, 1000, time.now);
    expect(allow("a")).toBe(true);
    expect(allow("a")).toBe(true);
    expect(allow("a")).toBe(false);
  });

  it("separates the keys", () => {
    const time = clock();
    const allow = perKeyLimiter(1, 1000, time.now);
    expect(allow("a")).toBe(true);
    expect(allow("b")).toBe(true);
    expect(allow("a")).toBe(false);
  });

  it("opens again after the window expires", () => {
    const time = clock();
    const allow = perKeyLimiter(1, 1000, time.now);
    expect(allow("a")).toBe(true);
    expect(allow("a")).toBe(false);
    time.advance(1001);
    expect(allow("a")).toBe(true);
  });

  it("evicts expired entries first instead of foreign running counters", () => {
    // 10000 slots are the upper bound. A ring of made-up keys fills the
    // table; the running counter of "victim" must not be reset in the process,
    // otherwise the budget could be reopened from outside.
    const time = clock();
    const allow = perKeyLimiter(5, 60_000, time.now);
    expect(allow("victim")).toBe(true);
    time.advance(1000);
    for (let index = 0; index < 10_000; index += 1) allow(`flood-${index}`);
    // Another key forces an eviction; "victim" has not expired.
    time.advance(59_000);
    for (let index = 0; index < 4; index += 1) {
      expect(allow("victim"), "the running counter is preserved").toBe(true);
    }
    expect(allow("victim"), "and still blocks").toBe(false);
  });

  it("takes new keys again once the table has expired", () => {
    // Counter-check to the rejection: after the window the sweep has to make
    // room, otherwise the brake would stay shut for good after a full table.
    const time = clock();
    const allow = perKeyLimiter(2, 1_000, time.now);
    for (let index = 0; index < 10_000; index += 1) allow(`flood-${index}`);
    expect(allow("new")).toBe(false);
    time.advance(1_001);
    expect(allow("new"), "there is room again after the window").toBe(true);
  });

  it("rejects new keys when the table is full instead of evicting running ones", () => {
    // Fail closed: better a new key is briefly rejected than a ring of ids
    // resetting the counters of real people.
    const time = clock();
    const allow = perKeyLimiter(2, 60_000, time.now);
    expect(allow("victim")).toBe(true);
    for (let index = 0; index < 10_000; index += 1) allow(`flood-${index}`);
    expect(allow("new"), "full table without expired entries: reject").toBe(false);
  });
});
