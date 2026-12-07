// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Block list against a real index and a real MongoDB (K-016 L7).
 *
 * Its own index and its own database per run, synthetic messages. The whole
 * chain is checked: hits, facets, suggestions and context. Without the block
 * list the blocked person reappears — that is the counter-test.
 */

import { MongoClient } from "mongodb";
import { afterAll, describe, expect, it } from "vitest";
import type { UserContext } from "../../src/auth/user.ts";
import { createMongoMessageSource, getContext } from "../../src/search/context.ts";
import { performSearch, type SearchClient } from "../../src/search/query.ts";
import { suggestTerms } from "../../src/search/suggest.ts";
import {
  createTrackedIndex,
  dropIndices,
  mongoReady,
  mongoUrl,
  openSearchClient,
  openSearchReady,
  uniqueDatabase,
  uniqueName,
  type RawRow,
} from "../support/integration.ts";

const os = openSearchClient();
const mongo = new MongoClient(mongoUrl);
const osReady = await openSearchReady(os);
const mongoIsReady = await mongoReady(mongo);
const ready = osReady && mongoIsReady;

const alias = uniqueName("rcsearch-it-block");
const database = uniqueDatabase();
const created: string[] = [];
/** Created index; the search addresses it directly (the alias only appears on the switch). */
let index = "";
const config = { pageSize: 25, recencyWeight: 0, recencyHalfLifeDays: 180 };

afterAll(async () => {
  if (ready) {
    await dropIndices(os, created);
    await mongo.db(database).dropDatabase();
  }
  await os.close();
  await mongo.close();
});

function user(blocked: string[]): UserContext {
  return {
    userId: "A",
    username: "anna",
    roles: ["user"],
    allowedRoomIds: new Set(["room-a"]),
    ...(blocked.length > 0 ? { blockedUserIds: new Set(blocked) } : {}),
  };
}

/** Three messages from three people in the same room. */
const docs = [
  { id: "m1", rid: "room-a", msg: "The invoice is open", ts: "2026-01-01T10:00:00.000Z", u_id: "A", u_username: "anna", u_name: "Anna", room_name: "alpha", room_type: "c", has_file: false, is_thread_reply: false },
  { id: "m2", rid: "room-a", msg: "The invoice is paid", ts: "2026-01-02T10:00:00.000Z", u_id: "B", u_username: "bert", u_name: "Bert", room_name: "alpha", room_type: "c", has_file: false, is_thread_reply: false },
  { id: "m3", rid: "room-a", msg: "The invoice follows", ts: "2026-01-03T10:00:00.000Z", u_id: "C", u_username: "carla", u_name: "Carla", room_name: "alpha", room_type: "c", has_file: false, is_thread_reply: false },
];

async function prepare(): Promise<void> {
  if (index.length > 0) return;
  index = await createTrackedIndex(os, created, { alias, version: 1, lang: "de" });
  await os.bulk({
    refresh: true,
    body: docs.flatMap((doc) => [{ index: { _index: index, _id: doc.id } }, doc]),
  });
}

describe.skipIf(!ready)("block list in search, facets, suggestions and context", () => {
  it("hits do not contain the blocked person, and neither does the facet", async () => {
    await prepare();
    const response = await performSearch(
      { client: os as unknown as SearchClient, alias: index, config },
      { user: user(["B"]), request: { q: "invoice" } },
    );
    expect(response.hits.map((hit) => hit.id).sort()).toEqual(["m1", "m3"]);
    expect(response.total).toBe(2);
    expect(response.facets.authors.map((facet) => facet.key).sort()).toEqual(["anna", "carla"]);
  });

  it("without the block list the blocked person is in again", async () => {
    await prepare();
    const response = await performSearch(
      { client: os as unknown as SearchClient, alias: index, config },
      { user: user([]), request: { q: "invoice" } },
    );
    expect(response.hits.map((hit) => hit.id).sort()).toEqual(["m1", "m2", "m3"]);
    expect(response.total).toBe(3);
  });

  it("suggestions do not count the blocked person", async () => {
    await prepare();
    const response = await suggestTerms(
      { client: os as unknown as SearchClient, alias: index },
      { user: user(["B"]), request: { q: "invoi", limit: 5 } },
    );
    // "invoice" appears twice (m1, m3), not three times.
    const invoice = response.terms.find((term) => term.word === "invoice");
    expect(invoice?.total).toBe(2);
  });

  it("the block list holds with typo tolerance too (K-046)", async () => {
    // The fuzziness sits in the text part; the exclusion sits in the filters.
    // The case secures the separation: a fuzzy term may not bring the blocked
    // person back.
    await prepare();
    const response = await performSearch(
      {
        client: os as unknown as SearchClient,
        alias: index,
        config: { ...config, typoTolerance: "AUTO" },
      },
      { user: user(["B"]), request: { q: "invoicce" } },
    );
    expect(response.hits.map((hit) => hit.id).sort()).toEqual(["m1", "m3"]);
    expect(response.hits.some((hit) => hit.author.username === "bert")).toBe(false);
    expect(response.facets.authors.map((facet) => facet.key).sort()).toEqual(["anna", "carla"]);
  });

  it("context of a message skips messages of the blocked person", async () => {
    await prepare();
    await mongo.db(database).dropDatabase();
    const collection = mongo.db(database).collection<RawRow>("rocketchat_message");
    await collection.insertMany([
      { _id: "k1", rid: "room-a", msg: "earlier", ts: new Date("2026-02-01T10:00:00.000Z"), u: { _id: "A", username: "anna" }, file: { name: "manual.pdf" } },
      { _id: "k2", rid: "room-a", msg: "blocked", ts: new Date("2026-02-01T10:00:01.000Z"), u: { _id: "B", username: "bert" } },
      { _id: "k3", rid: "room-a", msg: "middle", ts: new Date("2026-02-01T10:00:02.000Z"), u: { _id: "A", username: "anna" } },
      { _id: "k4", rid: "room-a", msg: "later", ts: new Date("2026-02-01T10:00:03.000Z"), u: { _id: "C", username: "carla" }, attachments: [{ title: "Photo" }, { name: "picture.png" }] },
    ]);
    const source = createMongoMessageSource(mongo.db(database));

    const blocked = await getContext(source, { user: user(["B"]), messageId: "k3", before: 3, after: 3 });
    expect(blocked.before.map((message) => message.id)).toEqual(["k1"]);
    expect(blocked.after.map((message) => message.id)).toEqual(["k4"]);
    // Attachment and name come from the same query as the text: the projection
    // has to carry the fields file and attachments.
    expect(blocked.before[0]?.hasFile).toBe(true);
    expect(blocked.before[0]?.attachmentNames).toBe("manual.pdf");
    expect(blocked.after[0]?.hasFile).toBe(true);
    expect(blocked.after[0]?.attachmentNames).toBe("Photo picture.png");
    expect(blocked.message.hasFile).toBe(false);

    const unblocked = await getContext(source, { user: user([]), messageId: "k3", before: 3, after: 3 });
    expect(unblocked.before.map((message) => message.id)).toEqual(["k1", "k2"]);

    // A message of the blocked person cannot be fetched by its id.
    await expect(getContext(source, { user: user(["B"]), messageId: "k2", before: 1, after: 1 })).rejects.toThrow(
      /not found/i,
    );
  });
});
