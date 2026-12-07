// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German aliases and German analyzer output are the behaviour.

import { describe, expect, it, vi } from "vitest";
import type { UserContext } from "../../src/auth/user.ts";
import { HttpError } from "../../src/http/errors.ts";
import { parseQuery } from "../../src/search/parse.ts";
import { warningText } from "../../src/search/warnings.ts";
import { SNIPPET_LENGTH } from "../../src/search/highlight.ts";
import type { DisplayNames } from "../../src/users/names.ts";
import { REAL_NAMES_ALWAYS } from "../../src/users/names.ts";
import {
  allowedRoomIntersection,
  authorValues,
  buildSearchBody,
  decodeCursor,
  encodeCursor,
  mentionValues,
  nearnessOf,
  performSearch,
  searchRunner,
  prepareSearch,
  queryFingerprint,
  stricterAfter,
  stricterBefore,
  type SearchClient,
  type SearchRequest,
} from "../../src/search/query.ts";

const config = { pageSize: 25, recencyWeight: 0.2, recencyHalfLifeDays: 180 };

function user(rooms: string[]): UserContext {
  return { userId: "user-1", username: "mira", roles: ["user"], allowedRoomIds: new Set(rooms) };
}

function statusOf(promise: Promise<unknown>): Promise<number | undefined> {
  return promise.then(
    () => undefined,
    (error: unknown) => {
      expect(error).toBeInstanceOf(HttpError);
      return (error as HttpError).statusCode;
    },
  );
}

/** Builds the query body the way performSearch does. */
function bodyFor(options: {
  q?: string;
  rooms?: string[];
  allowed?: string[];
  authors?: string[];
  after?: string;
  before?: string;
  timeZone?: string;
  hasFile?: boolean;
  threads?: "include" | "exclude" | "only";
  sort?: "relevance" | "newest" | "oldest";
  size?: number;
  recencyWeight?: number;
  nearnessWeight?: number;
  nearness?: { userId: string; roomIds: string[] };
  typoTolerance?: string;
}) {
  const parsed = parseQuery(options.q ?? "");
  const allowed = allowedRoomIntersection(new Set(options.allowed ?? ["room-a", "room-b"]), options.rooms);
  // Like performSearch: people are the union of request and search line
  // (with `from:me` as the own person), `is:pinned` comes from the search line.
  const authors = authorValues(parsed, options.authors, { username: "mira" });
  // Like performSearch: mentioned people, `mentions:me` as the own person (K-059).
  const mentions = mentionValues(parsed, { username: "mira" });
  // Like performSearch: the stricter bound from request and search line.
  const after = stricterAfter(options.after, parsed.after);
  const before = stricterBefore(options.before, parsed.before);
  // Like performSearch: negated filters (K-072) as an exclusion.
  const excludeAuthors = [
    ...new Set([
      ...(parsed.negatedAuthors ?? []),
      ...(parsed.negatedAuthorSelf === true ? ["mira"] : []),
    ]),
  ];
  const excludeMentions = [
    ...new Set([
      ...(parsed.negatedMentions ?? []).map((value) => value.trim().toLowerCase()),
      ...(parsed.negatedMentionSelf === true ? ["mira"] : []),
    ]),
  ];
  return buildSearchBody({
    parsed,
    filters: {
      allowedRoomIds: allowed,
      threads: options.threads ?? "include",
      ...(options.rooms !== undefined && options.rooms.length > 0 ? { requestedRoomIds: allowed } : {}),
      ...(parsed.rooms.length > 0 ? { roomNames: parsed.rooms.map((name) => name.toLowerCase()) } : {}),
      ...(authors.length > 0 ? { authors } : {}),
      ...(mentions.length > 0 ? { mentions } : {}),
      ...(parsed.pinned === true ? { pinned: true } : {}),
      ...(parsed.edited === true ? { edited: true } : {}),
      ...(after !== undefined ? { after } : {}),
      ...(before !== undefined ? { before } : {}),
      ...(options.timeZone !== undefined ? { timeZone: options.timeZone } : {}),
      ...(options.hasFile === true || parsed.has.includes("file") ? { hasFile: true } : {}),
      ...(parsed.has.includes("link") ? { hasLink: true } : {}),
      ...(parsed.negatedRooms !== undefined && parsed.negatedRooms.length > 0
        ? { excludeRoomNames: parsed.negatedRooms.map((name) => name.toLowerCase()) }
        : {}),
      ...(excludeAuthors.length > 0 ? { excludeAuthors } : {}),
      ...(excludeMentions.length > 0 ? { excludeMentions } : {}),
      ...((parsed.negatedHas ?? []).includes("file") ? { excludeFile: true } : {}),
      ...((parsed.negatedHas ?? []).includes("link") ? { excludeLink: true } : {}),
      ...(parsed.negatedPinned === true ? { excludePinned: true } : {}),
      ...(parsed.negatedThread === true ? { excludeThreads: true } : {}),
      ...(parsed.negatedEdited === true ? { excludeEdited: true } : {}),
    },
    sort: options.sort ?? "relevance",
    size: options.size ?? 25,
    config: {
      ...config,
      recencyWeight: options.recencyWeight ?? config.recencyWeight,
      nearnessWeight: options.nearnessWeight ?? 0,
      ...(options.typoTolerance !== undefined ? { typoTolerance: options.typoTolerance } : {}),
    },
    ...(options.nearness !== undefined ? { nearness: options.nearness } : {}),
  });
}

function filtersOf(searchBody: Record<string, unknown>): Array<Record<string, unknown>> {
  const query = searchBody.query as Record<string, unknown>;
  const inner = (query.function_score as Record<string, unknown> | undefined)?.query ?? query;
  return ((inner as { bool?: { filter?: unknown } }).bool?.filter ?? []) as Array<Record<string, unknown>>;
}

/** The `bool` part of the query, even when the recency bonus wraps it. */
function boolOf(searchBody: Record<string, unknown>): Record<string, unknown> {
  const query = searchBody.query as Record<string, unknown>;
  const inner = (query.function_score as Record<string, unknown> | undefined)?.query ?? query;
  return (inner as { bool?: Record<string, unknown> }).bool ?? {};
}

describe("allowedRoomIntersection (Task 4.2)", () => {
  it("a foreign room id from the browser is dropped", () => {
    expect(allowedRoomIntersection(new Set(["a", "b"]), ["b", "foreign"])).toEqual(["b"]);
  });

  it("without requested rooms all permitted ones apply", () => {
    expect(allowedRoomIntersection(new Set(["b", "a"]))).toEqual(["a", "b"]);
  });

  it("only foreign rooms yield an empty set", () => {
    expect(allowedRoomIntersection(new Set(["a"]), ["foreign"])).toEqual([]);
  });
});

describe("buildSearchBody — filters (Task 4.2)", () => {
  it("the permitted room filter always stands in the query and is the intersection", () => {
    const body = bodyFor({ rooms: ["room-a", "foreign"] });
    expect(filtersOf(body)[0]).toEqual({ terms: { rid: ["room-a"] } });
  });

  it("a requested room stands as its own filter as well", () => {
    const body = bodyFor({ rooms: ["room-b"] });
    expect(filtersOf(body)).toContainEqual({ terms: { rid: ["room-b"] } });
  });

  it("the attachment filter sets has_file", () => {
    expect(filtersOf(bodyFor({ hasFile: true }))).toContainEqual({ term: { has_file: true } });
  });

  it("only threads sets is_thread_reply true, excluding sets it false", () => {
    expect(filtersOf(bodyFor({ threads: "only" }))).toContainEqual({ term: { is_thread_reply: true } });
    expect(filtersOf(bodyFor({ threads: "exclude" }))).toContainEqual({ term: { is_thread_reply: false } });
    expect(filtersOf(bodyFor({ threads: "include" }))).toHaveLength(1);
  });

  it("the period includes the named end day", () => {
    const clause = filtersOf(bodyFor({ before: "2026-10-31" })).find((entry) => "range" in entry) as
      | { range: { ts: { lt: string } } }
      | undefined;
    expect(clause?.range.ts.lt).toBe("2026-11-01T00:00:00.000Z");
  });

  it("a room name from in: filters on room_name", () => {
    expect(filtersOf(bodyFor({ q: "in:marketing" }))).toContainEqual({ terms: { room_name: ["marketing"] } });
  });

  it("the author filter searches the exact and the analysed field", () => {
    const clause = filtersOf(bodyFor({ authors: ["mira"] })).find((entry) => "bool" in entry);
    expect(JSON.stringify(clause)).toContain("u_username");
    expect(JSON.stringify(clause)).toContain("u_username.text");
  });

  it("the author filter resolves a display name over u_name", () => {
    // An old link or a free entry names the name, not the user name. Without
    // this branch the filter finds nothing for it.
    const clause = filtersOf(bodyFor({ authors: ["Mira Muster"] })).find((entry) => "bool" in entry);
    const text = JSON.stringify(clause);
    expect(text).toContain('"u_name":"Mira Muster"');
  });

  it("the display name matches only as a whole value, not analysed", () => {
    // Every person may set u_name themselves. An analysed comparison would drag
    // other people into the filter: a short form like "Kim" also hit
    // "Kim Beispiel" and "Kim Probe" in production (17 → 1436 hits on 02.12.2026).
    const text = JSON.stringify(filtersOf(bodyFor({ authors: ["Mira Muster"] })).find((entry) => "bool" in entry));
    expect(text).not.toContain("u_name.text");
  });
});

