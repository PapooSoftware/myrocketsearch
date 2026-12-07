// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Room topic and description as their own rows (K-047), against a real
 * OpenSearch node.
 *
 * The test reproduces the card's case: the messages of a room do NOT carry the
 * searched term, only its topic. One room row and no message is expected —
 * without `global` the aggregation would see nothing because the hit set is empty.
 *
 * Its own index per run, its own ids; only the own index is cleaned up.
 */

import { afterAll, describe, expect, it } from "vitest";
import type { UserContext } from "../../src/auth/user.ts";
import { performSearch, type SearchClient } from "../../src/search/query.ts";
import { createTrackedIndex, dropIndices, openSearchClient, openSearchReady, uniqueName } from "../support/integration.ts";

const client = openSearchClient();
const ready = await openSearchReady(client);
const alias = uniqueName("rcsearch-it-roomtopic");
const created: string[] = [];
const config = { pageSize: 25, recencyWeight: 0, recencyHalfLifeDays: 180, defaultSort: "relevance" as const };

function user(rooms: string[]): UserContext {
  return { userId: "u-1", username: "mira", roles: ["user"], allowedRoomIds: new Set(rooms) };
}

interface Doc {
  id: string;
  rid: string;
  msg: string;
  ts: string;
  u_username: string;
  room_name: string;
  room_type: string;
  room_topic?: string;
  room_description?: string;
  has_file: boolean;
  is_thread_reply: boolean;
}

function doc(partial: Partial<Doc> & { id: string; msg: string; rid: string; room_name: string }): Doc {
  return {
    ts: "2026-11-01T10:00:00.000Z",
    u_username: "mira",
    room_type: "c",
    has_file: false,
    is_thread_reply: false,
    ...partial,
  };
}

const docs: Doc[] = [
  // The searched word stands ONLY in the topic; no message contains it.
  doc({
    id: "topic-1",
    rid: "room-topic",
    room_name: "accounting",
    room_topic: "Audit accounts",
    msg: "The receipt is in the folder",
  }),
  doc({ id: "topic-2", rid: "room-topic", room_name: "accounting", room_topic: "Audit accounts", msg: "Second message without the word" }),
  // Hit only in the description: has to stand behind the topic.
  doc({
    id: "description-1",
    rid: "room-description",
    room_name: "purchasing",
    room_description: "This is about audit and suppliers",
    msg: "Note on purchasing",
  }),
  // Room without clearance: the topic contains the word but may not appear.
  doc({
    id: "foreign-1",
    rid: "room-foreign",
    room_name: "secret",
    room_topic: "Audit confidential",
    msg: "Not visible",
  }),
  // Room with the excluded word in the topic: "without ads" may not show it.
  doc({
    id: "exclusion-1",
    rid: "room-ads",
    room_name: "ads",
    room_topic: "Audit ads",
    msg: "Circular",
  }),
  // Message hit so the list is not empty.
  doc({ id: "message-1", rid: "room-topic", room_name: "accounting", room_topic: "Audit accounts", msg: "The audit starts on Monday" }),
  // Room for the exclusion: the topic carries the word only as a word part.
  doc({ id: "cryo-1", rid: "room-cryo", room_name: "engineering", room_topic: "Cryostat cooling", msg: "Minutes of the engineering round" }),
  // Twelve rooms with the same topic, so the cap (five rows) becomes
  // distinguishable from the total (K-078).
  ...Array.from({ length: 12 }, (_unused, index) =>
    doc({
      id: `count-${index + 1}`,
      rid: `room-count-${index + 1}`,
      room_name: `warehouse-${index + 1}`,
      room_topic: `Stocktake hall ${index + 1}`,
      msg: `Note ${index + 1} on the hall`,
    }),
  ),
  // Exactly five rooms: here it stays at "5 rooms".
  ...Array.from({ length: 5 }, (_unused, index) =>
    doc({
      id: `five-${index + 1}`,
      rid: `room-five-${index + 1}`,
      room_name: `audit-${index + 1}`,
      room_topic: `Audit quarter ${index + 1}`,
      msg: `Memo ${index + 1}`,
    }),
  ),
  // One room in both fields, one only in the topic: the total counts it once.
  doc({ id: "double-1", rid: "room-double", room_name: "certificates", room_topic: "Certificate check", room_description: "Certificate and evidence", msg: "Folder" }),
  doc({ id: "double-2", rid: "room-topic-only", room_name: "evidence", room_topic: "Certificate collection", msg: "Folder" }),
];

const allCount = Array.from({ length: 12 }, (_unused, index) => `room-count-${index + 1}`);
const allFive = Array.from({ length: 5 }, (_unused, index) => `room-five-${index + 1}`);

async function prepare(): Promise<string> {
  const index = await createTrackedIndex(client, created, { alias, version: 1, lang: "de" });
  const body = docs.flatMap((entry) => [{ index: { _index: index, _id: entry.id } }, entry]);
  await client.bulk({ body });
  await client.indices.refresh({ index });
  return index;
}

const index = ready ? await prepare() : alias;

afterAll(async () => {
  if (!ready) return;
  await dropIndices(client, created);
  await client.close();
});

