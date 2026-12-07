// SPDX-License-Identifier: AGPL-3.0-only

/**
 * K-054: the cleaner deletes only test indices that are older than the age
 * limit. The limit is a heuristic, not proof of ownership — that is why it
 * cannot be switched off, and foreign names without the test prefix are out of
 * the question.
 */

import { describe, expect, it } from "vitest";
import {
  MIN_AGE_MINUTES,
  isLoopbackHost,
  parseMinAgeMs,
  staleTestIndices,
} from "../scripts/cleanup-test-indices.ts";

const MINUTE = 60_000;
const NOW = Date.UTC(2026, 11, 3, 17, 0, 0);
const AGE_LIMIT = MIN_AGE_MINUTES * MINUTE;

describe("staleTestIndices", () => {
  it("removes only test indices older than the age limit", () => {
    const { remove, keep } = staleTestIndices(
      [
        { name: "rcsearch-it-search-abc-1-v1", createdAt: NOW - AGE_LIMIT - MINUTE },
        { name: "rcsearch-it-stream-abc-1-v2", createdAt: NOW - 2 * MINUTE },
        { name: "rcsearch-messages-v5", createdAt: NOW - 900 * MINUTE },
        { name: "top_queries-2026.12.03-19044", createdAt: NOW - 900 * MINUTE },
      ],
      NOW,
    );
    expect(remove).toEqual(["rcsearch-it-search-abc-1-v1"]);
    expect(keep).toEqual(["rcsearch-it-stream-abc-1-v2"]);
  });

  it("leaves a test index created two minutes ago alone", () => {
    const { remove, keep } = staleTestIndices(
      [{ name: "rcsearch-it-stream-abc-1-v1", createdAt: NOW - 2 * MINUTE }],
      NOW,
    );
    expect(remove).toEqual([]);
    expect(keep).toEqual(["rcsearch-it-stream-abc-1-v1"]);
  });

  it("the limit itself counts as old enough", () => {
    const { remove } = staleTestIndices([{ name: "rcsearch-it-stream-abc-1-v1", createdAt: NOW - AGE_LIMIT }], NOW);
    expect(remove).toEqual(["rcsearch-it-stream-abc-1-v1"]);
  });

  it("foreign indices without the test prefix appear in neither list", () => {
    const { remove, keep } = staleTestIndices([{ name: "rcsearch-messages-v4", createdAt: 1 }], NOW);
    expect(remove).toEqual([]);
    expect(keep).toEqual([]);
  });

  it("a name with a comma or an asterisk is never selected", () => {
    // OpenSearch reads comma and asterisk as multi-target; such names must
    // neither be deleted nor appear in either of the two lists.
    const names = ["rcsearch-it-a,b", "rcsearch-it-*", "rcsearch-it-x*", "rcsearch-it-über"]; // lang-de
    const { remove, keep } = staleTestIndices(
      names.map((name) => ({ name, createdAt: 1 })),
      NOW,
    );
    expect(remove).toEqual([]);
    expect(keep).toEqual([]);
  });

  it("an index without a known creation time is left alone", () => {
    // A destructive selection must not guess: if the date is missing, the
    // index is not touched.
    const { remove, keep } = staleTestIndices([{ name: "rcsearch-it-stream-abc-1-v1", createdAt: 0 }], NOW);
    expect(remove).toEqual([]);
    expect(keep).toEqual(["rcsearch-it-stream-abc-1-v1"]);
  });

  it("a higher age limit protects longer series", () => {
    // A test series can run beyond the default; the switch raises the limit
    // instead of relying on the clock.
    const { remove } = staleTestIndices(
      [{ name: "rcsearch-it-stream-abc-1-v1", createdAt: NOW - 90 * MINUTE }],
      NOW,
      120 * MINUTE,
    );
    expect(remove).toEqual([]);
  });
});

describe("parseMinAgeMs", () => {
  it("the default applies when nothing is given", () => {
    expect(parseMinAgeMs([])).toBe(MIN_AGE_MINUTES * 60_000);
  });

  it("accepts a higher limit", () => {
    expect(parseMinAgeMs(["--min-age-minutes=180"])).toBe(180 * 60_000);
  });

  it("rejects empty, zero and negative values instead of switching the limit off", () => {
    expect(() => parseMinAgeMs(["--min-age-minutes="])).toThrow(/number >= 1/);
    expect(() => parseMinAgeMs(["--min-age-minutes=0"])).toThrow(/number >= 1/);
    expect(() => parseMinAgeMs(["--min-age-minutes=-5"])).toThrow(/number >= 1/);
    expect(() => parseMinAgeMs(["--min-age-minutes=abc"])).toThrow(/number >= 1/);
  });
});

describe("isLoopbackHost", () => {
  it("recognises loopback", () => {
    expect(isLoopbackHost("http://127.0.0.1:9200")).toBe(true);
    expect(isLoopbackHost("http://localhost:9200")).toBe(true);
    expect(isLoopbackHost("http://[::1]:9200")).toBe(true);
  });

  it("rejects foreign targets", () => {
    expect(isLoopbackHost("http://10.0.0.5:9200")).toBe(false);
    expect(isLoopbackHost("https://search.example.com")).toBe(false);
    expect(isLoopbackHost("no-url")).toBe(false);
  });
});
