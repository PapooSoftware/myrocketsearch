// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Schedule of the reconcile run (K-012): the setting `reconcile.time` names a
 * time of day (local time) or "off". What is checked here is the pure
 * arithmetic; the run itself is called by the indexer.
 */

import { describe, expect, it } from "vitest";
import { MemoryStore } from "../../src/config/store.ts";
import { loadSettings, validateSetting } from "../../src/config/settings.ts";
import { nextReconcileAt, startReconcileSchedule } from "../../src/index/reconcile.ts";

describe("reconcile.time", () => {
  it("is 03:30 by default", () => {
    expect(loadSettings({}, new MemoryStore()).reconcile.time).toBe("03:30");
  });

  it("accepts a time of day and writes it with two digits", () => {
    expect(loadSettings({ RCSEARCH_RECONCILE_TIME: "3:05" }, new MemoryStore()).reconcile.time).toBe("03:05");
    // A single-digit minute too: a stored value from before the check must not
    // lock out the start.
    expect(loadSettings({ RCSEARCH_RECONCILE_TIME: "3:5" }, new MemoryStore()).reconcile.time).toBe("03:05");
  });

  it("accepts off as the switch-off", () => {
    expect(loadSettings({ RCSEARCH_RECONCILE_TIME: "off" }, new MemoryStore()).reconcile.time).toBe("off");
  });

  it("rejects whatever is not a time of day", () => {
    // The value drives a timer; a typo should show up at start-up and not fall
    // into a silent default.
    for (const value of ["25:00", "03:60", "3", "half four", "03:30:00"]) {
      expect(() => validateSetting("reconcile.time", value)).toThrow(/reconcile\.time/);
    }
  });
});

describe("nextReconcileAt", () => {
  it("takes today when the time of day is still ahead", () => {
    const now = new Date(2026, 11, 2, 1, 0, 0);
    expect(nextReconcileAt(now, "03:30")?.getHours()).toBe(3);
    expect(nextReconcileAt(now, "03:30")?.getDate()).toBe(2);
  });

  it("takes tomorrow when the time of day has passed", () => {
    const now = new Date(2026, 11, 2, 10, 0, 0);
    const next = nextReconcileAt(now, "03:30");
    expect(next?.getDate()).toBe(3);
    expect(next?.getHours()).toBe(3);
  });

  it("stays without a point in time on off", () => {
    expect(nextReconcileAt(new Date(), "off")).toBeUndefined();
  });

  it("across the month and year boundary", () => {
    const now = new Date(2026, 11, 31, 23, 0, 0);
    const next = nextReconcileAt(now, "00:15");
    expect(next?.getMonth()).toBe(0);
    expect(next?.getFullYear()).toBe(2027);
    expect(next?.getDate()).toBe(1);
  });
});