describe.skipIf(!ready)("room rows from topic and description (K-047)", () => {
  const searchClient = client as unknown as SearchClient;
  const deps = { client: searchClient, alias: index, config };

  it("a word that stands only in the topic shows the room and no message", async () => {
    // "accounts" stands in no message text.
    const response = await performSearch(deps, { user: user(["room-topic"]), request: { q: "accounts" } });
    expect(response.total).toBe(0);
    expect(response.hits).toEqual([]);
    expect(response.roomHits?.map((hit) => hit.rid)).toEqual(["room-topic"]);
    expect(response.roomHits?.[0]?.roomName).toBe("accounting");
    expect(response.roomHits?.[0]?.field).toBe("topic");
    expect(response.roomHits?.[0]?.snippet).toContain("<mark>accounts</mark>");
  });

  it("the hit in the topic shows one row PER ROOM, not per message", async () => {
    const response = await performSearch(deps, { user: user(["room-topic"]), request: { q: "audit" } });
    // One message contains the word, the room row still comes exactly once.
    expect(response.roomHits?.filter((hit) => hit.rid === "room-topic")).toHaveLength(1);
  });

  it("the topic stands before the description", async () => {
    const response = await performSearch(deps, {
      user: user(["room-topic", "room-description"]),
      request: { q: "audit" },
    });
    expect(response.roomHits?.map((hit) => [hit.rid, hit.field])).toEqual([
      ["room-topic", "topic"],
      ["room-description", "description"],
    ]);
  });

  it("the topic of a room without clearance does not appear", async () => {
    const response = await performSearch(deps, { user: user(["room-topic"]), request: { q: "confidential" } });
    expect(response.total).toBe(0);
    expect(response.roomHits).toBeUndefined();
  });

  it("an excluded word holds for the room row too", async () => {
    const response = await performSearch(deps, {
      user: user(["room-ads"]),
      request: { q: "audit -ads" },
    });
    expect(response.roomHits).toBeUndefined();
  });

  it("an exclusion takes a room row away by word start as well", async () => {
    // The topic carries "Cryostat", the search is for "cooling". Without the word
    // start in the exclusion the room would survive `-Cryo`.
    const whole = await performSearch(deps, { user: user(["room-cryo"]), request: { q: "cooling -Cryostat" } });
    expect(whole.roomHits).toBeUndefined();
    const partial = await performSearch(deps, { user: user(["room-cryo"]), request: { q: "cooling -Cryo" } });
    expect(partial.roomHits).toBeUndefined();
    const star = await performSearch(deps, { user: user(["room-cryo"]), request: { q: "cooling -Cryo*" } });
    expect(star.roomHits).toBeUndefined();
  });

  it("without the exclusion the room row stands for the same word", async () => {
    const response = await performSearch(deps, { user: user(["room-cryo"]), request: { q: "cooling" } });
    expect(response.roomHits?.map((hit) => hit.rid)).toEqual(["room-cryo"]);
  });

  it("a message filter takes the room row away as well (one rule for all filters)", async () => {
    // Deliberate decision: the room row means "a room has this topic inside the
    // filtered set". A date that excludes all messages therefore also lets the
    // room row disappear.
    const response = await performSearch(deps, {
      user: user(["room-topic"]),
      request: { q: "accounts", after: "2030-01-01" },
    });
    expect(response.roomHits).toBeUndefined();
  });

  it("a room row prevents the hint to drop a filter", async () => {
    // The person filter is a filter that the messages of this room fulfil — so
    // the room row stays while no message contains the word. Without the
    // suppression the answer would offer "without the filter there would be
    // hits", although a room stands right next to it.
    const response = await performSearch(deps, {
      user: user(["room-topic"]),
      request: { q: "accounts", authors: ["mira"] },
    });
    expect(response.total).toBe(0);
    expect(response.roomHits).toHaveLength(1);
    expect(response.relaxed).toBeUndefined();
    expect(response.relaxedOptions).toBeUndefined();
  });

  /* ------------------------------------------- Total number of rooms (K-078) */

  it("names the total number of matching rooms next to five rows", async () => {
    // Twelve rooms carry the word in the topic, the list shows five. Without the
    // total, "5 rooms" cannot be told apart from "5 or more".
    const response = await performSearch(deps, { user: user(allCount), request: { q: "Stocktake" } });
    expect(response.total, "no message contains the word").toBe(0);
    expect(response.roomHits).toHaveLength(5);
    expect(response.roomHitsTotal).toBe(12);
  });

  it("with exactly five rooms the total is the row count", async () => {
    const response = await performSearch(deps, { user: user(allFive), request: { q: "Audit" } });
    expect(response.roomHits).toHaveLength(5);
    expect(response.roomHitsTotal).toBe(5);
  });

  it("the total counts only rooms the person may read", async () => {
    // Two of the twelve rooms are cleared; the count branch carries the same
    // rights check as the rows (otherwise "5 of 12" would stand above a list
    // with two rows).
    const response = await performSearch(deps, {
      user: user([allCount[0] as string, allCount[1] as string]),
      request: { q: "Stocktake" },
    });
    expect(response.roomHits).toHaveLength(2);
    expect(response.roomHitsTotal).toBe(2);
  });

  it("a room with a hit in both fields counts once", async () => {
    // Topic AND description hit; the union of the two branches may not count it
    // twice (otherwise the number would claim 3 with two rows).
    const response = await performSearch(deps, {
      user: user(["room-double", "room-topic-only"]),
      request: { q: "Certificate" },
    });
    expect(response.roomHits?.map((hit) => hit.rid)).toEqual(["room-double", "room-topic-only"]);
    expect(response.roomHitsTotal).toBe(2);
  });
});