describe("buildSearchBody — ranking and sorting (Task 4.2)", () => {
  it("the text query weights the exact field with 4 and the analysed one with 1", () => {
    const text = JSON.stringify(bodyFor({ q: "Rechnung" }));
    expect(text).toContain('"msg.exact":{"query":"Rechnung","operator":"and","boost":4}');
    expect(text).toContain('"msg":{"query":"Rechnung","operator":"and","boost":1}');
  });

  it("phrases go into the exact field as match_phrase", () => {
    expect(JSON.stringify(bodyFor({ q: '"Rechnung Oktober"' }))).toContain("match_phrase");
  });

  it("exclusions stand in must_not", () => {
    const searchBody = bodyFor({ q: "Rechnung -entwurf" });
    const query = searchBody.query as { function_score?: { query?: { bool?: { must_not?: unknown[] } } }; bool?: { bool?: unknown } };
    const inner = (query.function_score?.query ?? (query as { bool?: unknown })) as { bool: { must_not?: unknown[] } };
    expect(JSON.stringify(inner.bool.must_not)).toContain("entwurf");
  });

  it("a word start search uses the prefix field and not the exact field", () => {
    const text = JSON.stringify(bodyFor({ q: "Rechn*" }));
    expect(text).toContain("msg.prefix");
    expect(text).not.toContain('"query":"Rechn*"');
  });

  it("OR separates alternatives", () => {
    const text = JSON.stringify(bodyFor({ q: "Rechnung OR Vertrag" }));
    expect(text).toContain('"query":"Rechnung"');
    expect(text).toContain('"query":"Vertrag"');
  });

  it("sort newest orders by ts descending with id as the last key", () => {
    expect(bodyFor({ sort: "newest" }).sort).toEqual([{ ts: { order: "desc" } }, { id: { order: "asc" } }]);
    expect(bodyFor({ sort: "oldest" }).sort).toEqual([{ ts: { order: "asc" } }, { id: { order: "asc" } }]);
    expect(bodyFor({ sort: "relevance" }).sort).toEqual([
      { _score: { order: "desc" } },
      { ts: { order: "desc" } },
      { id: { order: "asc" } },
    ]);
  });

  it("the recency bonus is an addend, not a factor", () => {
    const query = bodyFor({ q: "Rechnung" }).query as {
      function_score: { functions: Array<{ gauss: { ts: { scale: string } }; weight: number }>; score_mode: string; boost_mode: string };
    };
    expect(query.function_score.functions[0]?.weight).toBe(0.2);
    expect(query.function_score.functions[0]?.gauss.ts.scale).toBe("180d");
    expect(query.function_score.score_mode).toBe("sum");
    expect(query.function_score.boost_mode).toBe("sum");
  });

  it("without a weight nothing is wrapped", () => {
    const query = bodyFor({ q: "Rechnung", recencyWeight: 0 }).query as Record<string, unknown>;
    expect(query.function_score).toBeUndefined();
  });

  it("the nearness boost is an addend for near rooms and own messages (K-051)", () => {
    const body = bodyFor({
      q: "Rechnung",
      nearnessWeight: 0.1,
      nearness: { userId: "u1", roomIds: ["near-room"] },
    });
    const bool = boolOf(body);
    const should = bool.should as Array<{ constant_score: { filter: Record<string, unknown>; boost: number } }>;
    // Without minimum_should_match 0 a pure filter query would deliver only near
    // rooms; the should clauses should contribute points only.
    expect(bool.minimum_should_match).toBe(0);
    const roomClause = should.find((entry) => JSON.stringify(entry).includes("near-room"));
    const ownClause = should.find((entry) => JSON.stringify(entry).includes('"u_id":"u1"'));
    expect(roomClause?.constant_score.boost).toBe(0.1);
    // Own messages weigh a little less than the room itself.
    expect(ownClause?.constant_score.boost).toBe(0.05);
    // The recency bonus stays in place beside it.
    const query = body.query as { function_score?: { score_mode?: string; boost_mode?: string } };
    expect(query.function_score?.score_mode).toBe("sum");
    expect(query.function_score?.boost_mode).toBe("sum");
  });

  it("the nearness boost does not change which hits are selected", () => {
    const withBonus = boolOf(
      bodyFor({ q: "Rechnung", nearnessWeight: 0.1, nearness: { userId: "u1", roomIds: ["near-room"] } }),
    );
    const withoutBonus = bodyFor({ q: "Rechnung", recencyWeight: 0, nearnessWeight: 0 }).query as {
      bool: Record<string, unknown>;
    };
    // Filter and search line stay unchanged; only points are added.
    expect(withBonus.filter).toEqual(withoutBonus.bool.filter);
    expect(withBonus.must).toEqual(withoutBonus.bool.must);
    expect(withBonus.minimum_should_match).toBe(0);
  });

  it("with weight 0 or newest sorting the nearness boost drops out", () => {
    const off = bodyFor({ q: "Rechnung", nearnessWeight: 0, nearness: { userId: "u1", roomIds: ["near-room"] } });
    expect(JSON.stringify(off.query)).not.toContain("near-room");
    const byDate = bodyFor({
      q: "Rechnung",
      sort: "newest",
      nearnessWeight: 0.1,
      nearness: { userId: "u1", roomIds: ["near-room"] },
    });
    expect(JSON.stringify(byDate.query)).not.toContain("near-room");
    const oldest = bodyFor({
      q: "Rechnung",
      sort: "oldest",
      nearnessWeight: 0.1,
      nearness: { userId: "u1", roomIds: ["near-room"] },
    });
    expect(JSON.stringify(oldest.query)).not.toContain("near-room");
  });

  it("the exact hit count comes along as an aggregation", () => {
    const aggs = bodyFor({ q: "Kampagnenkontrolle" }).aggs as Record<string, unknown>;
    expect(aggs.exact).toBeDefined();
    expect(JSON.stringify(aggs.exact)).toContain("msg.exact");
  });

  it("without text there is no exact hit count", () => {
    const aggs = bodyFor({ q: "in:marketing" }).aggs as Record<string, unknown>;
    expect(aggs.exact).toBeUndefined();
  });

  it("the query lets OpenSearch name the match site (K-055)", () => {
    // The German analyzer splits a compound and puts the word parts on
    // the same position; a hit can therefore come about through a word part that
    // the search line does not contain as a string. The highlighter works with
    // the same analysis and names the site.
    const highlight = bodyFor({ q: "Kampagnenkontrolle" }).highlight as Record<string, unknown>;
    expect(highlight).toBeDefined();
    expect(highlight.encoder).toBe("html");
    expect(highlight.pre_tags).toEqual(["<mark>"]);
    expect(highlight.post_tags).toEqual(["</mark>"]);
    expect(Object.keys(highlight.fields as Record<string, unknown>).sort()).toEqual([
      "att_text",
      "file_names",
      "msg",
    ]);
    const msg = (highlight.fields as Record<string, Record<string, unknown>>).msg;
    expect(msg?.number_of_fragments).toBe(1);
    expect(msg?.fragment_size).toBe(SNIPPET_LENGTH);
  });

  it("without text there is no highlight request", () => {
    expect(bodyFor({ q: "in:marketing" }).highlight).toBeUndefined();
  });
});

/** The should clauses of the text query for one group (without OR). */
function textShouldOf(searchBody: Record<string, unknown>): Array<Record<string, unknown>> {
  const outer = searchBody.query as Record<string, unknown>;
  const inner = ((outer.function_score as { query?: unknown } | undefined)?.query ?? outer) as {
    bool?: { must?: unknown[] };
  };
  // textQuery delivers bool.must; in it the word block stands as bool.should.
  const text = inner.bool?.must?.[0] as { bool?: { must?: unknown[]; should?: unknown[] } } | undefined;
  const group = (text?.bool?.must?.[0] ?? text) as { bool?: { should?: unknown[] } } | undefined;
  return (group?.bool?.should ?? []) as Array<Record<string, unknown>>;
}

/** All clauses with fuzziness, however deeply nested. */
function fuzzyMatchesOf(node: unknown, found: Array<Record<string, unknown>> = []): Array<Record<string, unknown>> {
  if (Array.isArray(node)) {
    for (const entry of node) fuzzyMatchesOf(entry, found);
    return found;
  }
  if (node === null || typeof node !== "object") return found;
  const record = node as Record<string, unknown>;
  const match = record.match as Record<string, Record<string, unknown>> | undefined;
  const carriesFuzziness =
    match !== undefined &&
    Object.values(match).some(
      (spec) => spec !== null && typeof spec === "object" && "fuzziness" in (spec as Record<string, unknown>),
    );
  if (carriesFuzziness) found.push(record);
  for (const value of Object.values(record)) fuzzyMatchesOf(value, found);
  return found;
}

function fuzzyClausesOf(searchBody: Record<string, unknown>): Array<Record<string, unknown>> {
  return fuzzyMatchesOf(searchBody);
}

function fuzzyMatch(clause: Record<string, unknown> | undefined): Record<string, unknown> {
  const match = (clause?.match ?? {}) as Record<string, Record<string, unknown>>;
  const field = Object.keys(match)[0] ?? "";
  return match[field] ?? {};
}

function fuzzyFieldOf(clause: Record<string, unknown>): string {
  return Object.keys((clause.match ?? {}) as Record<string, unknown>)[0] ?? "";
}

describe("buildSearchBody — typo tolerance (K-046)", () => {
  it("without a value and with OFF the query stays without fuzziness", () => {
    expect(fuzzyClausesOf(bodyFor({ q: "Rechnung" }))).toEqual([]);
    expect(fuzzyClausesOf(bodyFor({ q: "Rechnung", typoTolerance: "OFF" }))).toEqual([]);
  });

  it("AUTO sets the fuzziness on the three text fields, not on the exact field", () => {
    const clauses = fuzzyClausesOf(bodyFor({ q: "Rechnung", typoTolerance: "AUTO" }));
    expect(clauses.map(fuzzyFieldOf)).toEqual(["msg", "att_text", "file_names"]);
    for (const clause of clauses) {
      expect(fuzzyMatch(clause).fuzziness).toBe("AUTO");
      expect(fuzzyMatch(clause).prefix_length).toBe(2);
    }
  });

  it("the fixed values 1 and 2 stand as a number in the query", () => {
    for (const value of ["1", "2"]) {
      const [clause] = fuzzyClausesOf(bodyFor({ q: "Rechnung", typoTolerance: value }));
      expect(fuzzyMatch(clause).fuzziness).toBe(Number(value));
    }
  });

  it("a fuzzy hit weighs less than the exact one", () => {
    const body = bodyFor({ q: "Rechnung", typoTolerance: "AUTO" });
    expect(JSON.stringify(body)).toContain('"msg.exact":{"query":"Rechnung","operator":"and","boost":4}');
    const message = fuzzyMatch(fuzzyClausesOf(body).find((clause) => fuzzyFieldOf(clause) === "msg"));
    const attachment = fuzzyMatch(fuzzyClausesOf(body).find((clause) => fuzzyFieldOf(clause) === "att_text"));
    expect(message.boost).toBeLessThan(4);
    expect(attachment.boost).toBeLessThan(message.boost as number);
  });

  it("from nine words on it stays with the exact wording", () => {
    // A sentence, not a keyword search: the fuzziness cost three clauses per
    // word (measured on 20 words: p50 6.6 → 50.7 ms).
    const eight = Array.from({ length: 8 }, (_unused, index) => `Wort${index}zahl`).join(" ");
    const nine = Array.from({ length: 9 }, (_unused, index) => `Wort${index}zahl`).join(" ");
    expect(fuzzyClausesOf(bodyFor({ q: eight, typoTolerance: "AUTO" }))).toHaveLength(24);
    expect(fuzzyClausesOf(bodyFor({ q: nine, typoTolerance: "AUTO" }))).toEqual([]);
  });

  it("words under four characters get no fuzziness", () => {
    expect(fuzzyClausesOf(bodyFor({ q: "Bus", typoTolerance: "AUTO" }))).toEqual([]);
    const mixed = fuzzyClausesOf(bodyFor({ q: "Bus Rechnung", typoTolerance: "AUTO" }));
    expect(mixed).toHaveLength(3);
    expect(JSON.stringify(mixed)).not.toContain('"query":"Bus"');
  });

  it("the word group stays an AND combination", () => {
    // If the fuzzy clauses stood singly in the should list, ONE word would suffice
    // — "Rechnung Oktober" would become an OR search (review finding H1,
    // measured on the index: 1 → 3 hits).
    const body = bodyFor({ q: "Rechnung Oktober", typoTolerance: "AUTO" });
    const fuzzy = textShouldOf(body).filter((clause) => JSON.stringify(clause).includes("fuzziness"));
    expect(fuzzy).toHaveLength(1);
    const words = ((fuzzy[0] as { bool?: { must?: unknown[] } }).bool?.must ?? []) as Array<{ bool?: unknown }>;
    expect(words).toHaveLength(2);
    for (const word of words) expect(word.bool).toBeDefined();
    expect(fuzzyClausesOf(body)).toHaveLength(6);
  });

  it("word start, phrase and exclusion stay without fuzziness", () => {
    const body = bodyFor({ q: '"Rechnung Oktober" Vertrag* -Entwurf', typoTolerance: "2" });
    expect(fuzzyClausesOf(body)).toEqual([]);
  });

  it("an unknown value acts like OFF, AUTO applies in any spelling", () => {
    expect(fuzzyClausesOf(bodyFor({ q: "Rechnung", typoTolerance: "3" }))).toEqual([]);
    expect(fuzzyClausesOf(bodyFor({ q: "Rechnung", typoTolerance: " off " }))).toEqual([]);
    expect(fuzzyClausesOf(bodyFor({ q: "Rechnung", typoTolerance: "auto" }))).toHaveLength(3);
  });

  it("the filters stay without fuzziness", () => {
    const body = bodyFor({ q: "Rechnung", authors: ["mira"], typoTolerance: "AUTO" });
    expect(JSON.stringify(filtersOf(body))).not.toContain("fuzziness");
  });
});

