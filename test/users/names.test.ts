// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Display name of the person (card K-044).
 *
 * The rule itself is one line; what is checked is that it does the right thing in
 * both positions of the setting and that the reader of the setting fetches the
 * value only once per minute. test/users/names.integration.test.ts checks it
 * against a real MongoDB.
 */

import type { Db } from "mongodb";
import { describe, expect, it, vi } from "vitest";
import {
  MongoDisplayNames,
  personLabel,
  REAL_NAMES_ALWAYS,
  READ_TIMEOUT_MS,
  USE_REAL_NAME_SETTING,
  USERNAMES_ONLY,
} from "../../src/users/names.ts";

/** Controllable clock: the interval is measured, not waited out. */
function clock(start = 1_000_000): { now: () => number; advance: (ms: number) => void } {
  let current = start;
  return { now: () => current, advance: (ms: number) => (current += ms) };
}

interface Read {
  collection: string;
  filter: Record<string, unknown>;
}

/**
 * Stand-in for the collection: returns the document or throws. `reads` counts
 * the accesses so that the interval is testable.
 */
function fakeDb(answer: () => Promise<unknown>, reads: Read[] = []): Db {
  return {
    collection(name: string) {
      return {
        findOne: async (filter: Record<string, unknown>) => {
          reads.push({ collection: name, filter });
          return answer();
        },
      };
    },
  } as unknown as Db;
}

describe("personLabel", () => {
  it("names the display name with the setting enabled", () => {
    expect(personLabel(true, "Mira Sample", "mira")).toBe("Mira Sample");
  });

  it("falls back to the username with the setting enabled and no display name", () => {
    expect(personLabel(true, undefined, "mira")).toBe("mira");
    expect(personLabel(true, "", "mira")).toBe("mira");
  });

  it("names the username with the setting disabled, even when a display name is set", () => {
    expect(personLabel(false, "Mira Sample", "mira")).toBe("mira");
  });

  it("returns nothing without a username when the setting is off", () => {
    expect(personLabel(false, "Mira Sample", undefined)).toBeUndefined();
  });
});

describe("MongoDisplayNames", () => {
  it("reads the UI_Use_Real_Name document from rocketchat_settings", async () => {
    const reads: Read[] = [];
    const names = new MongoDisplayNames(fakeDb(async () => ({ value: true }), reads));
    expect(await names.useRealName()).toBe(true);
    expect(reads).toHaveLength(1);
    expect(reads[0]?.collection).toBe("rocketchat_settings");
    expect(reads[0]?.filter).toEqual({ _id: USE_REAL_NAME_SETTING });
  });

  it("counts as off when the value is false", async () => {
    const names = new MongoDisplayNames(fakeDb(async () => ({ value: false })));
    expect(await names.useRealName()).toBe(false);
  });

  it("counts as off when the value stands as the text false", async () => {
    const names = new MongoDisplayNames(fakeDb(async () => ({ value: "false" })));
    expect(await names.useRealName()).toBe(false);
  });

  it('takes "true" as text like an enabled field', async () => {
    const names = new MongoDisplayNames(fakeDb(async () => ({ value: "true" })));
    expect(await names.useRealName()).toBe(true);
  });

  it("counts as off when the document is missing", async () => {
    const names = new MongoDisplayNames(fakeDb(async () => null));
    expect(await names.useRealName()).toBe(false);
  });

  it("counts as off when the value is empty (as measured for settings/Language)", async () => {
    const names = new MongoDisplayNames(fakeDb(async () => ({ value: "" })));
    expect(await names.useRealName()).toBe(false);
  });

  it("reads only once within the interval", async () => {
    const reads: Read[] = [];
    const { now, advance } = clock();
    const names = new MongoDisplayNames(fakeDb(async () => ({ value: true }), reads), { cacheSeconds: 60, now });
    await names.useRealName();
    advance(59_000);
    await names.useRealName();
    expect(reads).toHaveLength(1);
  });

  it("reads again after the interval expires", async () => {
    const reads: Read[] = [];
    const { now, advance } = clock();
    let value = true;
    const names = new MongoDisplayNames(fakeDb(async () => ({ value }), reads), { cacheSeconds: 60, now });
    expect(await names.useRealName()).toBe(true);
    value = false;
    advance(61_000);
    expect(await names.useRealName()).toBe(false);
    expect(reads).toHaveLength(2);
  });

  it("reads anew per request when the interval is 0", async () => {
    const reads: Read[] = [];
    const names = new MongoDisplayNames(fakeDb(async () => ({ value: true }), reads), { cacheSeconds: 0 });
    await names.useRealName();
    await names.useRealName();
    expect(reads).toHaveLength(2);
  });

  it("shares a running read between concurrent calls", async () => {
    const reads: Read[] = [];
    const names = new MongoDisplayNames(fakeDb(async () => ({ value: true }), reads));
    await Promise.all([names.useRealName(), names.useRealName(), names.useRealName()]);
    expect(reads).toHaveLength(1);
  });

  it("counts as off on a read error and does not throw", async () => {
    const names = new MongoDisplayNames(
      fakeDb(async () => {
        throw new Error("connection lost");
      }),
    );
    expect(await names.useRealName()).toBe(false);
  });

  it("keeps the last read value on a read error", async () => {
    const reads: Read[] = [];
    const { now, advance } = clock();
    let fail = false;
    const names = new MongoDisplayNames(
      fakeDb(async () => {
        if (fail) throw new Error("connection lost");
        return { value: true };
      }, reads),
      { cacheSeconds: 60, now },
    );
    expect(await names.useRealName()).toBe(true);
    fail = true;
    advance(61_000);
    expect(await names.useRealName()).toBe(true);
  });
});

