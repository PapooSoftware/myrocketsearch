// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The search state as a saved search carries it (card K-024).
 *
 * The body comes from the interface and is therefore nothing the service
 * relies on: the same bounds as at the search endpoint, and a value the store
 * does not know is rejected instead of silently dropped.
 */

import { describe, expect, it } from "vitest";
import { HttpError } from "../../src/http/errors.ts";
import { parseScope, scopeKey } from "../../src/saved/state.ts";

function state(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    q: "Invoice",
    rooms: ["r1"],
    authors: ["mira", "text"],
    authorsFree: ["text"],
    after: "2026-11-01",
    before: "",
    hasFile: false,
    threads: "include",
    sort: "newest",
    ...overrides,
  };
}

function failureOf(value: unknown): HttpError {
  try {
    parseScope(value);
  } catch (error) {
    expect(error).toBeInstanceOf(HttpError);
    return error as HttpError;
  }
  throw new Error("parseScope did not reject");
}

describe("parseScope", () => {
  it("takes over a complete state unchanged", () => {
    expect(parseScope(state())).toEqual({
      q: "Invoice",
      rooms: ["r1"],
      authors: ["mira", "text"],
      authorsFree: ["text"],
      after: "2026-11-01",
      before: "",
      hasFile: false,
      threads: "include",
      sort: "newest",
    });
  });

  it("fills missing fields with the default", () => {
    expect(parseScope({ q: "Invoice" })).toEqual({
      q: "Invoice",
      rooms: [],
      authors: [],
      authorsFree: [],
      after: "",
      before: "",
      hasFile: false,
      threads: "include",
      sort: "newest",
    });
  });

  it("removes empty and duplicate filter values", () => {
    const parsed = parseScope(state({ rooms: ["r1", " ", "r1", "r2"] }));
    expect(parsed.rooms).toEqual(["r1", "r2"]);
  });

  it("keeps authorsFree as a subset of authors", () => {
    const parsed = parseScope(state({ authors: ["mira"], authorsFree: ["mira", "foreign"] }));
    expect(parsed.authorsFree).toEqual(["mira"]);
  });

  it("rejects an overlong search term", () => {
    const failure = failureOf(state({ q: "x".repeat(513) }));
    expect(failure.statusCode).toBe(400);
    expect(failure.message).toContain("512");
  });

  it("rejects an unknown sort order", () => {
    expect(failureOf(state({ sort: "random" })).statusCode).toBe(400);
  });

  it("rejects an unknown thread setting", () => {
    expect(failureOf(state({ threads: "all" })).statusCode).toBe(400);
  });

  it("rejects an invalid date", () => {
    expect(failureOf(state({ after: "2026-13-45" })).statusCode).toBe(400);
    expect(failureOf(state({ before: "sometime" })).statusCode).toBe(400);
  });

  it("rejects a body that is not an object", () => {
    expect(failureOf(null).statusCode).toBe(400);
    expect(failureOf("Invoice").statusCode).toBe(400);
    expect(failureOf(["Invoice"]).statusCode).toBe(400);
  });

  it("rejects a truth value for a filter", () => {
    expect(failureOf(state({ hasFile: "yes" })).statusCode).toBe(400);
  });
});

describe("scopeKey", () => {
  const base = parseScope(state());

  it("leaves out the sort order", () => {
    expect(scopeKey({ ...base, sort: "oldest" })).toBe(scopeKey(base));
  });

  it("distinguishes filters", () => {
    expect(scopeKey({ ...base, rooms: ["r2"] })).not.toBe(scopeKey(base));
    expect(scopeKey({ ...base, hasFile: true })).not.toBe(scopeKey(base));
    expect(scopeKey({ ...base, q: "Cancellation" })).not.toBe(scopeKey(base));
  });

  it("stays equal on a different order of the lists", () => {
    expect(scopeKey({ ...base, rooms: ["r2", "r1"] })).toBe(scopeKey({ ...base, rooms: ["r1", "r2"] }));
  });

  it("does not confuse states whose values contain control characters", () => {
    // Without a length prefix a single character separates the fields; a value
    // containing that character shifts the boundary and yields the same key for
    // two different searches. All three pairs collide with the old version
    // (measured).
    const nul = String.fromCharCode(0);
    const unit = String.fromCharCode(1);
    const variants: Array<[Record<string, unknown>, Record<string, unknown>]> = [
      [{ q: nul }, { rooms: [nul] }],
      [{ rooms: [nul] }, { authors: [nul] }],
      [{ rooms: [`a${unit}b`] }, { rooms: ["a", "b"] }],
    ];
    for (const [left, right] of variants) {
      expect(scopeKey(parseScope(state({ ...left, rooms: left.rooms ?? [], authors: left.authors ?? [] })))).not.toBe(
        scopeKey(parseScope(state({ ...right, rooms: right.rooms ?? [], authors: right.authors ?? [] }))),
      );
    }
  });
});

describe("Input bounds", () => {
  it("rejects more than 50 filter values", () => {
    const rooms = Array.from({ length: 51 }, (_, index) => `r${index}`);
    expect(failureOf(state({ rooms })).statusCode).toBe(400);
  });

  it("rejects a very long body without working quadratically", () => {
    // 20,000 values are a fraction of the service's 1 MiB limit. Without a
    // bound in the loop the check would cost seconds here; the test is
    // therefore an upper bound, not a measurement — it trips on the runtime of
    // the run for quadratic effort, not on an assertion.
    const rooms = Array.from({ length: 20_000 }, (_, index) => `r${index}`);
    const started = Date.now();
    expect(failureOf(state({ rooms })).statusCode).toBe(400);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
