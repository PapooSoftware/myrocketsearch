// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Daily limit per person (Plan Section 8: requests per person and day). The
 * count lives in the store so a restart does not reset it.
 */

import { describe, expect, it } from "vitest";
import { MemoryStore } from "../../src/config/store.ts";
import { DailyLimiter } from "../../src/agent/limits.ts";

function at(iso: string): () => number {
  const fixed = Date.parse(iso);
  return () => fixed;
}

describe("DailyLimiter", () => {
  it("allows exactly the configured number and rejects the next one", () => {
    const limiter = new DailyLimiter({ state: new MemoryStore(), perDay: 2, now: at("2026-12-02T09:00:00Z") });
    expect(limiter.take("u1")).toEqual({ allowed: true, used: 1, remaining: 1 });
    expect(limiter.take("u1")).toEqual({ allowed: true, used: 2, remaining: 0 });
    expect(limiter.take("u1")).toEqual({ allowed: false, used: 2, remaining: 0 });
    expect(limiter.usedToday("u1")).toBe(2);
  });

  it("counts each person separately", () => {
    const limiter = new DailyLimiter({ state: new MemoryStore(), perDay: 1, now: at("2026-12-02T09:00:00Z") });
    expect(limiter.take("u1").allowed).toBe(true);
    expect(limiter.take("u1").allowed).toBe(false);
    expect(limiter.take("u2").allowed).toBe(true);
  });

  it("starts at zero again the next day and clears the previous day", () => {
    const state = new MemoryStore();
    let now = Date.parse("2026-12-02T23:59:00Z");
    const limiter = new DailyLimiter({ state, perDay: 1, now: () => now });
    expect(limiter.take("u1").allowed).toBe(true);
    expect(limiter.take("u1").allowed).toBe(false);

    now = Date.parse("2026-12-03T00:01:00Z");
    expect(limiter.take("u1")).toEqual({ allowed: true, used: 1, remaining: 0 });
    // The previous day's counter is gone, today's is there.
    const keys = state.list().map(([key]) => key);
    expect(keys).toContain("agent.daily.2026-12-03.u1");
    expect(keys.some((key) => key.startsWith("agent.daily.2026-12-02."))).toBe(false);
  });

  it("a limit of zero lets no request through", () => {
    const limiter = new DailyLimiter({ state: new MemoryStore(), perDay: 0, now: at("2026-12-02T09:00:00Z") });
    expect(limiter.take("u1").allowed).toBe(false);
  });

  it("refunds a request that never reached the model", () => {
    const limiter = new DailyLimiter({ state: new MemoryStore(), perDay: 2, now: at("2026-12-02T09:00:00Z") });
    expect(limiter.take("u1").used).toBe(1);
    limiter.refund("u1");
    expect(limiter.usedToday("u1")).toBe(0);
    // A second refund does not invent credit.
    limiter.refund("u1");
    expect(limiter.usedToday("u1")).toBe(0);
    expect(limiter.take("u1").used).toBe(1);
  });

  it("credits at most five runs per day", () => {
    const limiter = new DailyLimiter({ state: new MemoryStore(), perDay: 50, now: at("2026-12-02T09:00:00Z") });
    for (let index = 0; index < 8; index += 1) {
      limiter.take("u1");
      limiter.refund("u1");
    }
    // Five credits, three spent requests remain.
    expect(limiter.usedToday("u1")).toBe(3);
  });
});