describe("REAL_NAMES_ALWAYS", () => {
  it("switches the setting on: that is the default for sources without wiring", async () => {
    expect(await REAL_NAMES_ALWAYS.useRealName()).toBe(true);
  });
});

/**
 * Two security findings of the check (5.4) on the new reader.
 *
 * 1. If the access to the collection already throws (synchronously, before the
 *    first await), the shared read must not hang — otherwise the process never
 *    reads again until the restart.
 * 2. A read error is reported so that "setting off" and "not readable" are
 *    distinguishable in operation.
 */
describe("MongoDisplayNames: error path", () => {
  it("keeps reading after a synchronous error on collection access", async () => {
    let attempts = 0;
    const db = {
      collection: () => {
        attempts += 1;
        if (attempts === 1) throw new Error("collection not readable");
        return { findOne: async () => ({ value: true }) };
      },
    } as unknown as Db;
    const names = new MongoDisplayNames(db, { cacheSeconds: 0 });
    expect(await names.useRealName(), "the first attempt falls back to off").toBe(false);
    expect(await names.useRealName(), "the second attempt reads again").toBe(true);
    expect(attempts).toBe(2);
  });

  it("reports a read error per read attempt", async () => {
    const seen: Array<{ message: string; error: unknown }> = [];
    const { now, advance } = clock();
    const names = new MongoDisplayNames(
      fakeDb(async () => {
        throw new Error("connection lost");
      }),
      { cacheSeconds: 60, now, report: (message, error) => seen.push({ message, error }) },
    );
    await names.useRealName();
    expect(seen, "one read attempt yields one report").toHaveLength(1);
    expect(seen[0]?.message, "the report names the setting").toContain(USE_REAL_NAME_SETTING);
    expect(String(seen[0]?.error), "the error comes along").toContain("connection lost");
    advance(61_000);
    await names.useRealName();
    expect(seen, "after the interval the next read attempt reports again").toHaveLength(2);
  });

  it("does not repeat a read error within the interval", async () => {
    // Otherwise every request would carry a read attempt that waits up to the
    // driver limit without a reachable database.
    const reads: Read[] = [];
    const { now, advance } = clock();
    const names = new MongoDisplayNames(
      fakeDb(async () => {
        throw new Error("connection lost");
      }, reads),
      { cacheSeconds: 60, now },
    );
    expect(await names.useRealName()).toBe(false);
    advance(59_000);
    expect(await names.useRealName()).toBe(false);
    expect(reads, "no second read attempt within the interval").toHaveLength(1);
    advance(2_000);
    expect(await names.useRealName()).toBe(false);
    expect(reads, "reading resumes after the interval").toHaveLength(2);
  });

  it("reports nothing when the value is enabled", async () => {
    const seen: string[] = [];
    const names = new MongoDisplayNames(fakeDb(async () => ({ value: true })), {
      report: (message) => seen.push(message),
    });
    await names.useRealName();
    expect(seen).toEqual([]);
  });
});

describe("USERNAMES_ONLY", () => {
  it("is the default without wiring: a forgotten source shows the username", async () => {
    expect(await USERNAMES_ONLY.useRealName()).toBe(false);
  });
});

/**
 * Upper bound of a read attempt (finding of the follow-up check, K-044).
 *
 * Without a reachable database the driver waits up to 30 s. The search path
 * otherwise manages without MongoDB, so a display setting must not hold it up
 * that long: after the own limit the fallback applies.
 */
describe("MongoDisplayNames: time limit", () => {
  it("aborts a hanging read attempt after the limit and falls back to off", async () => {
    vi.useFakeTimers();
    try {
      const reads: Read[] = [];
      const names = new MongoDisplayNames(fakeDb(() => new Promise(() => undefined), reads), { cacheSeconds: 0 });
      const pending = names.useRealName();
      await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
      expect(await pending, "after the limit off applies").toBe(false);
      expect(reads, "the attempt ran exactly once").toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a successful read attempt does not wait for the limit", async () => {
    const names = new MongoDisplayNames(fakeDb(async () => ({ value: true })));
    expect(await names.useRealName()).toBe(true);
  });
});
