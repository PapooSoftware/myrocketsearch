// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The slot for the last agent run (2.0.0 point 1).
 *
 * The click on "Save search" is the only write; until then the history of a
 * run lives in memory, keyed by the search scope it belongs to. What is checked
 * here is that exactly the last run of exactly that scope leaves the slot, that
 * a foreign scope finds nothing, and that the slot does not grow without bound.
 */

import { describe, expect, it } from "vitest";
import { memoryPendingAgents } from "../../src/saved/pending.ts";
import type { SavedScope } from "../../src/saved/store.ts";

function scope(overrides: Partial<SavedScope> = {}): SavedScope {
  return {
    q: "Invoice",
    rooms: [],
    authors: [],
    authorsFree: [],
    after: "",
    before: "",
    hasFile: false,
    threads: "include",
    sort: "newest",
    ...overrides,
  };
}

const history = { question: "How high was the invoice?", answer: "120 euros [1].", citations: [{ n: 1, id: "m-1" }] };

describe("pending agent runs", () => {
  it("drops a slot that is older than the time limit", () => {
    // A run from hours ago belongs to a search the person has left; attaching it
    // would restart the retention period for text nobody is looking at.
    let clock = 1_000;
    const pending = memoryPendingAgents({ ttlMs: 60_000, now: () => clock });
    pending.put("u1", scope(), history);
    clock += 59_999;
    expect(pending.take("u1", scope()), "inside the limit").toEqual(history);

    pending.put("u1", scope(), history);
    clock += 60_000;
    expect(pending.take("u1", scope()), "the limit is over").toBeUndefined();
    // And it is gone, not merely withheld.
    expect(pending.take("u1", scope())).toBeUndefined();
  });

  it("hands out the history once for the scope it was asked in", () => {
    const pending = memoryPendingAgents();
    pending.put("u1", scope(), history);
    expect(pending.take("u1", scope())).toEqual(history);
    expect(pending.take("u1", scope()), "a second click finds nothing").toBeUndefined();
  });

  it("hands out nothing for another scope", () => {
    const pending = memoryPendingAgents();
    pending.put("u1", scope({ q: "Invoice" }), history);
    expect(pending.take("u1", scope({ q: "Cancellation" })), "a different term is a different search").toBeUndefined();
    expect(pending.take("u1", scope({ rooms: ["r1"] })), "a different filter is a different search").toBeUndefined();
    // The history stays where it belongs: the slot was not consumed by the misses.
    expect(pending.take("u1", scope())).toEqual(history);
  });

  it("hands out nothing to another person", () => {
    const pending = memoryPendingAgents();
    pending.put("u1", scope(), history);
    expect(pending.take("u2", scope())).toBeUndefined();
    expect(pending.take("u1", scope())).toEqual(history);
  });

  it("keeps only the last run of a person", () => {
    const pending = memoryPendingAgents();
    pending.put("u1", scope(), history);
    const second = { question: "And the second one?", answer: "Another 80 euros [1].", citations: [{ n: 1, id: "m-2" }] };
    pending.put("u1", scope(), second);
    expect(pending.take("u1", scope())).toEqual(second);
  });

  it("drops the oldest person's slot beyond the limit", () => {
    const pending = memoryPendingAgents({ limit: 2 });
    pending.put("u1", scope(), history);
    pending.put("u2", scope(), history);
    pending.put("u3", scope(), history);
    expect(pending.take("u1", scope()), "the oldest slot fell out").toBeUndefined();
    expect(pending.take("u2", scope())).toEqual(history);
    expect(pending.take("u3", scope())).toEqual(history);
  });

  it("does not count a person twice against the limit", () => {
    const pending = memoryPendingAgents({ limit: 2 });
    pending.put("u1", scope(), history);
    pending.put("u2", scope(), history);
    pending.put("u1", scope(), history);
    expect(pending.take("u2", scope()), "the second person stays").toEqual(history);
  });
});