describe("Cursor (Task 4.2)", () => {
  const fingerprint = queryFingerprint({
    parsed: parseQuery("Rechnung"),
    filters: { allowedRoomIds: ["a"], threads: "include" },
    sort: "relevance",
    size: 25,
  });

  it("a cursor survives encoding and decoding", () => {
    const cursor = encodeCursor({ v: 1, f: fingerprint, s: [1.5, 1234, "abc"] });
    expect(decodeCursor(cursor, fingerprint)).toEqual([1.5, 1234, "abc"]);
  });

  it("a cursor of another search is rejected", () => {
    const cursor = encodeCursor({ v: 1, f: fingerprint, s: [1] });
    const other = queryFingerprint({
      parsed: parseQuery("Vertrag"),
      filters: { allowedRoomIds: ["a"], threads: "include" },
      sort: "relevance",
      size: 25,
    });
    return expect(statusOf(Promise.resolve().then(() => decodeCursor(cursor, other)))).resolves.toBe(400);
  });

  it("a cursor from another sorting is rejected", async () => {
    // The fingerprint contains the sorting: after a change of the default
    // an old cursor is invalid (a one-off effect at rollout).
    const newest = queryFingerprint({
      parsed: parseQuery("Rechnung"),
      filters: { allowedRoomIds: ["a"], threads: "include" },
      sort: "newest",
      size: 25,
    });
    const cursor = encodeCursor({ v: 1, f: newest, s: [1] });
    const relevance = queryFingerprint({
      parsed: parseQuery("Rechnung"),
      filters: { allowedRoomIds: ["a"], threads: "include" },
      sort: "relevance",
      size: 25,
    });
    expect(await statusOf(Promise.resolve().then(() => decodeCursor(cursor, relevance)))).toBe(400);
  });

  it("an unreadable cursor yields 400", async () => {
    expect(await statusOf(Promise.resolve().then(() => decodeCursor("not-a-cursor", fingerprint)))).toBe(400);
  });

  const base = {
    parsed: parseQuery("Rechnung"),
    filters: { allowedRoomIds: ["a"], threads: "include" as const },
    sort: "relevance" as const,
    size: 25,
  };

  it("a cursor from another tolerance setting is rejected", async () => {
    // As with the sorting: the tolerance belongs to the query. Otherwise an
    // open page would continue with a different hit set without anyone noticing.
    const one = queryFingerprint({ ...base, typo: 1 });
    const two = queryFingerprint({ ...base, typo: 2 });
    expect(one).not.toBe(two);
    const cursor = encodeCursor({ v: 1, f: one, s: [1] });
    expect(await statusOf(Promise.resolve().then(() => decodeCursor(cursor, two)))).toBe(400);
  });

  it("without fuzziness the fingerprint stays unchanged", () => {
    // No existing cursor becomes invalid when the tolerance is off.
    expect(queryFingerprint({ ...base, typo: 0 })).toBe(queryFingerprint(base));
  });

  it("mentions: and has:link change the fingerprint (K-059)", () => {
    // Otherwise a page would continue the position of another search: the
    // pointer belonged to a hit set without the filter.
    const withMentions = queryFingerprint({
      parsed: parseQuery("Rechnung mentions:mira"),
      filters: { allowedRoomIds: ["a"], threads: "include", mentions: ["mira"] },
      sort: "relevance",
      size: 25,
    });
    const withLink = queryFingerprint({
      parsed: parseQuery("Rechnung has:link"),
      filters: { allowedRoomIds: ["a"], threads: "include", hasLink: true },
      sort: "relevance",
      size: 25,
    });
    expect(withMentions).not.toBe(fingerprint);
    expect(withLink).not.toBe(fingerprint);
    expect(withMentions).not.toBe(withLink);
  });

  it("without the new filters the fingerprint stays as before K-059", () => {
    // Only when set: a rollout must not invalidate an open page.
    expect(queryFingerprint({ ...base, parsed: parseQuery("Rechnung mentions:") })).toBe(fingerprint);
    expect(queryFingerprint({ ...base, filters: { allowedRoomIds: ["a"], threads: "include", hasLink: false } })).toBe(fingerprint);
  });
});

