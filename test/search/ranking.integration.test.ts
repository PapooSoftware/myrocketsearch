// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: the German compound word (Kampagnenkontrolle) is the behaviour under test.

/**
 * Ranking and match position in the excerpt for compounds (K-055).
 *
 * Its own index and its own documents per run (pattern from
 * `blocks.integration.test.ts`): the test does not hang on the live corpus and
 * delivers the same order every run. The two statements:
 *
 * 1. Ranking: hits with the whole compound come before the partial hits, and
 *    the answer separates the total from the exact hits.
 * 2. Match position: the excerpt shows the spot where the search term acts —
 *    for a compound therefore also when the document carries only one word part
 *    (the German analyzer puts the word parts on the same position, which is
 *    why one part suffices for the hit).
 */

import { afterAll, describe, expect, it } from "vitest";
import type { UserContext } from "../../src/auth/user.ts";
import { createIndex, indexNameFor } from "../../src/index/mapping.ts";
import { performSearch, type SearchClient, type SearchResponse } from "../../src/search/query.ts";
import { dropIndices, openSearchClient, openSearchReady, uniqueName } from "../support/integration.ts";

const os = openSearchClient();
const ready = await openSearchReady(os);

const alias = uniqueName("rcsearch-it-ranking");
const created: string[] = [];
/** Created index; the search addresses it directly. */
let index = "";
/** Without a recency bonus: the ranking should come from the text alone. */
const config = { pageSize: 25, recencyWeight: 0, recencyHalfLifeDays: 180 };

const user: UserContext = {
  userId: "u1",
  username: "mira",
  roles: ["user"],
  allowedRoomIds: new Set(["raum-a"]),
};

function message(id: string, msg: string, ts: string) {
  return {
    id,
    rid: "raum-a",
    msg,
    ts,
    u_id: "u1",
    u_username: "mira",
    u_name: "Mira",
    room_name: "alpha",
    room_type: "c",
    has_file: false,
    is_thread_reply: false,
  };
}

/** Three messages with the whole compound … */
const exact = [
  message("e1", "Kampagnenkontrolle Bestandskunden im Juli", "2026-01-01T10:00:00.000Z"),
  message("e2", "Die Kampagnenkontrolle steht noch aus", "2026-01-02T10:00:00.000Z"),
  message("e3", "Kampagnenkontrolle: Zahlen liegen vor", "2026-01-03T10:00:00.000Z"),
];

/** … and three that carry only one word part. */
const partial = [
  message("t1", "Ich kontrolliere den Account dann auch nochmal", "2026-01-04T10:00:00.000Z"),
  message("t2", "Die Kampagne läuft seit Montag", "2026-01-05T10:00:00.000Z"),
  message("t3", "Kontrollpflichten der Mandanten", "2026-01-06T10:00:00.000Z"),
];

afterAll(async () => {
  if (ready) await dropIndices(os, created);
  await os.close();
});

async function prepare(): Promise<void> {
  if (index.length > 0) return;
  const name = indexNameFor(alias, 1);
  // Register before creation: if `createIndex` fails after the server-side
  // creation, `afterAll` still knows the name (pattern from
  // `test/search/author-dot.integration.test.ts`).
  created.push(name);
  await createIndex({ client: os, alias, version: 1, lang: "de" });
  index = name;
  await os.bulk({
    refresh: true,
    body: [...exact, ...partial].flatMap((doc) => [{ index: { _index: index, _id: doc.id } }, doc]),
  });
}

async function search(q: string): Promise<SearchResponse> {
  await prepare();
  return performSearch(
    { client: os as unknown as SearchClient, alias: index, config },
    { user, request: { q, sort: "relevance", size: 25 } },
  );
}

describe.skipIf(!ready)("ranking and match position for compounds (K-055)", () => {
  it("the answer separates the total from the exact hits", async () => {
    const answer = await search("Kampagnenkontrolle");
    expect(answer.total).toBe(6);
    expect(answer.exactTotal).toBe(3);
  });

  it("the exact hits come before the partial hits", async () => {
    const answer = await search("Kampagnenkontrolle");
    expect(answer.hits).toHaveLength(6);
    const exactIds = answer.hits.slice(0, 3).map((hit) => hit.id).sort();
    expect(exactIds).toEqual(["e1", "e2", "e3"]);
    const partialIds = answer.hits.slice(3).map((hit) => hit.id).sort();
    expect(partialIds).toEqual(["t1", "t2", "t3"]);
  });

  it("the exact hit marks the whole word in the excerpt", async () => {
    const answer = await search("Kampagnenkontrolle");
    for (const hit of answer.hits.slice(0, 3)) {
      expect(hit.snippet, hit.id).toContain("<mark>Kampagnenkontrolle</mark>");
    }
  });

  it("the partial hit marks the word part that matches it", async () => {
    // The excerpt used to show the start of the message without a mark: the
    // highlighting searched the whole compound as a string, but the hit came
    // about through one word part of the analyzer (K-055).
    const answer = await search("Kampagnenkontrolle");
    for (const hit of answer.hits.slice(3)) {
      expect(hit.snippet, hit.id).toContain("<mark>");
    }
    const byId = new Map(answer.hits.map((hit) => [hit.id, hit.snippet]));
    expect(byId.get("t1")).toContain("<mark>kontrolliere</mark>");
    expect(byId.get("t2")).toContain("<mark>Kampagne</mark>");
    expect(byId.get("t3")).toContain("<mark>Kontrollpflichten</mark>");
  });
});
