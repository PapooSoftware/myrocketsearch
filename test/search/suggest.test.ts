// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German alias inputs (hat:, nach:, vor:, autor:) and the German analyzed terms are the behaviour under test.

import { describe, expect, it } from "vitest";
import type { UserContext } from "../../src/auth/user.ts";
import { HttpError } from "../../src/http/errors.ts";
import type { SearchClient } from "../../src/search/query.ts";
import { extractWords, prefixOf, suggestTerms, type SuggestRequest } from "../../src/search/suggest.ts";

function user(rooms: string[]): UserContext {
  return { userId: "user-1", username: "mira", roles: ["user"], allowedRoomIds: new Set(rooms) };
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

/** Answer of the candidate query: message texts only. */
function sample(texts: string[]): unknown {
  return { hits: { hits: texts.map((msg, index) => ({ _id: `m${index}`, _source: { msg } })) } };
}

/** Answer of the count query: one filter aggregation per candidate and for the typed input. */
function counts(values: number[], typed?: number): unknown {
  const aggregations: Record<string, unknown> = {};
  values.forEach((value, index) => {
    aggregations[`w${index}`] = { doc_count: value };
  });
  if (typed !== undefined) aggregations.typed = { doc_count: typed };
  return { hits: { total: { value: 0 }, hits: [] }, aggregations };
}

async function run(
  client: SearchClient,
  request: SuggestRequest,
  allowed: string[] = ["raum-a", "raum-b"],
): Promise<Awaited<ReturnType<typeof suggestTerms>>> {
  return suggestTerms({ client, alias: "test" }, { user: user(allowed), request });
}

describe("suggestions: terms for the typed start (K-007)", () => {
  it("translates a direct room's name into its id, as the list does", async () => {
    // Without the same translation as in the search, a suggestion would count
    // messages the click on it does not show.
    const { client, calls } = fakeClient([sample(["Rechnung offen"]), counts([4])]);
    const withLabels: UserContext = {
      ...user(["raum-a", "dm-1"]),
      directRoomLabels: new Map([["dm-1", { name: "sam" }]]),
    };
    await suggestTerms({ client, alias: "test" }, { user: withLabels, request: { q: "rech in:sam" } });
    expect(JSON.stringify(calls[1])).toContain('{"terms":{"rid":["dm-1"]}}');
  });

  it("under three characters there are no suggestions and no request", async () => {
    const { client, calls } = fakeClient([]);
    const response = await run(client, { q: "re" });
    expect(response.terms).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it("candidates come from the prefix field and only from allowed rooms", async () => {
    const { client, calls } = fakeClient([sample(["Rechnung offen"]), counts([4])]);
    await run(client, { q: "rech", rooms: ["raum-a", "fremder-raum"] });
    expect(calls).toHaveLength(2);
    const candidates = calls[0] as Record<string, unknown>;
    const text = JSON.stringify(candidates);
    expect(text).toContain('"msg.prefix"');
    // The foreign room from the address is not in the intersection.
    expect(text).toContain('"rid":["raum-a"]');
    expect(text).not.toContain("fremder-raum");
    expect(candidates.size).toBeGreaterThan(0);
  });

  it("words are de-duplicated, ordered by frequency and lowercased", async () => {
    const { client } = fakeClient([
      sample(["Die Rechnung und die RECHNUNG", "Rechnungsprüfung offen", "Konto"]),
      counts([5, 2]),
    ]);
    const response = await run(client, { q: "Rech" });
    expect(response.terms.map((term) => term.word)).toEqual(["rechnung", "rechnungsprüfung"]);
  });

  it("the hit count per term counts the whole word, not the word parts", async () => {
    // Requirement: for "Rech", rechnung, rechnungslisten and rechnungsadresse each
    // carried 3610 because the counting went through the decompounding analyzer.
    // The number at the term belongs to the whole term (exact), so the list shows
    // different numbers and the click hits exactly that set.
    const { client, calls } = fakeClient([
      sample(["Rechnung", "Rechnungslisten", "Rechnungsadresse"]),
      counts([3610, 38, 12], 3610),
    ]);
    const response = await run(client, { q: "Rech" });
    expect(response.terms).toEqual([
      { word: "rechnung", total: 3610 },
      { word: "rechnungslisten", total: 38 },
      { word: "rechnungsadresse", total: 12 },
    ]);
    const counted = JSON.stringify(calls[1]?.aggs);
    // Whole word: exact token in the undecompounded field.
    expect(counted).toContain('"term":{"msg.exact":"rechnung"}');
    expect(counted).toContain('"term":{"msg.exact":"rechnungslisten"}');
  });

  it("the typed input keeps its hit count as the first line", async () => {
    // The first entry of the menu is the input itself. Its number is the hit
    // count of a click (search semantics with word parts), not the whole-word
    // count of the suggestions.
    const { client, calls } = fakeClient([sample(["Rechnung"]), counts([7], 3610)]);
    const response = await run(client, { q: "Rech" });
    expect(response.typed).toBe(3610);
    const aggs = calls[1]?.aggs as Record<string, { filter?: unknown }>;
    const typedText = JSON.stringify(aggs.typed?.filter);
    expect(typedText).toContain("msg.exact");
    expect(typedText).toContain("att_text");
    expect(typedText).toContain("file_names");
  });

  it("with the same word stem different numbers stand per term", async () => {
    const { client } = fakeClient([
      sample(["Rechnung", "Rechnungslisten", "Rechnungsadresse"]),
      counts([3610, 38, 12], 3610),
    ]);
    const response = await run(client, { q: "Rech" });
    expect(new Set(response.terms.map((term) => term.total))).toEqual(new Set([3610, 38, 12]));
  });

  it("the count query carries the same room filter as the candidate query", async () => {
    // Without this assurance a refactor could remove the access protection from
    // the count query without a test turning red: candidates might then come
    // from allowed rooms while the number comes from all.
    const { client, calls } = fakeClient([sample(["Rechnung"]), counts([1])]);
    await run(client, { q: "rech" }, ["raum-a"]);
    const countFilter = JSON.stringify((calls[1]?.aggs as Record<string, { filter?: unknown }>).w0?.filter);
    expect(countFilter).toContain('"rid":["raum-a"]');
  });

  it("the count query also narrows to the selected rooms", async () => {
    const { client, calls } = fakeClient([sample(["Rechnung"]), counts([1])]);
    await run(client, { q: "rech", rooms: ["raum-a"] }, ["raum-a", "raum-b"]);
    const filter = JSON.stringify((calls[1]?.aggs as Record<string, { filter?: unknown }>).w0?.filter);
    // The allowed rooms stay the upper limit, the selection stands next to it.
    expect(filter).toContain('"rid":["raum-a","raum-b"]');
    expect(filter).toContain('"rid":["raum-a"]');
  });

  it("with several words the whole input counts", async () => {
    // The click replaces only the start; what is searched is "rechnung oktober",
    // not "oktober" alone. The head counts as well (search semantics), the term exactly.
    const { client, calls } = fakeClient([sample(["Rechnung Oktober"]), counts([1], 1)]);
    const response = await run(client, { q: "rechnung okto" });
    expect(response.terms).toEqual([{ word: "oktober", total: 1 }]);
    expect(JSON.stringify(calls[0])).toContain('"query":"rechnung"');
    const counted = JSON.stringify(calls[1]?.aggs);
    expect(counted).toContain('"query":"rechnung"');
    expect(counted).toContain('"term":{"msg.exact":"oktober"}');
  });

  it("a closed phrase counts as well", async () => {
    const { client, calls } = fakeClient([sample(["Offen ist noch die Rechnung"]), counts([1])]);
    const response = await run(client, { q: '"rechnung zahlung" off' });
    expect(response.terms.map((term) => term.word)).toEqual(["offen"]);
    const phrase = '"match_phrase":{"msg.exact":{"query":"rechnung zahlung"';
    expect(JSON.stringify(calls[0])).toContain(phrase);
    expect(JSON.stringify(calls[1]?.aggs)).toContain(phrase);
  });

  it("an OR before the start belongs to the alternative", async () => {
    const { client, calls } = fakeClient([sample(["Rechnung offen"]), counts([1])]);
    const response = await run(client, { q: "kündigung OR rech" });
    expect(response.terms.map((term) => term.word)).toEqual(["rechnung"]);
    // The sample searches "kündigung" — not the words "kündigung" and "or".
    expect(JSON.stringify(calls[0])).toContain('"query":"kündigung"');
    expect(JSON.stringify(calls[0])).not.toContain('"query":"kündigung OR"');
    // What is counted is the alternative: "kündigung" as head OR "rechnung" exactly.
    const counted = JSON.stringify(calls[1]?.aggs);
    expect(counted).toContain('"query":"kündigung"');
    expect(counted).toContain('"term":{"msg.exact":"rechnung"}');
  });

  it("an excluded word is not suggested", async () => {
    const { client } = fakeClient([sample(["Kündigung Rechnung"]), counts([1])]);
    const response = await run(client, { q: "rechnung -kündigung" });
    expect(response.terms.map((term) => term.word)).toEqual(["rechnung"]);
  });

  it("an operator at the end yields no word suggestions", async () => {
    const { client, calls } = fakeClient([]);
    const response = await run(client, { q: "in:marketing" });
    expect(response.terms).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it("operators of the search line hold for the numbers", async () => {
    const { client, calls } = fakeClient([sample(["Rechnung"]), counts([2])]);
    await run(client, { q: "rechnung hat:datei is:thread" });
    const text = JSON.stringify(calls[1]);
    expect(text).toContain('"has_file":true');
    expect(text).toContain('"is_thread_reply":true');
  });

  it("without a shared room there is no request", async () => {
    const { client, calls } = fakeClient([]);
    const response = await run(client, { q: "rech", rooms: ["fremder-raum"] }, ["raum-a"]);
    expect(response.terms).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it("the person filter stands in the clauses", async () => {
    const { client, calls } = fakeClient([sample(["Rechnung"]), counts([1])]);
    await run(client, { q: "rech autor:mira" });
    expect(JSON.stringify(calls[0])).toContain("u_username");
  });

  it("time range, attachment and threads stand in the clauses", async () => {
    const { client, calls } = fakeClient([sample(["Rechnung"]), counts([1])]);
    await run(client, { q: "rech nach:2026-10-01 vor:2026-11-30 hat:datei" });
    const text = JSON.stringify(calls[0]);
    expect(text).toContain('"range":{"ts"');
    expect(text).toContain('"has_file":true');
  });

  it("from:me and is:pinned hold for the suggestions too (K-058)", async () => {
    // Otherwise a suggestion would count documents that the click does not find.
    const { client, calls } = fakeClient([sample(["Rechnung"]), counts([1])]);
    await run(client, { q: "rech from:me is:pinned" });
    const text = JSON.stringify(calls[0]);
    expect(text).toContain('"u_username":"mira"');
    expect(text).toContain('"pinned":true');
  });

  it("mentions: and has:link hold for the suggestions too (K-059)", async () => {
    // Same rule as with K-058: the suggestion may not count messages that the
    // click on the suggestion excludes.
    const { client, calls } = fakeClient([sample(["Rechnung"]), counts([1])]);
    await run(client, { q: "rech mentions:tom has:link" });
    const text = JSON.stringify(calls[0]);
    expect(text).toContain('"mention_usernames":["tom"]');
    expect(text).toContain('"has_link":true');
  });

  it("without candidates it only asks for the count of the typed input", async () => {
    // The first line of the menu is the input itself; it needs its number even
    // when no word in the index starts with the beginning.
    const { client, calls } = fakeClient([sample(["Konto", "Vertrag"]), counts([], 0)]);
    const response = await run(client, { q: "rech" });
    expect(response.terms).toEqual([]);
    expect(response.typed).toBe(0);
    expect(calls).toHaveLength(2);
  });

  it("with an equal hit count the frequency in the sample decides", async () => {
    // Otherwise, on a tie, the alphabetically first word would stand in front
    // even when it occurs more rarely in the corpus.
    const { client } = fakeClient([
      sample(["Rechnung Rechnung Rechnung", "Rechnungssache einmal"]),
      counts([9, 9]),
    ]);
    const response = await run(client, { q: "rech" });
    expect(response.terms.map((term) => term.word)).toEqual(["rechnung", "rechnungssache"]);
  });

  it("delivers at most five terms", async () => {
    const words = ["rechnung", "rechnungsprüfung", "rechnungen", "rechnungsbetrag", "rechnungskonto", "rechnungsdatum"];
    const { client } = fakeClient([sample(words), counts([6, 5, 4, 3, 2, 1])]);
    const response = await run(client, { q: "rech" });
    expect(response.terms).toHaveLength(5);
    expect(response.terms[0]).toEqual({ word: "rechnung", total: 6 });
  });

  it("limit bounds the number of terms", async () => {
    const { client } = fakeClient([sample(["rechnung", "rechnungen", "rechnungskonto"]), counts([3, 2, 1])]);
    const response = await run(client, { q: "rech", limit: 2 });
    expect(response.terms).toHaveLength(2);
  });

  it("an outage of OpenSearch becomes a 503 without naming host or index", async () => {
    const client: SearchClient = {
      async search() {
        throw new Error("connect ECONNREFUSED 10.1.2.3:9200 index rcsearch-messages-v3");
      },
    };
    let reported = "";
    const failure = await suggestTerms(
      { client, alias: "rcsearch-messages", report: (message) => (reported = message) },
      { user: user(["raum-a"]), request: { q: "rech" } },
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(HttpError);
    expect((failure as HttpError).statusCode).toBe(503);
    expect((failure as Error).message).not.toMatch(/9200|rcsearch|ECONNREFUSED/);
    expect(reported).toContain("suggestions");
  });
});

describe("prefixOf", () => {
  it("takes the last word and strips markers", () => {
    expect(prefixOf("rechnung okto")).toBe("okto");
    expect(prefixOf("  -Rech  ")).toBe("rech");
    expect(prefixOf('"rech')).toBe("rech");
    // The word start of the search (star) is no part of the word.
    expect(prefixOf("rech*")).toBe("rech");
  });

  it("bounds the length so a caller without a route check cannot send anything huge", () => {
    expect(prefixOf("x".repeat(100))).toHaveLength(40);
  });
});

describe("extractWords", () => {
  it("splits at punctuation, numbers and hyphens and keeps only the start", () => {
    const words = extractWords(["Rechnung: 4711, Rechnungs-Prüfung! (rechnung)"], "rech");
    expect(words).toEqual(["rechnung", "rechnungs"]);
  });

  it("ignores words that do not start with the beginning", () => {
    expect(extractWords(["Die Sammelrechnung"], "rech")).toEqual([]);
  });
});

describe("suggestions: negated filters and is:edited (K-072)", () => {
  it("takes negated filters into the count query", async () => {
    // Otherwise a suggestion would count documents that the click excludes.
    const { client, calls } = fakeClient([sample([]), counts([])]);
    await run(client, { q: "Rechnung -in:alpha -hat:datei" });
    const body = JSON.stringify(calls[0] ?? {});
    expect(body).toContain('"room_name":["alpha"]');
    expect(body).toContain('"has_file":true');
  });

  it("takes is:edited into the count query", async () => {
    const { client, calls } = fakeClient([sample([]), counts([])]);
    await run(client, { q: "Rechnung is:edited" });
    expect(JSON.stringify(calls[0] ?? {})).toContain('"edited_at"');
  });
});
