// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Permission boundary of the room source against a real MongoDB node.
 *
 * `listByIds` is the only place that fends off a foreign id from the address —
 * the chip in the filter sends it unchecked. The router test uses a stand-in;
 * here the real query runs.
 *
 * Hermetic: own database per run, invented rooms, the database is dropped again
 * at the end. The Rocket.Chat database is not touched.
 */

import { MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ROOM_COLLECTION, type UserContext } from "../../src/auth/user.ts";
import { MongoRoomSource } from "../../src/rooms/routes.ts";
import { mongoUrl, uniqueName } from "../support/integration.ts";

const database = uniqueName("mrs-it-rooms");
let client: MongoClient | undefined;
let ready = false;
try {
  client = new MongoClient(mongoUrl);
  await client.connect();
  await client.db(database).command({ ping: 1 });
  ready = true;
} catch (error) {
  console.warn(`SKIP: MongoDB at ${mongoUrl} not reachable (${String(error)}).`);
}

function user(rooms: string[]): UserContext {
  return { userId: "u-1", username: "mira", roles: ["user"], allowedRoomIds: new Set(rooms) };
}

type RoomRow = { _id: string; name?: string; fname?: string; t?: string };

describe.skipIf(!ready)("MongoRoomSource — permission boundary (K-002)", async () => {
  beforeAll(async () => {
    if (!client) return;
    await client
      .db(database)
      .collection<RoomRow>(ROOM_COLLECTION)
      .insertMany([
        { _id: "r-own", name: "own-room", t: "c" },
        { _id: "r-display", fname: "Display name", name: "technical-name", t: "p" },
        { _id: "r-foreign", name: "foreign-room", t: "c" },
        // K-045: the exactly typed room sits alphabetically behind a partial
        // hit — exactly the failure mechanism from #42861.
        { _id: "r-exact", name: "meeting", t: "c" },
        { _id: "r-earlier", name: "a-meeting", t: "c" },
        { _id: "r-archive", name: "meeting-archive", t: "c" },
        // Two exact hits (one via fname) and three prefix hits: the stages
        // overlap, and without exclusion duplicates consume the places and the
        // list stays too short.
        { _id: "r-exact2", name: "zzz-display", fname: "meeting", t: "p" },
        { _id: "r-prefix-a", name: "meeting-archive-a", t: "c" },
        { _id: "r-prefix-b", name: "meeting-archive-b", t: "c" },
        { _id: "r-prefix-c", name: "meeting-archive-c", t: "c" },
        // More partial hits than places: the exact room must not drop out
        // (#42861). All of them stand alphabetically before "meeting".
        ...Array.from({ length: 55 }, (_unused, index) => ({
          _id: `r-part-${String(index).padStart(2, "0")}`,
          name: `a-meeting-note-${String(index).padStart(2, "0")}`,
          t: "c",
        })),
      ]);
  });

  afterAll(async () => {
    if (!client) return;
    await client.db(database).dropDatabase();
    await client.close();
  });

  it("returns only rooms the person is a member of", async () => {
    const source = new MongoRoomSource(client!.db(database));
    const rooms = await source.listByIds(user(["r-own", "r-display"]), ["r-own", "r-foreign"]);
    expect(rooms).toEqual([{ id: "r-own", name: "own-room", key: "own-room", type: "c" }]);
  });

  it("a foreign id returns nothing — no oracle over foreign rooms", async () => {
    const source = new MongoRoomSource(client!.db(database));
    expect(await source.listByIds(user(["r-own"]), ["r-foreign"])).toEqual([]);
    expect(await source.listByIds(user(["r-own"]), ["r-does-not-exist"])).toEqual([]);
  });

  it("prefers the display name over the technical name", async () => {
    const source = new MongoRoomSource(client!.db(database));
    const rooms = await source.listByIds(user(["r-display"]), ["r-display"]);
    expect(rooms).toEqual([{ id: "r-display", name: "Display name", key: "technical-name", type: "p" }]);
  });

  it("duplicate ids yield one entry", async () => {
    const source = new MongoRoomSource(client!.db(database));
    const rooms = await source.listByIds(user(["r-own"]), ["r-own", "r-own"]);
    expect(rooms).toEqual([{ id: "r-own", name: "own-room", key: "own-room", type: "c" }]);
  });

  it("without membership the source answers empty", async () => {
    const source = new MongoRoomSource(client!.db(database));
    expect(await source.listByIds(user([]), ["r-own"])).toEqual([]);
  });

  it("also searches in the display name (K-045)", async () => {
    const source = new MongoRoomSource(client!.db(database));
    const rooms = await source.listFor(user(["r-display"]), "display", 50);
    expect(rooms).toEqual([{ id: "r-display", name: "Display name", key: "technical-name", type: "p" }]);
  });

  it("puts the exactly typed room before alphabetically earlier partial hits (K-045)", async () => {
    const source = new MongoRoomSource(client!.db(database));
    const rooms = await source.listFor(user(["r-exact", "r-earlier", "r-archive"]), "meeting", 50);
    // r-earlier ("a-meeting") stands alphabetically first but is only a partial
    // hit; r-archive begins with the input and therefore counts more.
    expect(rooms.map((room) => room.id)).toEqual(["r-exact", "r-archive", "r-earlier"]);
  });

  it("keeps the permission boundary also on the text search (K-045)", async () => {
    const source = new MongoRoomSource(client!.db(database));
    const rooms = await source.listFor(user(["r-exact"]), "meeting", 50);
    expect(rooms.map((room) => room.id)).toEqual(["r-exact"]);
  });

  it("keeps the exact hit when there are more partial hits than places (K-045)", async () => {
    // The actual failure mechanism from #42861: the limit must not cut
    // alphabetically, otherwise the exactly typed room is missing.
    const source = new MongoRoomSource(client!.db(database));
    const ids = ["r-exact", ...Array.from({ length: 55 }, (_unused, index) => `r-part-${String(index).padStart(2, "0")}`)];
    const rooms = await source.listFor(user(ids), "meeting", 5);
    expect(rooms).toHaveLength(5);
    expect(rooms[0]).toEqual({ id: "r-exact", name: "meeting", key: "meeting", type: "c" });
  });

  it("skips the first page of the alphabetical list with offset (K-065)", async () => {
    // Technical names: a-meeting, meeting, meeting-archive. The page is the
    // same order as the whole list, only shifted.
    const source = new MongoRoomSource(client!.db(database));
    const ids = ["r-earlier", "r-archive", "r-exact"];
    expect((await source.listFor(user(ids), "", 2)).map((room) => room.id)).toEqual(["r-earlier", "r-exact"]);
    expect((await source.listFor(user(ids), "", 2, 2)).map((room) => room.id)).toEqual(["r-archive"]);
  });

  it("fills the places even when the stages overlap (K-045)", async () => {
    // exact is always also start and substring: without excluding the ids
    // already read, duplicates count against the limit and the list stays
    // shorter than the places.
    const source = new MongoRoomSource(client!.db(database));
    const ids = ["r-exact", "r-exact2", "r-prefix-a", "r-prefix-b", "r-prefix-c"];
    const rooms = await source.listFor(user(ids), "meeting", 5);
    expect(rooms.map((room) => room.id)).toEqual(["r-exact", "r-exact2", "r-prefix-a", "r-prefix-b", "r-prefix-c"]);
  });
});
