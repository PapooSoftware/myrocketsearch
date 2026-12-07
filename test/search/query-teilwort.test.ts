// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Partial word search without a star (K-060): every word from three characters
 * is additionally searched as a word start — as a further alternative next to
 * the word search, so the exact hits stay in front and a multi-word request
 * stays an AND request.
 */

import { describe, expect, it } from "vitest";
import { parseQuery } from "../../src/search/parse.ts";
import { buildSearchBody } from "../../src/search/query.ts";

const config = { pageSize: 25, recencyWeight: 0, recencyHalfLifeDays: 180 };

function bodyFor(q: string): Record<string, unknown> {
  return buildSearchBody({
    parsed: parseQuery(q),
    filters: { allowedRoomIds: ["room-a"], threads: "include" },
    sort: "relevance",
    size: 25,
    config,
  });
}

/** The text query; without a recency bonus it stands directly in bool.must. */
function textClause(body: Record<string, unknown>): { bool?: { must?: unknown[]; should?: unknown[] } } | undefined {
  const query = body.query as Record<string, unknown>;
  const inner = ((query.function_score as { query?: unknown } | undefined)?.query ?? query) as {
    bool?: { must?: unknown[] };
  };
  return inner.bool?.must?.[0] as { bool?: { must?: unknown[]; should?: unknown[] } } | undefined;
}

function shouldOf(body: Record<string, unknown>): Array<Record<string, unknown>> {
  const text = textClause(body) as { bool?: { must?: unknown[] } } | undefined;
  const group = (text?.bool?.must?.[0] ?? text) as { bool?: { should?: unknown[] } } | undefined;
  return (group?.bool?.should ?? []) as Array<Record<string, unknown>>;
}

interface PrefixMatch {
  field: string;
  query: string;
  boost?: number;
}

/** All clauses on a prefix field, however deeply nested. */
function prefixMatches(node: unknown, found: PrefixMatch[] = []): PrefixMatch[] {
  if (Array.isArray(node)) {
    for (const entry of node) prefixMatches(entry, found);
    return found;
  }
  if (node === null || typeof node !== "object") return found;
  const record = node as Record<string, unknown>;
  const match = record.match as Record<string, Record<string, unknown>> | undefined;
  if (match !== undefined) {
    for (const [field, spec] of Object.entries(match)) {
      if (!field.endsWith(".prefix")) continue;
      const entry: PrefixMatch = { field, query: String(spec.query) };
      if (typeof spec.boost === "number") entry.boost = spec.boost;
      found.push(entry);
    }
  }
  for (const value of Object.values(record)) prefixMatches(value, found);
  return found;
}

function prefixQueriesOf(body: Record<string, unknown>, field: string): string[] {
  return prefixMatches(body)
    .filter((entry) => entry.field === field)
    .map((entry) => entry.query);
}