describe("performSearch (Task 4.2)", () => {
  function fakeClient(answers: unknown[]): { client: SearchClient; calls: Array<Record<string, unknown>> } {
    const calls: Array<Record<string, unknown>> = [];
    const queue = [...answers];
    const client: SearchClient = {
      async search(params) {
        calls.push(params.body);
        return { body: queue.shift() ?? { hits: { total: { value: 0 }, hits: [] } } };
      },
    };
    return { client, calls };
  }

  function hit(source: Record<string, unknown>, score = 1, sort = [1, 1, "x"]): unknown {
    return { _id: source.id, _score: score, _source: source, sort };
  }

  it("an empty intersection yields zero hits without a request to OpenSearch", async () => {
    const { client, calls } = fakeClient([]);
    const response = await performSearch({ client, alias: "test", config }, {
      user: user(["room-a"]),
      request: { q: "Rechnung", rooms: ["foreign"] },
    });
    expect(response.total).toBe(0);
    expect(response.hits).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it("without sort the default sorting named in the configuration applies", async () => {
    // Carstens decision: relevance is a choice, not the default.
    const configured = fakeClient([{ hits: { total: { value: 0 }, hits: [] } }]);
    await performSearch({ client: configured.client, alias: "test", config: { ...config, defaultSort: "oldest" } }, {
      user: user(["room-a"]),
      request: { q: "Rechnung" },
    });
    expect(configured.calls[0]?.sort).toEqual([{ ts: { order: "asc" } }, { id: { order: "asc" } }]);
  });

  it("without configuration and without sort newest applies", async () => {
    const fallback = fakeClient([{ hits: { total: { value: 0 }, hits: [] } }]);
    await performSearch({ client: fallback.client, alias: "test", config }, {
      user: user(["room-a"]),
      request: { q: "Rechnung" },
    });
    expect(fallback.calls[0]?.sort).toEqual([{ ts: { order: "desc" } }, { id: { order: "asc" } }]);
  });

  it("passes the attachment names through to the hit so the card can show them", async () => {
    const { client } = fakeClient([
      {
        hits: {
          total: { value: 1 },
          hits: [
            hit({
              id: "m1",
              rid: "room-a",
              msg: "Anbei die Sammelrechnung",
              file_names: "Sammelrechnung_Q3.pdf",
              has_file: true,
              is_thread_reply: false,
              ts: "2026-10-01T10:00:00.000Z",
            }),
          ],
        },
        aggregations: {},
      },
    ]);
    const response = await performSearch({ client, alias: "test", config }, {
      user: user(["room-a"]),
      request: { q: "Sammelrechnung" },
    });
    expect(response.hits[0]?.attachmentNames).toBe("Sammelrechnung_Q3.pdf");
  });

  it("maps hits, facets and the exact hit count", async () => {
    const { client } = fakeClient([
      {
        hits: {
          total: { value: 2076 },
          hits: [
            hit({
              id: "m1",
              rid: "room-a",
              room_name: "marketing",
              room_type: "c",
              u_id: "u1",
              u_username: "mira",
              u_name: "Mira Muster",
              msg: "Die Kampagnenkontrolle steht",
              ts: "2026-10-01T10:00:00.000Z",
              has_file: false,
              is_thread_reply: false,
            }),
          ],
        },
        aggregations: {
          exact: { doc_count: 76 },
          rooms: { buckets: [{ key: "room-a", doc_count: 5, label: { hits: { hits: [hit({ room_name: "marketing" })] } } }] },
          authors: { buckets: [{ key: "mira", doc_count: 3, label: { hits: { hits: [hit({ u_name: "Mira Muster" })] } } }] },
        },
      },
    ]);
    const response = await performSearch({ client, alias: "test", config, names: REAL_NAMES_ALWAYS }, {
      user: user(["room-a"]),
      request: { q: "Kampagnenkontrolle" },
    });
    expect(response.total).toBe(2076);
    expect(response.exactTotal).toBe(76);
    expect(response.hits[0]?.id).toBe("m1");
    expect(response.hits[0]?.roomName).toBe("marketing");
    expect(response.hits[0]?.author.username).toBe("mira");
    expect(response.hits[0]?.snippet).toContain("<mark>Kampagnenkontrolle</mark>");
    expect(response.facets.rooms).toEqual([{ key: "room-a", name: "marketing", count: 5 }]);
    expect(response.facets.authors).toEqual([{ key: "mira", name: "Mira Muster", count: 3 }]);
  });

  it("takes the snippet from the highlight answer (K-055)", async () => {
    // The hit came about through a word part of the analyzer; the whole
    // compound does not stand in the text as a string. The snippet must
    // show the match site all the same.
    const { client } = fakeClient([
      {
        hits: {
          total: { value: 1 },
          hits: [
            {
              _id: "m1",
              _score: 1,
              sort: [1, "x"],
              _source: { id: "m1", rid: "room-a", msg: "Ich kontrolliere den Account" },
              highlight: { msg: ["Ich <mark>kontrolliere</mark> den Account"] },
            },
          ],
        },
        aggregations: {},
      },
    ]);
    const response = await performSearch({ client, alias: "test", config }, {
      user: user(["room-a"]),
      request: { q: "Kampagnenkontrolle" },
    });
    expect(response.hits[0]?.snippet).toBe("Ich <mark>kontrolliere</mark> den Account");
  });

  it("a snippet from the file content stays with the own construction and names the file name", async () => {
    // The query hits `file_text`, the snippet arises from
    // `file_text_preview` — a highlighter without a field hit delivers
    // nothing for it. The own construction therefore stays responsible (K-043, unchanged).
    const { client } = fakeClient([
      {
        hits: {
          total: { value: 1 },
          hits: [
            {
              _id: "m1",
              _score: 1,
              sort: [1, "x"],
              _source: {
                id: "m1",
                rid: "room-a",
                msg: "Anbei die Unterlagen",
                file_text_preview: "Die Rechnung ist offen",
                file_names: "Handbuch.pdf",
              },
              highlight: {},
            },
          ],
        },
        aggregations: {},
      },
    ]);
    const response = await performSearch({ client, alias: "test", config }, {
      user: user(["room-a"]),
      request: { q: "Rechnung" },
    });
    expect(response.hits[0]?.snippet).toBe("Die <mark>Rechnung</mark> ist offen");
    expect(response.hits[0]?.contentFile).toBe("Handbuch.pdf");
  });

  it("a hit via the attachment name shows the snippet from the name", async () => {
    // Case from the collection (10 hits on 03.12.2026): the hit comes via a
    // compound in the file name, the message itself carries no word part.
    const { client } = fakeClient([
      {
        hits: {
          total: { value: 1 },
          hits: [
            {
              _id: "m1",
              _score: 1,
              sort: [1, "x"],
              _source: {
                id: "m1",
                rid: "room-a",
                msg: "Anbei der Mitschnitt",
                file_names: "Das Google Displaynetzwerk: Schritt für Schritt zur Displaykampagne",
              },
              highlight: {
                file_names: ["Das Google Displaynetzwerk: Schritt für Schritt zur <mark>Displaykampagne</mark>"],
              },
            },
          ],
        },
        aggregations: {},
      },
    ]);
    const response = await performSearch({ client, alias: "test", config }, {
      user: user(["room-a"]),
      request: { q: "Kampagnenkontrolle" },
    });
    expect(response.hits[0]?.snippet).toBe(
      "Das Google Displaynetzwerk: Schritt für Schritt zur <mark>Displaykampagne</mark>",
    );
  });

  it("an unusable highlight answer falls back to the own snippet", async () => {
    // The field is an accessory: another service or another version must not
    // break the search.
    const { client } = fakeClient([
      {
        hits: {
          total: { value: 1 },
          hits: [
            {
              _id: "m1",
              _score: 1,
              sort: [1, "x"],
              _source: { id: "m1", rid: "room-a", msg: "Die Rechnung ist offen" },
              highlight: { msg: "not a list", att_text: [null, 7] },
            },
          ],
        },
        aggregations: {},
      },
    ]);
    const response = await performSearch({ client, alias: "test", config }, {
      user: user(["room-a"]),
      request: { q: "Rechnung" },
    });
    expect(response.hits[0]?.snippet).toBe("Die <mark>Rechnung</mark> ist offen");
  });

  it("relaxes the filters in ONE query and names every number (K-007)", async () => {
    const { client, calls } = fakeClient([
      { hits: { total: { value: 0 }, hits: [] }, aggregations: {} },
      // Name resolution of the people field: a separate query before the search.
      { aggregations: { usernames: { buckets: [] } } },
      { hits: { total: { value: 0 }, hits: [] }, aggregations: {
        withoutAll: { doc_count: 30 },
        without_rooms: { doc_count: 12 },
        without_authors: { doc_count: 0 },
      } },
    ]);
    const response = await performSearch({ client, alias: "test", config }, {
      user: user(["room-a", "room-b"]),
      request: { q: "Rechnung", rooms: ["room-a"], authors: ["mira"] },
    });
    expect(response.total).toBe(0);
    // Every set filter with the number without exactly it, plus the one without all.
    expect(response.relaxedOptions).toEqual([
      { filter: "rooms", total: 12 },
      { filter: "authors", total: 0 },
    ]);
    expect(response.relaxedTotal).toBe(30);
    // Fallback for older callers: the first filter whose removal helps.
    expect(response.relaxed).toEqual({ filter: "rooms", total: 12 });
    expect(calls).toHaveLength(3);
    // The relaxed query keeps the access protection too: both permitted
    // rooms, not some foreign one.
    expect(JSON.stringify(calls[2])).toContain('"rid":["room-a","room-b"]');
  });

  it("the relaxation names mentions and link as their own filters (K-059)", async () => {
    // Own names are mandatory: the relaxation computes per clause name, and
    // the interface needs the name to remove the right chip.
    const { client } = fakeClient([
      { hits: { total: { value: 0 }, hits: [] }, aggregations: {} },
      { hits: { total: { value: 0 }, hits: [] }, aggregations: {
        withoutAll: { doc_count: 5 },
        without_link: { doc_count: 4 },
        without_mentions: { doc_count: 3 },
      } },
    ]);
    const response = await performSearch({ client, alias: "test", config }, {
      user: user(["room-a"]),
      request: { q: "Protokoll mentions:tom has:link" },
    });
    expect(response.relaxedOptions).toEqual([
      { filter: "link", total: 4 },
      { filter: "mentions", total: 3 },
    ]);
  });

  it("after and before are two clauses so each can drop on its own", () => {
    const clauses = filtersOf(bodyFor({ after: "2026-10-01", before: "2026-10-31" }));
    const ranges = clauses.filter((entry) => "range" in entry) as Array<{ range: { ts: Record<string, string> } }>;
    expect(ranges).toHaveLength(2);
    expect(ranges[0]?.range.ts.gte).toBe("2026-10-01T00:00:00.000Z");
    expect(ranges[1]?.range.ts.lt).toBe("2026-11-01T00:00:00.000Z");
  });

  it("with both time bounds the relaxation names each separately", async () => {
    // A shared range clause could only be dropped as a whole: the card
    // wants "without from" and "without until" as two actions, though.
    const { client } = fakeClient([
      { hits: { total: { value: 0 }, hits: [] }, aggregations: {} },
      { aggregations: { withoutAll: { doc_count: 9 }, without_after: { doc_count: 4 }, without_before: { doc_count: 6 } } },
    ]);
    const response = await performSearch({ client, alias: "test", config }, {
      user: user(["room-a"]),
      request: { q: "Rechnung", after: "2026-10-01", before: "2026-11-30" },
    });
    expect(response.relaxedOptions).toEqual([
      { filter: "after", total: 4 },
      { filter: "before", total: 6 },
    ]);
    expect(response.relaxedTotal).toBe(9);
    // Old behaviour stays: the first helpful filter in the order.
    expect(response.relaxed).toEqual({ filter: "after", total: 4 });
  });

  it("the relaxed query is a filter aggregation with a bool wrapper", async () => {
    // and answers 400 (parsing_exception, measured against the test node on
    // 02.12.2026). This assertion pins the shape without needing the node.
    const { client, calls } = fakeClient([
      { hits: { total: { value: 0 }, hits: [] }, aggregations: {} },
      { aggregations: { withoutAll: { doc_count: 0 }, without_rooms: { doc_count: 0 } } },
    ]);
    await performSearch({ client, alias: "test", config }, {
      user: user(["room-a", "room-b"]),
      request: { q: "Rechnung", rooms: ["room-a"] },
    });
    const aggs = JSON.stringify(calls[1]?.aggs);
    expect(aggs).toContain('"without_rooms":{"filter":{"bool":{"filter"');
    expect(aggs).toContain('"withoutAll":{"filter":{"bool":{"filter"');
  });

  it("without set filters there is no relaxation hint", async () => {
    const { client, calls } = fakeClient([{ hits: { total: { value: 0 }, hits: [] }, aggregations: {} }]);
    const response = await performSearch({ client, alias: "test", config }, {
      user: user(["room-a"]),
      request: { q: "notpresent" },
    });
    expect(response.relaxed).toBeUndefined();
    expect(response.relaxedOptions).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it("a full page delivers a page pointer, a short one does not", async () => {
    const full = fakeClient([
      {
        hits: {
          total: { value: 100 },
          hits: Array.from({ length: 2 }, (_unused, index) =>
            hit({ id: `m${index}`, rid: "room-a", msg: "Rechnung" }, 1, [2 - index, 1, `m${index}`]),
          ),
        },
        aggregations: {},
      },
    ]);
    const response = await performSearch({ client: full.client, alias: "test", config }, {
      user: user(["room-a"]),
      request: { q: "Rechnung", size: 2 },
    });
    expect(response.nextCursor).toBeDefined();

    const short = fakeClient([
      { hits: { total: { value: 1 }, hits: [hit({ id: "m1", rid: "room-a", msg: "Rechnung" })] }, aggregations: {} },
    ]);
    const shortResponse = await performSearch({ client: short.client, alias: "test", config }, {
      user: user(["room-a"]),
      request: { q: "Rechnung", size: 2 },
    });
    expect(shortResponse.nextCursor).toBeUndefined();
  });

  it("puts the cursor into the query as search_after", async () => {
    const { client, calls } = fakeClient([
      { hits: { total: { value: 5 }, hits: [hit({ id: "m1", rid: "room-a", msg: "Rechnung" })] }, aggregations: {} },
    ]);
    const first = await performSearch({ client, alias: "test", config }, {
      user: user(["room-a"]),
      request: { q: "Rechnung", size: 1 },
    });
    expect(first.nextCursor).toBeDefined();
    const request: SearchRequest = { q: "Rechnung", size: 1, cursor: first.nextCursor };
    await performSearch({ client, alias: "test", config }, { user: user(["room-a"]), request });
    expect(calls[1]?.search_after).toEqual([1, 1, "x"]);
  });

  it("an error from OpenSearch becomes 503, not 500", async () => {
    const client: SearchClient = { search: vi.fn().mockRejectedValue(new Error("connection gone")) };
    expect(
      await statusOf(
        performSearch({ client, alias: "test", config }, { user: user(["room-a"]), request: { q: "Rechnung" } }),
      ),
    ).toBe(503);
  });

  it("parser warnings stand in the answer", async () => {
    const { client } = fakeClient([{ hits: { total: { value: 0 }, hits: [] }, aggregations: {} }]);
    const response = await performSearch({ client, alias: "test", config }, {
      user: user(["room-a"]),
      request: { q: '"offen' },
    });
    expect(response.warnings.map(warningText).join(" ")).toMatch(/quote/);
  });
});

describe("block list in the access protection (K-016 L7)", () => {
  function blocker(rooms: string[], blocked: string[]): UserContext {
    return { ...user(rooms), blockedUserIds: new Set(blocked) };
  }

  function capturing(): { client: SearchClient; bodies: Array<Record<string, unknown>> } {
    const bodies: Array<Record<string, unknown>> = [];
    const client: SearchClient = {
      async search(params) {
        bodies.push(params.body);
        return { body: { hits: { total: { value: 0 }, hits: [] }, aggregations: {} } };
      },
    };
    return { client, bodies };
  }

  it("messages of blocked people drop out of hits and facets", async () => {
    // The exclusion stands in the access protection and not in a filter: on
    // relaxation it must not drop, otherwise "without filter" would bring the
    // blocked messages back.
    const { client, bodies } = capturing();
    await performSearch({ client, alias: "test", config }, {
      user: blocker(["room-a"], ["blocked-1"]),
      request: { q: "Rechnung" },
    });
    const sent = JSON.stringify(bodies[0]);
    expect(sent).toContain('"u_id"');
    expect(sent).toContain("blocked-1");
    // Permission and block stand together in the first (non-relaxable)
    // clause.
    const query = (bodies[0] as { query: { function_score?: { query: unknown }; bool?: unknown } }).query;
    const inner = query.function_score?.query ?? query;
    const filter = (inner as { bool: { filter: unknown[] } }).bool.filter;
    expect(JSON.stringify(filter[0])).toContain("must_not");
  });

  it("the block stays in place on relaxation too", async () => {
    // The exclusion belongs in the access protection, not in a filter: the
    // relaxation ("without filter") must not take it away, otherwise it would bring
    // exactly the blocked messages back.
    const bodies: Array<Record<string, unknown>> = [];
    const client: SearchClient = {
      async search(params) {
        bodies.push(params.body);
        return { body: { hits: { total: { value: 0 }, hits: [] }, aggregations: {} } };
      },
    };
    await performSearch({ client, alias: "test", config }, {
      user: blocker(["room-a"], ["blocked-1"]),
      request: { q: "Rechnung", authors: ["mira"] },
    });
    // The second query is the relaxation — unless the name resolution
    // triggered one of its own. Therefore it is found via its aggregation
    // and not via its position (which hung on a warm module cache).
    const relaxation = bodies.find((body) => (body as { aggs?: Record<string, unknown> }).aggs?.withoutAll !== undefined) as
      | { aggs?: Record<string, unknown> }
      | undefined;
    expect(relaxation?.aggs).toBeTypeOf("object");
    const relaxationAggs = relaxation?.aggs ?? {};
    const names = Object.keys(relaxationAggs);
    expect(names).toContain("withoutAll");
    for (const name of names) {
      expect(JSON.stringify(relaxationAggs[name]), name).toContain("blocked-1");
    }
  });

  it("splits long block lists into clauses of 1000", async () => {
    // OpenSearch takes at most 1024 values per terms clause; beyond that the
    // own search breaks with 400. Several exclusion clauses are AND-combined.
    const many = Array.from({ length: 1_500 }, (_unused, index) => `blocked-${index}`);
    const { client, bodies } = capturing();
    await performSearch({ client, alias: "test", config }, {
      user: blocker(["room-a"], many),
      request: { q: "Rechnung" },
    });
    const query = (bodies[0] as { query: { function_score?: { query: unknown }; bool?: unknown } }).query;
    const outer = (query.function_score?.query ?? query) as { bool: { filter: unknown[] } };
    const inner = JSON.stringify(outer.bool.filter[0]);
    expect(inner.match(/must_not/g)?.length).toBe(1);
    // Two terms clauses (1000 + 500) in the same must_not.
    expect(inner.match(/"u_id"/g)?.length).toBe(2);
  });

  it("does not shorten a very long block list (the cap belongs only in the room rows)", async () => {
    // A cap on the chunking would silently drop out of the access protection
    // from 5000 blocked people on: the remaining messages would be visible again.
    const many = Array.from({ length: 6_000 }, (_unused, index) => `blocked-${index}`);
    const { client, bodies } = capturing();
    await performSearch({ client, alias: "test", config }, {
      user: blocker(["room-a"], many),
      request: { q: "Rechnung" },
    });
    const query = (bodies[0] as { query: { function_score?: { query: unknown }; bool?: unknown } }).query;
    const outer = (query.function_score?.query ?? query) as { bool: { filter: unknown[] } };
    const named = new Set((JSON.stringify(outer.bool.filter[0]).match(/"blocked-\d+"/g) ?? []).map((value) => value.slice(1, -1)));
    expect(named.size).toBe(6_000);
  });

  it("without a block list the body stays without exclusion", async () => {
    const { client, bodies } = capturing();
    await performSearch({ client, alias: "test", config }, {
      user: user(["room-a"]),
      request: { q: "Rechnung" },
    });
    expect(JSON.stringify(bodies[0])).not.toContain("must_not");
  });
});

describe("page pointer after a change of the default sorting (K-012)", () => {
  function pager(): { client: SearchClient; calls: Array<Record<string, unknown>> } {
    const calls: Array<Record<string, unknown>> = [];
    const client: SearchClient = {
      async search(params) {
        calls.push(params.body);
        const body = params.body as { size: number; search_after?: unknown[] };
        const count = body.search_after === undefined ? body.size : 1;
        return {
          body: {
            hits: {
              total: { value: 100 },
              hits: Array.from({ length: count }, (_unused, index) => ({
                _id: `doc-${index}`,
                _score: 1,
                _source: { id: `doc-${index}`, msg: "Rechnung", rid: "room-a" },
                sort: [`2026-01-0${index + 1}T00:00:00.000Z`, "a", `doc-${index}`],
              })),
            },
            aggregations: {},
          },
        };
      },
    };
    return { client, calls };
  }

  it("an open page continues with its effective sorting, even when the default is different by now", async () => {
    // K-012: whoever changes the default sorting must not lock out open pages
    // with 400. The effective sorting therefore stands in the page pointer.
    const first = pager();
    const page1 = await performSearch({ client: first.client, alias: "test", config: { ...config, defaultSort: "newest" } }, {
      user: user(["room-a"]),
      request: { q: "Rechnung", size: 2 },
    });
    expect(page1.nextCursor).toBeTypeOf("string");

    const second = pager();
    const page2 = await performSearch({ client: second.client, alias: "test", config: { ...config, defaultSort: "oldest" } }, {
      user: user(["room-a"]),
      request: { q: "Rechnung", size: 2, cursor: page1.nextCursor },
    });
    // No error, and the continuation keeps sorting like the first page.
    expect(page2.hits.map((hit) => hit.id)).toEqual(["doc-0"]);
    expect(second.calls[0]?.sort).toEqual([{ ts: { order: "desc" } }, { id: { order: "asc" } }]);
  });

  it("an explicitly different sorting stays an error", async () => {
    const first = pager();
    const page1 = await performSearch({ client: first.client, alias: "test", config: { ...config, defaultSort: "newest" } }, {
      user: user(["room-a"]),
      request: { q: "Rechnung", size: 2 },
    });
    await expect(
      performSearch({ client: pager().client, alias: "test", config }, {
        user: user(["room-a"]),
        request: { q: "Rechnung", size: 2, sort: "oldest", cursor: page1.nextCursor },
      }),
    ).rejects.toThrow(/cursor/i);
  });
});

/**
 * The display name follows the Rocket.Chat setting (K-044).
 *
 * The server decides; the interface keeps reading `name ?? username`.
 * Therefore the assertion here is: the field `name` carries exactly the name
 * that the setting prescribes — in hits AND in the people facet.
 */
describe("display name follows UI_Use_Real_Name (K-044)", () => {
  function names(useRealName: boolean): DisplayNames {
    return { useRealName: async () => useRealName };
  }

  function answer(): unknown {
    return {
      hits: {
        total: { value: 1 },
        hits: [
          {
            _id: "m1",
            _score: 1,
            sort: ["2026-11-01T10:00:00.000Z", "x"],
            _source: {
              id: "m1",
              rid: "room-a",
              msg: "Text",
              u_id: "u-1",
              u_username: "mira",
              u_name: "Mira Muster",
              ts: "2026-11-01T10:00:00.000Z",
            },
          },
        ],
      },
      aggregations: {
        rooms: { buckets: [{ key: "room-a", doc_count: 4, label: { hits: { hits: [{ _source: { room_name: "marketing" } }] } } }] },
        authors: { buckets: [{ key: "mira", doc_count: 4, label: { hits: { hits: [{ _source: { u_name: "Mira Muster" } }] } } }] },
      },
    };
  }

  function client(): SearchClient {
    return { search: async () => ({ body: answer() }) };
  }

  async function call(useRealName: boolean) {
    return performSearch({ client: client(), alias: "test", config, names: names(useRealName) }, {
      user: user(["room-a"]),
      request: { q: "Text" },
    });
  }

  it("shows the display name in hit and facet with the setting switched on", async () => {
    const response = await call(true);
    expect(response.hits[0]?.author).toMatchObject({ username: "mira", name: "Mira Muster" });
    expect(response.facets.authors).toEqual([{ key: "mira", name: "Mira Muster", count: 4 }]);
  });

  it("shows the user name in hit and facet with the setting switched off", async () => {
    const response = await call(false);
    expect(response.hits[0]?.author).toMatchObject({ username: "mira", name: "mira" });
    expect(response.facets.authors).toEqual([{ key: "mira", name: "mira", count: 4 }]);
  });

  it("leaves the room name untouched", async () => {
    const response = await call(false);
    expect(response.facets.rooms).toEqual([{ key: "room-a", name: "marketing", count: 4 }]);
  });
});

/**
 * Room topic and description as their own rows (K-047).
 *
 * Two assertions carry the card: a word from the topic delivers the ROOM
 * (not its thousand messages), and a room without permission does not appear.
 * Both run through their own aggregation in the same call — aggregations
 * compute on the hit set, so it has to be `global` and carry the access
 * protection itself.
 */
describe("room rows from topic and description (K-047)", () => {
  function roomAggOf(body: Record<string, unknown>): Record<string, unknown> | undefined {
    return (body.aggs as Record<string, Record<string, unknown>> | undefined)?.room_hits;
  }

  function bucket(rid: string, source: Record<string, unknown>, count = 3): unknown {
    return { key: rid, doc_count: count, label: { hits: { hits: [{ _source: { rid, ...source } }] } } };
  }

  function answerWith(rooms: {
    topic?: unknown[];
    description?: unknown[];
  }, hits: unknown[] = [], total?: number): unknown {
    return {
      hits: { total: { value: hits.length }, hits },
      aggregations: {
        room_hits: {
          topic: { rooms: { buckets: rooms.topic ?? [] } },
          description: { rooms: { buckets: rooms.description ?? [] } },
          ...(total === undefined ? {} : { total: { rooms: { value: total } } }),
        },
      },
    };
  }

  function fakeClient(answers: unknown[]): { client: SearchClient; calls: Array<Record<string, unknown>> } {
    const calls: Array<Record<string, unknown>> = [];
    const queue = [...answers];
    const client: SearchClient = {
      async search(params) {
        calls.push(params.body);
        return { body: queue.shift() ?? { hits: { total: { value: 0 }, hits: [] } } };
      },
    };
    return { client, calls };
  }

  it("the message query does not search any room fields", () => {
    // If room_topic stood in the hit query, a word from the topic would deliver
    // all messages of the room — exactly the error the card forbids.
    const body = bodyFor({ q: "Rechnungsprüfung" });
    const inner = ((body.query as Record<string, unknown>).function_score as { query: unknown } | undefined)?.query ??
      body.query;
    expect(JSON.stringify((inner as { bool: { must?: unknown } }).bool.must)).not.toContain("room_");
  });

  it("a separate aggregation searches topic and description separately", () => {
    const agg = JSON.stringify(roomAggOf(bodyFor({ q: "Rechnungsprüfung" })));
    expect(agg).toContain("room_topic");
    expect(agg).toContain("room_description");
    // Separate branches: the topic carries the room row before the description.
    expect(agg).toContain('"topic"');
    expect(agg).toContain('"description"');
  });

  it("the room aggregation carries the access protection of the search", () => {
    const body = bodyFor({ q: "Rechnungsprüfung", allowed: ["room-a"] });
    const scoped = (roomAggOf(body) as { aggs: { topic: { filter: { bool: { filter: unknown[] } } } } }).aggs.topic.filter;
    expect(scoped.bool.filter[0]).toEqual({ terms: { rid: ["room-a"] } });
  });

  it("a set filter applies to the room rows too", () => {
    const body = bodyFor({ q: "Rechnungsprüfung", after: "2026-01-01" });
    const scoped = (roomAggOf(body) as { aggs: { topic: { filter: { bool: { filter: unknown[] } } } } }).aggs.topic.filter;
    expect(JSON.stringify(scoped.bool.filter)).toContain('"ts"');
  });

  it("an excluded word applies to the room rows too", () => {
    const body = bodyFor({ q: "Rechnung -Werbung" });
    const scoped = (roomAggOf(body) as { aggs: { topic: { filter: { bool: { must_not?: unknown } } } } }).aggs.topic.filter;
    const excluded = JSON.stringify(scoped.bool.must_not);
    expect(excluded).toContain("Werbung");
    // The word start counts too (like `msg.prefix` for the messages): otherwise
    // a room would stay whose topic carries the word only as a word part.
    expect(excluded).toContain("match_phrase_prefix");
  });

  it("without search text there are no room rows", () => {
    // A pure filter search has no topic to hit; the aggregation would be
    // load without a result.
    expect(roomAggOf(bodyFor({ q: "" }))).toBeUndefined();
  });

  it("a word that stands only in the topic delivers a room row and no message", async () => {
    const { client } = fakeClient([
      answerWith({ topic: [bucket("room-a", { room_name: "marketing", room_type: "c", room_topic: "Rechnungsprüfung Q4" })] }),
    ]);
    const response = await performSearch({ client, alias: "test", config }, {
      user: user(["room-a"]),
      request: { q: "Rechnungsprüfung" },
    });
    expect(response.total).toBe(0);
    expect(response.hits).toEqual([]);
    expect(response.roomHits).toEqual([
      {
        rid: "room-a",
        roomName: "marketing",
        roomType: "c",
        field: "topic",
        snippet: "<mark>Rechnungsprüfung</mark> Q4",
      },
    ]);
  });

  it("a room row suppresses the hint to leave a filter out", async () => {
    // The sentence "No hits, without the filter there would be some" would be false
    // when a room stands next to it.
    const { client, calls } = fakeClient([
      answerWith({ topic: [bucket("room-a", { room_name: "marketing", room_topic: "Rechnungsprüfung" })] }),
    ]);
    const response = await performSearch({ client, alias: "test", config }, {
      user: user(["room-a"]),
      request: { q: "Rechnungsprüfung", after: "2030-01-01" },
    });
    expect(response.roomHits).toHaveLength(1);
    expect(response.relaxed).toBeUndefined();
    expect(response.relaxedOptions).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it("a room with a hit in both fields stands once, with the snippet from the topic", async () => {
    const { client } = fakeClient([
      answerWith({
        topic: [bucket("room-a", { room_name: "marketing", room_topic: "Rechnungsprüfung Q4" })],
        description: [
          bucket("room-a", { room_name: "marketing", room_description: "Rechnungsprüfung im Haus" }),
          bucket("room-b", { room_name: "einkauf", room_description: "Rechnungsprüfung extern" }),
        ],
      }),
    ]);
    const response = await performSearch({ client, alias: "test", config }, {
      user: user(["room-a", "room-b"]),
      request: { q: "Rechnungsprüfung" },
    });
    expect(response.roomHits?.map((hit) => [hit.rid, hit.field])).toEqual([
      ["room-a", "topic"],
      ["room-b", "description"],
    ]);
  });

  it("escapes HTML from the topic", async () => {
    const { client } = fakeClient([
      answerWith({ topic: [bucket("room-a", { room_topic: "<b>Rechnung</b>" })] }),
    ]);
    const response = await performSearch({ client, alias: "test", config }, {
      user: user(["room-a"]),
      request: { q: "Rechnung" },
    });
    expect(response.roomHits?.[0]?.snippet).toBe("&lt;b&gt;<mark>Rechnung</mark>&lt;/b&gt;");
  });

  it("the list is capped at five rows", async () => {
    // Two branches with five buckets each could deliver ten rows; above the
    // hit list that would be a second results page.
    const many = Array.from({ length: 6 }, (_unused, index) => bucket(`room-${index}`, { room_topic: `Rechnungsprüfung ${index}` }));
    const { client } = fakeClient([answerWith({ topic: many, description: many })]);
    const response = await performSearch({ client, alias: "test", config }, {
      user: user(many.map((_unused, index) => `room-${index}`)),
      request: { q: "Rechnungsprüfung" },
    });
    expect(response.roomHits).toHaveLength(5);
  });

  it("without room hits the answer stays as before", async () => {
    const { client } = fakeClient([answerWith({})]);
    const response = await performSearch({ client, alias: "test", config }, {
      user: user(["room-a"]),
      request: { q: "Rechnung" },
    });
    expect("roomHits" in response).toBe(false);
  });

  /* ------------------------------------------- total number of rooms (K-078) */

  it("the aggregation counts the matching rooms without a second query", () => {
    // The cap stays at five rows (K-070). The total beside it is a
    // cardinality in the SAME call: a second request per search would be the
    // price for making "5 rooms" distinguishable from "5 or more".
    const group = roomAggOf(bodyFor({ q: "Rechnungsprüfung" })) as {
      aggs: { total: { filter: Record<string, unknown>; aggs: { rooms: { cardinality: { field: string } } } } };
    };
    expect(group.aggs.total.aggs.rooms.cardinality.field).toBe("rid");
  });

  it("the count branch unites topic and description", () => {
    // A room that hits only in the topic and one that hits only in the description
    // are two rooms. Whoever counts only one branch reports half.
    const group = roomAggOf(bodyFor({ q: "Rechnungsprüfung" })) as {
      aggs: { total: { filter: { bool: { must?: unknown[] } } } };
    };
    const union = (group.aggs.total.filter.bool.must?.[0] ?? {}) as {
      bool?: { should?: unknown[]; minimum_should_match?: number };
    };
    expect(union.bool?.minimum_should_match).toBe(1);
    const clauses = JSON.stringify(union.bool?.should);
    expect(clauses).toContain("room_topic");
    expect(clauses).toContain("room_description");
  });

  it("the permission check of the count branch is the one of the rows", () => {
    // Otherwise the number would count rooms the person may not read — and
    // would stand next to a shorter list.
    const body = bodyFor({ q: "Rechnungsprüfung", allowed: ["room-a"] });
    const group = roomAggOf(body) as { aggs: { total: { filter: { bool: { filter: unknown[] } } } } };
    expect(group.aggs.total.filter.bool.filter[0]).toEqual({ terms: { rid: ["room-a"] } });
  });

  it("names the total beside the five rows", async () => {
    const many = Array.from({ length: 6 }, (_unused, index) => bucket(`room-${index}`, { room_topic: `Rechnungsprüfung ${index}` }));
    const { client, calls } = fakeClient([answerWith({ topic: many }, [], 12)]);
    const response = await performSearch({ client, alias: "test", config }, {
      user: user(many.map((_unused, index) => `room-${index}`)),
      request: { q: "Rechnungsprüfung" },
    });
    expect(response.roomHits).toHaveLength(5);
    expect(response.roomHitsTotal).toBe(12);
    expect(calls, "exactly one query").toHaveLength(1);
  });

  it("stays with the row count without a cap", async () => {
    const { client } = fakeClient([
      answerWith({ topic: [bucket("room-a", { room_topic: "Rechnungsprüfung" })], description: [bucket("room-b", { room_description: "Rechnungsprüfung" })] }, [], 2),
    ]);
    const response = await performSearch({ client, alias: "test", config }, {
      user: user(["room-a", "room-b"]),
      request: { q: "Rechnungsprüfung" },
    });
    expect(response.roomHits).toHaveLength(2);
    expect(response.roomHitsTotal).toBe(2);
  });

  it("the total is never smaller than the shown rows", async () => {
    // Above its accuracy threshold `cardinality` is an estimate and can come
    // out too low. "5 of 3 rooms" would be a contradiction in the own answer;
    // the rows are evidenced, so the number is too.
    const many = Array.from({ length: 6 }, (_unused, index) => bucket(`room-${index}`, { room_topic: `Rechnungsprüfung ${index}` }));
    const { client } = fakeClient([answerWith({ topic: many }, [], 3)]);
    const response = await performSearch({ client, alias: "test", config }, {
      user: user(many.map((_unused, index) => `room-${index}`)),
      request: { q: "Rechnungsprüfung" },
    });
    expect(response.roomHits).toHaveLength(5);
    expect(response.roomHitsTotal).toBe(5);
  });

  it("without a counter in the answer the field stays away", async () => {
    // A foreign caller (or an older index) does not deliver the aggregation;
    // the answer should then not claim "0 rooms".
    const { client } = fakeClient([
      answerWith({ topic: [bucket("room-a", { room_topic: "Rechnungsprüfung" })] }),
    ]);
    const response = await performSearch({ client, alias: "test", config }, {
      user: user(["room-a"]),
      request: { q: "Rechnungsprüfung" },
    });
    expect(response.roomHits).toHaveLength(1);
    expect("roomHitsTotal" in response).toBe(false);
  });

  it("counts no rooms when there are no rows", async () => {
    const { client } = fakeClient([answerWith({}, [], 4)]);
    const response = await performSearch({ client, alias: "test", config }, {
      user: user(["room-a"]),
      request: { q: "Rechnungsprüfung" },
    });
    expect("roomHits" in response).toBe(false);
    expect("roomHitsTotal" in response).toBe(false);
  });
});

describe("search syntax operators in the filter construction (K-058)", () => {
  type Range = { range: { ts: { gte?: string; lt?: string } } };

  function rangesOf(searchBody: Record<string, unknown>): Range[] {
    return filtersOf(searchBody).filter((entry) => "range" in entry) as unknown as Range[];
  }

  function termsOf(searchBody: Record<string, unknown>): Array<Record<string, unknown>> {
    return filtersOf(searchBody).filter((entry) => "term" in entry);
  }

  it("is:pinned becomes a term filter on pinned:true", () => {
    const body = bodyFor({ q: "is:pinned Rechnung" });
    expect(termsOf(body)).toContainEqual({ term: { pinned: true } });
  });

  it("without is:pinned no pinning clause stands in the query", () => {
    expect(termsOf(bodyFor({ q: "Rechnung" }))).toEqual([]);
  });

  it("on: sets both day bounds to the same day — in the zone of the person", () => {
    // K-042 inherits: 23:30 local time on the searched day belongs to it, 00:30 of
    // the following day does not. Therefore gte and lt are two bounds of the same day.
    const ranges = rangesOf(bodyFor({ q: "on:2026-11-01", timeZone: "Europe/Berlin" }));
    expect(ranges[0]?.range.ts.gte).toBe("2026-10-31T23:00:00.000Z");
    expect(ranges[1]?.range.ts.lt).toBe("2026-11-01T23:00:00.000Z");
  });

  it("from:me filters on the user name of the requesting person", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const client: SearchClient = {
      async search(params) {
        calls.push(params.body ?? {});
        return { body: { hits: { total: { value: 0 }, hits: [] }, aggregations: {} } };
      },
    };
    await performSearch({ client, alias: "test", config }, {
      user: user(["room-a"]),
      request: { q: "from:me Rechnung" },
    });
    // All calls together: the name resolution before it may be cached, so the
    // number of requests is not part of the statement.
    const body = JSON.stringify(calls);
    expect(body).toContain('"u_username":"mira"');
    expect(body).not.toContain('"u_username":"me"');
  });

  it("@me searches the person who is really called that — not the own one", async () => {
    // The way out for a name that looks like the keyword.
    const calls: Array<Record<string, unknown>> = [];
    const client: SearchClient = {
      async search(params) {
        calls.push(params.body ?? {});
        return { body: { hits: { total: { value: 0 }, hits: [] }, aggregations: {} } };
      },
    };
    await performSearch({ client, alias: "test", config }, {
      user: user(["room-a"]),
      request: { q: "@me Rechnung" },
    });
    const body = JSON.stringify(calls);
    expect(body).toContain('"u_username":"me"');
    expect(body).not.toContain('"u_username":"mira"');
  });

  it("@name and #room reach the same filter as autor: and in:", () => {
    expect(filtersOf(bodyFor({ q: "@mira" }))).toEqual(filtersOf(bodyFor({ q: "autor:mira" })));
    expect(filtersOf(bodyFor({ q: "#alpha" }))).toEqual(filtersOf(bodyFor({ q: "in:alpha" })));
  });

  it("from:me does not pull in a namesake via the name resolution", async () => {
    // `from:me` names a user name, not a display name. If the value ran
    // through the resolution over u_name, a person would come along whose
    // display name happens to equal the own user name.
    const calls: Array<Record<string, unknown>> = [];
    const client: SearchClient = {
      async search(params) {
        calls.push(params.body ?? {});
        if (JSON.stringify(params.body).includes('"u_name"')) {
          // Answer to a name resolution: a namesake.
          return {
            body: {
              hits: { total: { value: 0 }, hits: [] },
              aggregations: { usernames: { buckets: [{ key: "mira2" }] } },
            },
          };
        }
        return { body: { hits: { total: { value: 0 }, hits: [] }, aggregations: {} } };
      },
    };
    await performSearch({ client, alias: "test", config }, {
      // Own id: the resolution cache hangs on the person.
      user: { ...user(["room-a"]), userId: "user-self-1" },
      request: { q: "from:me selfcheck" },
    });
    const body = JSON.stringify(calls);
    expect(body).toContain('"u_username":"mira"');
    expect(body).not.toContain("mira2");
  });
});

describe("mentions and links in the filter construction (K-059)", () => {
  it("mentions:name becomes a terms filter on mention_usernames", () => {
    const filters = filtersOf(bodyFor({ q: "mentions:mira" }));
    expect(filters).toContainEqual({ terms: { mention_usernames: ["mira"] } });
  });

  it("the spelling of the name does not change the hit", () => {
    // User names are written in lower case in Rocket.Chat; whoever types "Mira"
    // means the same person. The parser passes the value through, the filter
    // construction compares lower case.
    expect(filtersOf(bodyFor({ q: "mentions:Mira" }))).toEqual(filtersOf(bodyFor({ q: "mentions:mira" })));
  });

  it("mentions:me inserts the own user name", () => {
    const filters = filtersOf(bodyFor({ q: "mentions:me Rechnung" }));
    expect(filters).toContainEqual({ terms: { mention_usernames: ["mira"] } });
  });

  it("mentions:me does not pull in a namesake via the name resolution", async () => {
    // As with from:me: the value is a user name, not a display name. A
    // resolution over u_name would pull in a person with the same display name.
    const calls: Array<Record<string, unknown>> = [];
    const client: SearchClient = {
      async search(params) {
        calls.push(params.body ?? {});
        return {
          body: {
            hits: { total: { value: 0 }, hits: [] },
            aggregations: { usernames: { buckets: [{ key: "mira2" }] } },
          },
        };
      },
    };
    await performSearch({ client, alias: "test", config }, {
      user: { ...user(["room-a"]), userId: "user-self-2" },
      request: { q: "mentions:me selfcheck" },
    });
    const body = JSON.stringify(calls);
    expect(body).toContain('"mention_usernames":["mira"]');
    expect(body).not.toContain("mira2");
  });

  it("mentions:me with an empty user name narrows instead of opening", () => {
    // As with from:me: the auth layer sets username: "" when Rocket.Chat does
    // not deliver the field (src/auth/user.ts). An empty value must yield a clause
    // without hits — otherwise mentions:me delivers the unfiltered set
    // and the search claims a filter it does not apply.
    expect(mentionValues(parseQuery("mentions:me"), { username: "" })).toEqual([""]);
  });

  it("without mentions: no mention clause stands in the query", () => {
    expect(JSON.stringify(filtersOf(bodyFor({ q: "Rechnung" })))).not.toContain("mention_usernames");
  });

  it("has:link becomes a term filter on has_link:true", () => {
    expect(filtersOf(bodyFor({ q: "has:link Rechnung" }))).toContainEqual({ term: { has_link: true } });
  });

  it("has:link and has:datei stand next to each other in the query", () => {
    const filters = filtersOf(bodyFor({ q: "has:link has:datei Protokoll" }));
    expect(filters).toContainEqual({ term: { has_link: true } });
    expect(filters).toContainEqual({ term: { has_file: true } });
  });

  it("without has:link no link clause stands in the query", () => {
    expect(filtersOf(bodyFor({ q: "Protokoll" }))).not.toContainEqual({ term: { has_link: true } });
  });
});

describe("day bounds in the time zone (K-042)", () => {
  type Range = { range: { ts: { gte?: string; lt?: string } } };

  function rangesOf(searchBody: Record<string, unknown>): Range[] {
    return filtersOf(searchBody).filter((entry) => "range" in entry) as unknown as Range[];
  }

  it("after begins the day in the named zone", () => {
    const [after] = rangesOf(bodyFor({ after: "2026-12-03", timeZone: "Europe/Berlin" }));
    expect(after?.range.ts.gte).toBe("2026-12-02T23:00:00.000Z");
  });

  it("before includes the day in the named zone", () => {
    const [before] = rangesOf(bodyFor({ before: "2026-12-03", timeZone: "Europe/Berlin" }));
    expect(before?.range.ts.lt).toBe("2026-12-03T23:00:00.000Z");
  });

  it("Tokyo shifts the window by nine hours", () => {
    const [after] = rangesOf(bodyFor({ after: "2026-12-03", timeZone: "Asia/Tokyo" }));
    expect(after?.range.ts.gte).toBe("2026-12-02T15:00:00.000Z");
  });

  it("an unknown zone yields UTC bounds, not an exception", () => {
    const ranges = rangesOf(bodyFor({ after: "2026-12-03", before: "2026-12-03", timeZone: "Mars/Olympus" }));
    expect(ranges[0]?.range.ts.gte).toBe("2026-12-03T00:00:00.000Z");
    expect(ranges[1]?.range.ts.lt).toBe("2026-12-04T00:00:00.000Z");
  });

  it("the zone stands in the fingerprint only when a day is set", () => {
    // Otherwise every open page would get a new fingerprint at rollout
    // and the first "more hits" request a 400.
    const base = { parsed: parseQuery("Rechnung"), sort: "relevance" as const, size: 25, config };
    const filters = (extra: Record<string, unknown>) => ({
      allowedRoomIds: ["room-a"],
      threads: "include" as const,
      ...extra,
    });
    const withoutDay = queryFingerprint({ ...base, filters: filters({}) });
    expect(queryFingerprint({ ...base, filters: filters({ timeZone: "Europe/Berlin" }) })).toBe(withoutDay);
    const withDay = queryFingerprint({ ...base, filters: filters({ after: "2026-12-03" }) });
    expect(queryFingerprint({ ...base, filters: filters({ after: "2026-12-03", timeZone: "Europe/Berlin" }) })).not.toBe(
      withDay,
    );
  });

  it("the zone from the request reaches the query", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const client: SearchClient = {
      async search(params) {
        calls.push(params.body ?? {});
        return { body: { hits: { total: { value: 0 }, hits: [] }, aggregations: {} } };
      },
    };
    await performSearch({ client, alias: "test", config }, {
      user: user(["room-a"]),
      request: { q: "Rechnung", after: "2026-12-03", timeZone: "Europe/Berlin" },
    });
    // The clause itself, not somewhere in the body: otherwise `lt` instead of
    // `gte` would not be visible.
    const [after] = rangesOf(calls[0] as Record<string, unknown>);
    expect(after?.range.ts.gte).toBe("2026-12-02T23:00:00.000Z");
  });
});

describe("nearness query (K-051)", () => {
  function deps(search: ReturnType<typeof vi.fn>, alias: string, report?: (message: string, error: unknown) => void) {
    return {
      client: { search } as unknown as SearchClient,
      alias,
      config: { ...config, nearnessWeight: 0.1 },
      ...(report !== undefined ? { report } : {}),
    };
  }

  it("asks the near rooms via own messages of the last 90 days", async () => {
    const search = vi.fn().mockResolvedValue({
      body: { aggregations: { rooms: { buckets: [{ key: "room-near" }, { key: "room-far" }] } } },
    });
    const near = await nearnessOf(deps(search, "alias-nearness-success"), user(["room-a"]), "relevance");
    expect(near?.roomIds).toEqual(["room-near", "room-far"]);
    expect(near?.userId).toBe("user-1");
    const body = (search.mock.calls[0]?.[0] as { body: Record<string, unknown> }).body;
    expect((body.query as { bool: { filter: unknown[] } }).bool.filter).toEqual([
      { term: { u_id: "user-1" } },
      { range: { ts: { gte: "now-90d" } } },
    ]);
    expect((body.aggs as { rooms: { terms: unknown } }).rooms.terms).toEqual({ field: "rid", size: 200 });
  });

  it("does not ask when the weight is 0 or the sorting is a promise", async () => {
    const search = vi.fn();
    const zero = { ...deps(search, "alias-nearness-zero"), config: { ...config, nearnessWeight: 0 } };
    expect(await nearnessOf(zero, user(["room-a"]), "relevance")).toBeUndefined();
    expect(await nearnessOf(deps(search, "alias-nearness-new"), user(["room-a"]), "newest")).toBeUndefined();
    expect(await nearnessOf(deps(search, "alias-nearness-old"), user(["room-a"]), "oldest")).toBeUndefined();
    expect(search).not.toHaveBeenCalled();
  });

  it("a failed query drops out, reports itself and is remembered briefly", async () => {
    const search = vi.fn().mockRejectedValue(new Error("broken"));
    const report = vi.fn();
    const depsOf = deps(search, "alias-nearness-failure", report);
    const first = await nearnessOf(depsOf, user(["room-a"]), "relevance");
    const second = await nearnessOf(depsOf, user(["room-a"]), "relevance");
    expect(first?.roomIds).toEqual([]);
    expect(second?.roomIds).toEqual([]);
    // Only once: a broken query must not burden every search.
    expect(search).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledTimes(1);
  });
});

describe("buildSearchBody — negated filters (K-072)", () => {
  const mustNotOf = (body: Record<string, unknown>): unknown[] =>
    (boolOf(body).must_not as unknown[] | undefined) ?? [];

  it("a negated room stands in must_not and not as text", () => {
    const body = bodyFor({ q: "error -in:alpha" });
    expect(mustNotOf(body)).toContainEqual({ terms: { room_name: ["alpha"] } });
    expect(filtersOf(body)).not.toContainEqual({ terms: { room_name: ["alpha"] } });
    const must = JSON.stringify(boolOf(body).must);
    expect(must).toContain("error");
    expect(must).not.toContain("in:alpha");
  });

  it("negated attachments and addresses remove those hits", () => {
    expect(mustNotOf(bodyFor({ q: "-hat:datei" }))).toContainEqual({ term: { has_file: true } });
    expect(mustNotOf(bodyFor({ q: "-has:link" }))).toContainEqual({ term: { has_link: true } });
    expect(filtersOf(bodyFor({ q: "-hat:datei" }))).not.toContainEqual({ term: { has_file: true } });
  });

  it("negates pinned, thread and edited", () => {
    expect(mustNotOf(bodyFor({ q: "-is:pinned" }))).toContainEqual({ term: { pinned: true } });
    expect(mustNotOf(bodyFor({ q: "-is:thread" }))).toContainEqual({ term: { is_thread_reply: true } });
    expect(mustNotOf(bodyFor({ q: "-is:edited" }))).toContainEqual({ exists: { field: "edited_at" } });
  });

  it("negated authors check the same fields as the author filter", () => {
    const body = bodyFor({ q: "-autor:mira" });
    const excluded = JSON.stringify(mustNotOf(body));
    expect(excluded).toContain('"u_username":"mira"');
    expect(filtersOf(body)).not.toContainEqual({ terms: { room_name: ["mira"] } });
  });

  it("a negated own person resolves to the user name", () => {
    const body = bodyFor({ q: "-from:me" });
    expect(JSON.stringify(mustNotOf(body))).toContain('"u_username":"mira"');
  });

  it("negated mentions stand as terms in must_not", () => {
    expect(mustNotOf(bodyFor({ q: "-mentions:mira" }))).toContainEqual({
      terms: { mention_usernames: ["mira"] },
    });
  });
});

describe("buildSearchBody — is:edited (K-072)", () => {
  it("sets an exists filter on edited_at", () => {
    expect(filtersOf(bodyFor({ q: "is:edited" }))).toContainEqual({ exists: { field: "edited_at" } });
  });

  it("stands next to free text as a filter", () => {
    const body = bodyFor({ q: "is:edited Rechnung" });
    expect(filtersOf(body)).toContainEqual({ exists: { field: "edited_at" } });
    expect(JSON.stringify(boolOf(body).must)).toContain("Rechnung");
  });
});

describe("buildSearchBody — dateiname: (K-072)", () => {
  it("searches only in the field file_names, every word as AND", () => {
    const body = bodyFor({ q: "dateiname:quartalsbericht" });
    const must = JSON.stringify(boolOf(body).must);
    expect(must).toContain('"file_names"');
    expect(must).toContain("quartalsbericht");
    expect(must).toContain('"operator":"and"');
  });

  it("stays as an additional condition next to free text", () => {
    const body = bodyFor({ q: "dateiname:quartalsbericht Rechnung" });
    const must = JSON.stringify(boolOf(body).must);
    expect(must).toContain('"file_names"');
    expect(must).toContain("Rechnung");
  });
});

describe("buildSearchBody — Datumsgrenzen (K-072)", () => {
  it("a month becomes the month bound in the filter", () => {
    const after = JSON.stringify(filtersOf(bodyFor({ q: "nach:2026-11" })));
    expect(after).toContain("2026-11-01T00:00:00.000Z");
  });

  it("a year becomes the year bound in the filter", () => {
    const before = JSON.stringify(filtersOf(bodyFor({ q: "vor:2026" })));
    expect(before).toContain("2027-01-01T00:00:00.000Z");
  });
});

describe("K-072 fixes: fingerprint, sorting, room rows", () => {
  const base = {
    filters: { allowedRoomIds: ["a"], threads: "include" as const },
    sort: "relevance" as const,
    size: 25,
  };

  it("dateiname: changes the fingerprint (K-072)", () => {
    // `dateiname:` words do not stand in the text; without them in the fingerprint
    // a cursor would continue in another file name search.
    const empty = queryFingerprint({ ...base, parsed: parseQuery("") });
    const rechnung = queryFingerprint({ ...base, parsed: parseQuery("dateiname:rechnung") });
    const angebot = queryFingerprint({ ...base, parsed: parseQuery("dateiname:angebot") });
    expect(rechnung).not.toBe(empty);
    expect(angebot).not.toBe(rechnung);
  });

  it("order: and the alias sort: set the sorting of the search", async () => {
    // `order:` was parsed but never read; the alias `sort:` (K-072) made that
    // visible. Both must really set the sorting.
    const client = { search: vi.fn(async () => ({ body: {} })) };
    const deps = { client, alias: "x", config };
    const order = await prepareSearch(deps, { user: user(["room-a"]), request: { q: "Kampagne order:old" } });
    expect(order.sort).toBe("oldest");
    const alias = await prepareSearch(deps, {
      user: user(["room-a"]),
      request: { q: "Kampagne sortierung:alt" },
    });
    expect(alias.sort).toBe("oldest");
  });

  it("a room row drops out through -in: (K-072)", () => {
    const body = bodyFor({ q: "Budget -in:alpha" });
    const aggs = (body.aggs ?? {}) as Record<string, unknown>;
    expect(JSON.stringify(aggs.room_hits ?? {})).toContain('"room_name":["alpha"]');
  });
});

describe("searchRunner: message while the first index is being built (K-100)", () => {
  function failingClient(error: unknown): SearchClient {
    return {
      async search() {
        throw error;
      },
    };
  }

  function notFound(): Error {
    return Object.assign(new Error("index_not_found_exception: no such index [rcsearch-messages]"), {
      meta: { statusCode: 404 },
      body: { error: { type: "index_not_found_exception" } },
    });
  }

  it("a missing index means 'being built', with a marker for the interface", async () => {
    const runner = searchRunner({ client: failingClient(notFound()), alias: "rcsearch-messages", config });
    const error = await runner({}).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).statusCode).toBe(503);
    expect((error as HttpError).code).toBe("index_building");
  });

  it("another error carries the general code, not index_building", async () => {
    const runner = searchRunner({ client: failingClient(new Error("connect ECONNREFUSED")), alias: "rcsearch-messages", config });
    const error = await runner({}).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).statusCode).toBe(503);
    expect((error as HttpError).code).toBe("service_unavailable");
  });
});