describe("startReconcileSchedule", () => {
  it("runs the job and schedules the next one", async () => {
    let runs = 0;
    const timers: Array<{ fire: () => void; delay: number }> = [];
    const schedule = startReconcileSchedule({
      time: "03:30",
      run: async () => {
        runs += 1;
      },
      now: () => new Date(2026, 11, 2, 1, 0, 0),
      setTimer: (fire, delay) => {
        timers.push({ fire, delay });
        return timers.length;
      },
      clearTimer: () => undefined,
    });
    expect(timers).toHaveLength(1);
    expect(timers[0]?.delay).toBe(150 * 60 * 1000);
    timers[0]?.fire();
    await new Promise((resolve) => setImmediate(resolve));
    expect(runs).toBe(1);
    // After the run the next point in time is set.
    expect(timers.length).toBeGreaterThan(1);
    await schedule.close();
  });

  it("an error in the run does not end the schedule", async () => {
    let runs = 0;
    const reported: string[] = [];
    const timers: Array<{ fire: () => void; delay: number }> = [];
    const schedule = startReconcileSchedule({
      time: "03:30",
      run: async () => {
        runs += 1;
        throw new Error("OpenSearch gone");
      },
      report: (message) => reported.push(message),
      now: () => new Date(2026, 11, 2, 1, 0, 0),
      setTimer: (fire, delay) => {
        timers.push({ fire, delay });
        return timers.length;
      },
      clearTimer: () => undefined,
    });
    timers[0]?.fire();
    await new Promise((resolve) => setImmediate(resolve));
    expect(runs).toBe(1);
    expect(reported.join(" ")).toMatch(/reconcile/);
    expect(timers.length).toBeGreaterThan(1);
    await schedule.close();
  });

  it("nothing is scheduled on off", async () => {
    const timers: unknown[] = [];
    const schedule = startReconcileSchedule({
      time: "off",
      run: async () => undefined,
      setTimer: (fire, delay) => {
        timers.push({ fire, delay });
        return timers.length;
      },
      clearTimer: () => undefined,
    });
    expect(timers).toEqual([]);
    expect(schedule.nextAt()).toBeUndefined();
    await schedule.close();
  });

  it("catches up on a missed run at start-up", async () => {
    // Restart after the time of day: the comparison with the last scheduled
    // point in time recognizes the missed run, even if it was only minutes ago.
    const timers: Array<{ fire: () => void; delay: number }> = [];
    const schedule = startReconcileSchedule({
      time: "03:30",
      run: async () => undefined,
      now: () => new Date(2026, 11, 2, 3, 35, 0),
      lastRunAt: () => new Date(2026, 11, 1, 3, 30, 0).getTime(),
      setTimer: (fire, delay) => {
        timers.push({ fire, delay });
        return timers.length;
      },
      clearTimer: () => undefined,
    });
    expect(timers[0]?.delay).toBe(0);
    await schedule.close();
  });

  it("catches up on nothing when the last run lies after the last point in time", async () => {
    const timers: Array<{ fire: () => void; delay: number }> = [];
    const schedule = startReconcileSchedule({
      time: "03:30",
      run: async () => undefined,
      now: () => new Date(2026, 11, 2, 10, 0, 0),
      lastRunAt: () => new Date(2026, 11, 2, 4, 0, 0).getTime(),
      setTimer: (fire, delay) => {
        timers.push({ fire, delay });
        return timers.length;
      },
      clearTimer: () => undefined,
    });
    // The next run is tomorrow 03:30, not right away.
    expect(timers[0]?.delay).toBe(Math.ceil(new Date(2026, 11, 3, 3, 30, 0).getTime() - new Date(2026, 11, 2, 10, 0, 0).getTime()));
    await schedule.close();
  });

  it("catches up on nothing on off", async () => {
    const timers: Array<{ fire: () => void; delay: number }> = [];
    const schedule = startReconcileSchedule({
      time: "off",
      run: async () => undefined,
      now: () => new Date(2026, 11, 2, 10, 0, 0),
      lastRunAt: () => new Date(2026, 11, 1, 3, 30, 0).getTime(),
      setTimer: (fire, delay) => {
        timers.push({ fire, delay });
        return timers.length;
      },
      clearTimer: () => undefined,
    });
    expect(timers).toEqual([]);
    await schedule.close();
  });

  it("close waits for a running reconcile to finish", async () => {
    // Cutting in the middle of a room left an empty room behind: closing means
    // waiting here, not cutting off.
    let done = false;
    const timers: Array<{ fire: () => void; delay: number }> = [];
    const schedule = startReconcileSchedule({
      time: "03:30",
      run: async () => {
        await new Promise((resolve) => setImmediate(resolve));
        done = true;
      },
      now: () => new Date(2026, 11, 2, 1, 0, 0),
      setTimer: (fire, delay) => {
        timers.push({ fire, delay });
        return timers.length;
      },
      clearTimer: () => undefined,
    });
    timers[0]?.fire();
    await schedule.close();
    expect(done).toBe(true);
  });
});
