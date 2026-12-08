// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: the display names of the test system ('Testperson eingeschränkter Zugriff') are data of the seed.

/**
 * The room picker suggests direct rooms by the counterpart's name (release
 * 1.1.0, point 9).
 *
 * The picker reads `rocketchat_room`, and a direct room has no usable name
 * there. This test therefore runs against the real test system: the picker must
 * find the DM by either the username or the display name of the counterpart, and
 * the chip route (`ids=`) must name it — a selected chip shows the name, not the
 * room id.
 *
 * Without MongoDB or the manifest the test skips itself with a named reason.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MongoClient, type Db } from "mongodb";
import { afterAll, describe, expect, it } from "vitest";
import type { UserContext } from "../../src/auth/user.ts";
import { MongoSubscriptionSource } from "../../src/auth/user.ts";
import { MongoRoomSource } from "../../src/rooms/routes.ts";
import { REAL_NAMES_ALWAYS, USERNAMES_ONLY } from "../../src/users/names.ts";
import { mongoUrl } from "../support/integration.ts";

const database = process.env.MRS_MONGO_DB ?? "rocketchat_test";

interface Manifest {
  dmRoom: { _id: string; msgs: number };
  accessRoom: { _id: string; name: string };
}

function loadManifest(): Manifest | undefined {
  try {
    return JSON.parse(readFileSync(join(process.cwd(), ".yesmem", "tmp", "testsystem-manifest.json"), "utf8")) as Manifest;
  } catch {
    return undefined;
  }
}

const manifest = loadManifest();
const mongo = new MongoClient(mongoUrl);

let db: Db | undefined;
let ready = false;
try {
  await mongo.connect();
  db = mongo.db(database);
  await db.command({ ping: 1 });
  ready = manifest !== undefined;
} catch {
  ready = false;
}

afterAll(async () => {
  await mongo.close();
});

async function userIdOf(username: string): Promise<string | undefined> {
  const row = (await (db as Db)
    .collection("users")
    .findOne({ username }, { projection: { _id: 1 } })) as { _id?: unknown } | null;
  return typeof row?._id === "string" ? row._id : undefined;
}

/** The context of mrs-test-viel, built from the real subscriptions. */
async function contextFor(username: string): Promise<UserContext | undefined> {
  const userId = await userIdOf(username);
  if (userId === undefined) return undefined;
  const source = new MongoSubscriptionSource(db as Db);
  return {
    userId,
    username,
    roles: ["user"],
    allowedRoomIds: await source.roomsFor(userId),
    directRoomLabels: await source.directLabelsFor(userId),
  };
}

describe.skipIf(!ready)("the room picker and direct rooms", () => {
  it("finds the DM by the counterpart's username", async () => {
    const user = await contextFor("mrs-test-viel");
    expect(user).toBeDefined();
    const source = new MongoRoomSource(db as Db, { names: USERNAMES_ONLY });
    const rooms = await source.listFor(user as UserContext, "mrs-test-wenig", 10);
    const dm = rooms.find((room) => room.id === manifest?.dmRoom._id);
    expect(dm).toBeDefined();
    expect(dm?.type).toBe("d");
    expect(dm?.name).toBe("mrs-test-wenig");
    // The room document matches the input too (its name is the concatenation):
    // it must not stand next to the labelled row a second time.
    expect(rooms.filter((room) => room.id === manifest?.dmRoom._id)).toHaveLength(1);
  });

  it("shows the display name when UI_Use_Real_Name is on", async () => {
    const user = await contextFor("mrs-test-viel");
    const source = new MongoRoomSource(db as Db, { names: REAL_NAMES_ALWAYS });
    const rooms = await source.listFor(user as UserContext, "Testperson eingeschränkter", 10);
    const dm = rooms.find((room) => room.id === manifest?.dmRoom._id);
    expect(dm?.name).toBe("Testperson eingeschränkter Zugriff");
  });

  it("names the DM in the unfolded list too", async () => {
    const user = await contextFor("mrs-test-viel");
    const source = new MongoRoomSource(db as Db, { names: USERNAMES_ONLY });
    // The unfolded list keeps the room documents (and their order); the DM stands
    // there with the document's concatenated name unless it is labelled.
    const rooms = await source.listFor(user as UserContext, "", 2_000);
    const dm = rooms.find((room) => room.id === manifest?.dmRoom._id);
    expect(dm, "das Direktgespraech steht in der Liste").toBeDefined();
    expect(dm?.name).toBe("mrs-test-wenig");
  });

  it("does not offer the room under the concatenated document name", async () => {
    // The room document's name is "mrs-test-vielmrs-test-wenig"; for this person
    // the room is called "mrs-test-wenig". Typing their own name (which only
    // occurs in the concatenation) must not bring the room back under it.
    const user = await contextFor("mrs-test-viel");
    const source = new MongoRoomSource(db as Db, { names: USERNAMES_ONLY });
    const rooms = await source.listFor(user as UserContext, "mrs-test-vielmrs", 10);
    expect(rooms.some((room) => room.id === manifest?.dmRoom._id)).toBe(false);
  });

  it("keeps a chip row only for a room that still exists", async () => {
    const user = await contextFor("mrs-test-viel");
    const ghost = "mrs-room-without-document";
    const withGhost: UserContext = {
      ...(user as UserContext),
      allowedRoomIds: new Set([...(user as UserContext).allowedRoomIds, ghost]),
      directRoomLabels: new Map([...(user as UserContext).directRoomLabels ?? [], [ghost, { name: "sam" }]]),
    };
    const source = new MongoRoomSource(db as Db, { names: USERNAMES_ONLY });
    const rooms = await source.listByIds(withGhost, [ghost]);
    expect(rooms).toEqual([]);
  });

  it("does not offer a direct room the person is not part of", async () => {
    const user = await contextFor("mrs-admin");
    expect(user).toBeDefined();
    const withoutDm: UserContext = { ...(user as UserContext), allowedRoomIds: new Set([manifest?.accessRoom._id as string]) };
    const source = new MongoRoomSource(db as Db, { names: USERNAMES_ONLY });
    const rooms = await source.listFor(withoutDm, "mrs-test-wenig", 10);
    expect(rooms.some((room) => room.id === manifest?.dmRoom._id)).toBe(false);
  });

  it("names a selected chip through the ids route", async () => {
    const user = await contextFor("mrs-test-viel");
    const source = new MongoRoomSource(db as Db, { names: USERNAMES_ONLY });
    const rooms = await source.listByIds(user as UserContext, [manifest?.dmRoom._id as string]);
    expect(rooms).toEqual([{ id: manifest?.dmRoom._id, name: "mrs-test-wenig", key: "mrs-test-wenig", type: "d" }]);
  });

  it("keeps a channel's own room name in the ids route", async () => {
    const user = await contextFor("mrs-test-viel");
    const room = manifest?.accessRoom;
    const source = new MongoRoomSource(db as Db, { names: USERNAMES_ONLY });
    const rooms = await source.listByIds(user as UserContext, [(room as { _id: string })._id]);
    expect(rooms[0]?.name).not.toBe((room as { _id: string })._id);
  });
});