describe("partial word search from three characters (K-060)", () => {
  it("a word from three characters is additionally searched as a word start", () => {
    const body = bodyFor("Cryo");
    expect(prefixMatches(body)).toContainEqual({ field: "msg.prefix", query: "Cryo" });
    expect(prefixMatches(body)).toContainEqual({ field: "file_text.prefix", query: "Cryo" });
  });

  it("a word under three characters stays with the wording", () => {
    expect(prefixMatches(bodyFor("ab"))).toEqual([]);
    // The limit holds per word, not for the whole request.
    expect(prefixQueriesOf(bodyFor("Ky Cryo"), "msg.prefix")).toEqual(["Cryo"]);
  });

  it("several abbreviations of a request are all searched as a word start", () => {
    // Carsten's case: "Cryo schnitt" needs both abbreviations; the word start of
    // each. `schnitt` still stays empty because it lies in the middle of a word.
    expect(prefixQueriesOf(bodyFor("Maintenance Cryo"), "msg.prefix")).toEqual(["Maintenance", "Cryo"]);
  });

  it("a hyphenated word demands both parts", () => {
    // The search_analyzer of the prefix fields is de_exact (lowercase only): a
    // hyphen yields two tokens. Without operator:"and" ONE part would suffice,
    // and "Zinc-Invoice" would find messages that contain only "Zinc…".
    const body = bodyFor("Zinc-Invoice");
    const partial = shouldOf(body).filter((clause) => JSON.stringify(clause).includes(".prefix"));
    expect(partial).toHaveLength(2);
    for (const clause of partial) {
      const serialised = JSON.stringify(clause);
      // Both branches (word and word start) have to demand all tokens.
      expect(serialised.match(/"operator":"and"/g)?.length).toBe(2);
    }
  });

  it("from nine words it stays with the word search", () => {
    // A paragraph is no search term; per word the query would grow by two
    // clauses per field (measured on 60 words: p50 14.8 -> 25.4 ms).
    const eight = Array.from({ length: 8 }, (_unused, index) => `Word${index}part`).join(" ");
    const nine = Array.from({ length: 9 }, (_unused, index) => `Word${index}part`).join(" ");
    expect(prefixQueriesOf(bodyFor(eight), "msg.prefix")).toHaveLength(8);
    expect(prefixQueriesOf(bodyFor(nine), "msg.prefix")).toEqual([]);
  });

  it("the word start weighs a fixed 0.5 and never more than the word", () => {
    // A fixed weight (constant_score) instead of an ordinary score: otherwise
    // the word frequency would count twice and the recency bonus would lose its
    // effect (measured on "boundary probe", K-060).
    const body = bodyFor("Cryo");
    const partial = shouldOf(body).filter((clause) => JSON.stringify(clause).includes(".prefix"));
    expect(partial).toHaveLength(2);
    for (const clause of partial) {
      const serialised = JSON.stringify(clause);
      expect(serialised).toContain('"constant_score"');
      expect(serialised).toContain('"boost":0.5');
      // The word branch contributes nothing: the word already counts in the word search.
      expect(serialised).toContain('"boost":0');
    }

    // The word search itself stays weighted unchanged.
    const serialised = JSON.stringify(body);
    expect(serialised).toContain('"msg.exact":{"query":"Cryo","operator":"and","boost":4}');
    expect(serialised).toContain('"msg":{"query":"Cryo","operator":"and","boost":1}');
  });

  it("a multi-word request stays an AND request", () => {
    // If the partial word clause stood at the top as its own should clause, ONE
    // word would suffice: "Zinc Report" would become an OR search (K-046, review finding).
    const body = bodyFor("Zinc Report");
    const topLevel = shouldOf(body).filter((clause) => "match" in clause);
    expect(topLevel.some((clause) => "msg.prefix" in (clause.match as Record<string, unknown>))).toBe(false);

    const both = prefixMatches(shouldOf(body)[shouldOf(body).length - 1]);
    expect(both.map((entry) => entry.query)).toEqual(["Zinc", "Report"]);
    const wordClause = shouldOf(body)[shouldOf(body).length - 1] as { bool?: { must?: unknown[] } };
    expect(wordClause.bool?.must).toHaveLength(2);
  });

  it("quotes keep the wording", () => {
    expect(prefixMatches(bodyFor('"Cryo"'))).toEqual([]);
  });

  it("a pure filter does not trigger a partial word search", () => {
    const body = bodyFor("in:alpha");
    expect(textClause(body)).toBeUndefined();
    expect(prefixMatches(body)).toEqual([]);
  });

  it("an exclusion alone searches nothing positive", () => {
    const body = bodyFor("-Cryo");
    // No text query: "-Cryo" alone only excludes and finds nothing.
    expect(textClause(body)).toBeUndefined();
    // The prefix fields stand exclusively in the exclusion (must_not).
    const serialised = JSON.stringify(body.query);
    expect(serialised).toContain("must_not");
    expect(serialised).not.toContain('"must":[');
  });

  it("an exclusion hits the partial word hit as well", () => {
    // Otherwise "-Cryo" would stay ineffective while "Cryo" hits via the word
    // start (measured: q=Cryo -Cryo -> 3 hits before the fix).
    const body = bodyFor("Cryo -Cryo");
    const mustNot = JSON.stringify(body.query).match(/"must_not":(\[.*?\])/)?.[1] ?? "";
    expect(mustNot).toContain("msg.prefix");
    expect(mustNot).toContain("file_text.prefix");
  });

  it("the star keeps its own weight", () => {
    const matches = prefixMatches(bodyFor("Invoic*"));
    expect(matches).toContainEqual({ field: "msg.prefix", query: "Invoic", boost: 2 });
    expect(matches).toContainEqual({ field: "file_text.prefix", query: "Invoic", boost: 0.5 });
    // No second pass for the same word: the star is the statement.
    expect(matches).toHaveLength(2);
  });

  it("star and automatic partial word stand side by side", () => {
    const matches = prefixMatches(bodyFor("Cryo Maintenance*"));
    expect(matches).toContainEqual({ field: "msg.prefix", query: "Maintenance", boost: 2 });
    expect(matches).toContainEqual({ field: "msg.prefix", query: "Cryo" });
  });
});
