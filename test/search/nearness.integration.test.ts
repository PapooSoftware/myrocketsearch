// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Ranking by nearness (K-051).
 *
 * The statement: same text in two rooms, one of them "near" (the person wrote
 * there within the last 90 days) — with the bonus the near room is in front,
 * with `nearnessWeight = 0` the old order holds. Plus the second half of the
 * same factor: own messages weigh a little less than the room but are likewise
 * in front.
 *
 * Its own index per run (pattern from `ranking.integration.test.ts`) so the
 * order is the same on every run. The bonus sits in the `function_score` and
 * not in the filter: the number of hits has to stay equal with and without the
 * factor.
 */

import { afterAll, describe, expect, it } from "vitest";
import type { UserContext } from "../../src/auth/user.ts";
import { createIndex, indexNameFor } from "../../src/index/mapping.ts";
import { performSearch, type SearchClient, type SearchResponse } from "../../src/search/query.ts";
import { dropIndices, openSearchClient, openSearchReady, uniqueName } from "../support/integration.ts";

const os = openSearchClient();
const ready = await openSearchReady(os);

const alias = uniqueName("rcsearch-it-nearness");
const created: string[] = [];
/** Created index; the search addresses it directly. */
let index = "";
/** Without a recency bonus: the ranking should come from text and nearness alone. */
const config = { pageSize: 25, recencyWeight: 0, recencyHalfLifeDays: 180, nearnessWeight: 0 };

const ROOM_NEAR = "room-near";
const ROOM_FAR = "room-far";
const ROOM_OWN = "room-own";
const ROOM_OTHER = "room-other";

const user: UserContext = {
  userId: "u1",
  username: "mira",
  roles: ["user"],
  allowedRoomIds: new Set([ROOM_NEAR, ROOM_FAR, ROOM_OWN, ROOM_OTHER]),
};

/** Two days old: safely inside the 90 days that count as "near". */
const TS = new Date(Date.now() - 2 * 86_400_000).toISOString();

function message(id: string, rid: string, text: string, uId: string, ts = TS) {
  return {
    id,
    rid,
    msg: text,
    ts,
    u_id: uId,
    u_username: uId === "u1" ? "mira" : "kai",
    u_name: uId === "u1" ? "Mira" : "Kai",
    room_name: rid,
    room_type: "c",
    has_file: false,
    is_thread_reply: false,
  };
}

/**
 * - `room-near` is near because Mira wrote there (n0).
 * - `room-far` is far: no message by Mira stands there.
 * - `room-own` is near because the own message sits in it (z9).
 * - `room-other` is near because Mira wrote there (o2).
 */
const docs = [
  message("n0", ROOM_NEAR, "Minutes from Monday", "u1"),
  message("a1", ROOM_FAR, "Invoice Invoice", "u2"),
  message("b9", ROOM_NEAR, "Invoice Invoice", "u2"),
  message("a9", ROOM_OTHER, "Contract Contract", "u2"),
  message("z9", ROOM_OWN, "Contract Contract", "u1"),
  message("o2", ROOM_OTHER, "Note from Tuesday", "u1"),
];

afterAll(async () => {
  if (ready) await dropIndices(os, created);
  await os.close();
});

async function prepare(): Promise<void> {
  if (index.length > 0) return;
  const name = indexNameFor(alias, 1);
  // Register before creation: if `createIndex` fails after the server-side
  // creation, `afterAll` still knows the name.
  created.push(name);
  await createIndex({ client: os, alias, version: 1, lang: "de" });
  index = name;
  await os.bulk({
    refresh: true,
    body: docs.flatMap((doc) => [{ index: { _index: index, _id: doc.id } }, doc]),
  });
}

async function search(q: string, nearnessWeight: number, sort?: "relevance" | "newest"): Promise<SearchResponse> {
  await prepare();
  return performSearch(
    { client: os as unknown as SearchClient, alias: index, config: { ...config, nearnessWeight } },
    { user, request: { q, sort: sort ?? "relevance", size: 25 } },
  );
}

describe.skipIf(!ready)("ranking by nearness (K-051)", () => {
  it("with the bonus the near room is in front", async () => {
    const answer = await search("Invoice", 0.1);
    expect(answer.hits.map((hit) => hit.id)).toEqual(["b9", "a1"]);
  });

  it("with nearnessWeight 0 the old order holds", async () => {
    // Without the bonus the tie on ts decides and then the id ascending.
    const answer = await search("Invoice", 0);
    expect(answer.hits.map((hit) => hit.id)).toEqual(["a1", "b9"]);
  });

  it("the bonus makes no hit disappear", async () => {
    const withBonus = await search("Invoice", 0.1);
    const withoutBonus = await search("Invoice", 0);
    expect(withBonus.total).toBe(withoutBonus.total);
    expect(withBonus.hits).toHaveLength(withoutBonus.hits.length);
  });

  it("the own message stands before the foreign one in the equally near room", async () => {
    // Both rooms are near; only the own contribution weighs in additionally.
    const answer = await search("Contract", 0.1);
    expect(answer.hits.map((hit) => hit.id)).toEqual(["z9", "a9"]);
  });

  it("without the bonus the old order decides for the own message again", async () => {
    const answer = await search("Contract", 0);
    expect(answer.hits.map((hit) => hit.id)).toEqual(["a9", "z9"]);
  });

  it("a pure filter search (without search text) keeps all hits with the bonus", async () => {
    // Without `must` the selection hangs on `minimum_should_match: 0` alone. If it
    // were 1, this request would deliver only hits from near rooms.
    await prepare();
    const run = (nearnessWeight: number) =>
      performSearch(
        { client: os as unknown as SearchClient, alias: index, config: { ...config, nearnessWeight } },
        { user, request: { sort: "relevance", size: 25 } },
      );
    const withoutBonus = await run(0);
    const withBonus = await run(0.1);
    expect(withoutBonus.total).toBe(docs.length);
    expect(withBonus.total).toBe(withoutBonus.total);
    expect(withBonus.hits).toHaveLength(withoutBonus.hits.length);
  });

  it("with the newest sort the order stays a promise", async () => {
    // Both hits carry the same ts; nearness must not interfere here.
    const answer = await search("Invoice", 0.1, "newest");
    expect(answer.hits.map((hit) => hit.id)).toEqual(["a1", "b9"]);
  });
});
