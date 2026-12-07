// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Rewrites the test-system manifest from the EXISTING test database.
 *
 * The seed (scripts/seed-testsystem.ts) writes the manifest only as the last step
 * of a complete rebuild. If the file is missing — on a fresh checkout, after a
 * `git clean` or after an aborted run — a reset would be needed although the
 * database is complete. This command closes that gap: it only reads, changes
 * nothing and writes the file only.
 *
 *   node scripts/build-manifest.ts [--dry-run]
 *
 * Only `rocketchat_test` (MRS_MONGO_DB) is read, never the measurement database
 * from phase 0, never production. The selection of rooms and messages follows the
 * same logic as the seed and uses its pure functions (lib/testsystem/seed.ts), so
 * both paths produce the same manifest.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import bcrypt from "bcryptjs";
import { MongoClient } from "mongodb";
import type { Db, Document } from "mongodb";
import {
  accessRoom,
  assertTestDatabase,
  buildManifest,
  historyRoom,
  MANIFEST_VERSION,
  NO_ROOM_USERNAME,
  passwordDigest,
  remoteMongoHosts,
} from "../lib/testsystem/seed.ts";
import type { ManifestRoom, RoomLike } from "../lib/testsystem/seed.ts";

const FULL_USERNAME = "mrs-test-viel";
const LIMITED_USERNAME = "mrs-test-wenig";
const DM_ROOM_ID = "mrs-dm-1";
const OWN_ROOM_ID = "mrs-eigener-kanal";

interface StoredRoom {
  _id: string;
  name?: string;
  fname?: string;
  t?: string;
  ts?: Date;
}

interface StoredMessage {
  _id: string;
  rid?: string;
  ts?: Date;
  tmid?: string;
  t?: string;
  _hidden?: boolean;
}

/** Rooms the seed created synthetically — they do not count in the selection. */
function isSynthetic(roomId: string): boolean {
  return roomId.startsWith("mrs-");
}

async function countMessagesByRoom(db: Db): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  // EVERY message per room is counted — exactly like messageStats() in the seed,
  // which at first selection did not yet know which message would later be
  // indexable. A filter on `t`/`_hidden` would yield a different room selection
  // and with it a different manifest than the seed.
  const cursor = db
    .collection("rocketchat_message")
    .aggregate<{ _id: string; n: number }>([{ $group: { _id: "$rid", n: { $sum: 1 } } }]);
  for await (const row of cursor) if (typeof row._id === "string") counts.set(row._id, row.n);
  return counts;
}

async function newestMessage(
  db: Db,
  rid: string,
  options: { threadChild?: boolean } = {},
): Promise<StoredMessage | undefined> {
  const filter: Record<string, unknown> = { rid };
  filter.tmid = options.threadChild === true ? { $exists: true } : { $exists: false };
  const row = await db
    .collection<StoredMessage>("rocketchat_message")
    .findOne(filter, { sort: { ts: -1 } });
  return row ?? undefined;
}

function manifestRoom(room: StoredRoom, msgs: number, synthetic = false): ManifestRoom {
  const entry: ManifestRoom = { _id: room._id, name: room.name ?? room.fname ?? room._id, t: room.t ?? "c", msgs };
  if (synthetic) entry.synthetic = true;
  return entry;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes("--dry-run");
  const mongoUrl = process.env.MRS_MONGO_URL ?? "mongodb://127.0.0.1:27017/?directConnection=true";
  const dbName = assertTestDatabase(process.env.MRS_MONGO_DB ?? "rocketchat_test");
  const manifestPath = process.env.MRS_TESTSYSTEM_MANIFEST ?? ".yesmem/tmp/testsystem-manifest.json";
  const uiUrl = process.env.MRS_UI_URL ?? "http://localhost:3000";
  const testPassword = process.env.MRS_TEST_PASSWORD ?? "MRS-Testpasswort-2026!";
  const adminUsername = process.env.MRS_ADMIN_USERNAME ?? "mrs-admin";
  const adminPassword = process.env.MRS_ADMIN_PASSWORD ?? testPassword;

  const remote = remoteMongoHosts(mongoUrl);
  if (remote.length > 0) {
    throw new Error(`MRS_MONGO_URL points at "${remote.join(", ")}", not at the local machine.`);
  }

  const client = new MongoClient(mongoUrl);
  await client.connect();
  const db = client.db(dbName);

  try {
    await db.command({ ping: 1 });
    const counts = await countMessagesByRoom(db);

    // Only the rooms from the dump count in the selection; the seed's synthetic
    // rooms were not present at first selection either.
    const rooms = await db
      .collection<StoredRoom>("rocketchat_room")
      .find({}, { projection: { name: 1, fname: 1, t: 1, ts: 1 } })
      .toArray();
    const originalRooms = rooms.filter((room) => !isSynthetic(room._id));
    if (originalRooms.length === 0) {
      throw new Error(
        `${dbName}.rocketchat_room is empty — the test data is missing. Run "bash own/scripts/testsystem.sh up" first.`,
      );
    }

    const countFor = (rid: string): number => counts.get(rid) ?? 0;
    const restrictedRoom = accessRoom(originalRooms as RoomLike[], countFor);
    if (!restrictedRoom) throw new Error("The database contains no private room for the access-control test.");
    const limitedRoom = originalRooms
      .filter((room) => room.t === "p" && room._id !== restrictedRoom._id)
      .sort((a, b) => countFor(a._id) - countFor(b._id) || (a._id < b._id ? -1 : 1))[0];
    const history = historyRoom(originalRooms as RoomLike[], countFor);
    if (!history) throw new Error("The database contains no public channel for the history test.");

    const dmRoom = rooms.find((room) => room._id === DM_ROOM_ID);
    const ownRoom = rooms.find((room) => room._id === OWN_ROOM_ID);
    if (!dmRoom) throw new Error(`The synthetic room ${DM_ROOM_ID} is missing — the test data is incomplete.`);
    if (!ownRoom) throw new Error(`The synthetic room ${OWN_ROOM_ID} is missing — the test data is incomplete.`);

    // Messages for permalinks: the newest ordinary message per room; the thread
    // id comes from the newest reply in the history room.
    const accessMessage = await newestMessage(db, restrictedRoom._id);
    if (!accessMessage) throw new Error("There is no ordinary message in the access room.");
    const privateMessage = await newestMessage(db, limitedRoom?._id ?? restrictedRoom._id);
    if (!privateMessage) throw new Error("There is no ordinary message in the small private room.");
    const historyPlain = await newestMessage(db, history._id);
    if (!historyPlain) throw new Error("There is no ordinary message in the history room.");
    const threadChild = await newestMessage(db, history._id, { threadChild: true });
    if (!threadChild?.tmid) throw new Error("There is no thread reply in the history room.");

    const dmMessages = await db
      .collection<StoredMessage>("rocketchat_message")
      .find({ rid: DM_ROOM_ID }, { projection: { _id: 1, ts: 1 } })
      .sort({ ts: 1, _id: 1 })
      .toArray();
    const ownMessages = await db
      .collection<StoredMessage>("rocketchat_message")
      .find({ rid: OWN_ROOM_ID }, { projection: { _id: 1, ts: 1 } })
      .sort({ ts: -1, _id: -1 })
      .limit(1)
      .toArray();
    if (dmMessages.length === 0) throw new Error(`The room ${DM_ROOM_ID} has no messages.`);
    if (ownMessages.length === 0) throw new Error(`The room ${OWN_ROOM_ID} has no messages.`);

    const [roomCount, subscriptionCount, messageCount] = await Promise.all([
      db.collection("rocketchat_room").countDocuments({}),
      db.collection("rocketchat_subscription").countDocuments({}),
      db.collection("rocketchat_message").countDocuments({}),
    ]);
    // K-069: The account without a room belongs in the manifest only if it is in
    // the database AND its password matches the configured test password —
    // otherwise the manifest would name a password the login fails with, and the
    // inventory test would skip itself silently. A run without the account stays
    // valid, and the test then skips itself by name.
    const noRoomRow = await db.collection("users").findOne(
      { username: NO_ROOM_USERNAME },
      { projection: { username: 1, "services.password.bcrypt": 1 } },
    );
    const noRoomHash = (noRoomRow as { services?: { password?: { bcrypt?: string } } } | null)?.services?.password
      ?.bcrypt;
    const noRoomFits =
      typeof noRoomHash === "string" && bcrypt.compareSync(passwordDigest(testPassword), noRoomHash);
    if (noRoomRow !== null && !noRoomFits) {
      console.warn(
        `WARNING: ${NO_ROOM_USERNAME} is in the database, but its hash does not match MRS_TEST_PASSWORD — ` +
          "the entry stays out of the manifest (the inventory test then skips itself).",
      );
    }

    const manifest = buildManifest({
      generatedAt: new Date(),
      uiUrl,
      accounts: {
        admin: { username: adminUsername, password: adminPassword },
        full: { username: FULL_USERNAME, password: testPassword },
        limited: { username: LIMITED_USERNAME, password: testPassword },
        ...(noRoomFits ? { ohneRaum: { username: NO_ROOM_USERNAME, password: testPassword } } : {}),
      },
      counts: { rooms: roomCount, subscriptions: subscriptionCount, messages: messageCount },
      accessRoom: manifestRoom(restrictedRoom as StoredRoom, countFor(restrictedRoom._id)),
      historyRoom: manifestRoom(history as StoredRoom, countFor(history._id)),
      limitedRoom: limitedRoom ? manifestRoom(limitedRoom, countFor(limitedRoom._id)) : { _id: "", name: "", t: "", msgs: 0 },
      dmRoom: manifestRoom(dmRoom, dmMessages.length, true),
      ownRoom: manifestRoom(ownRoom, (counts.get(OWN_ROOM_ID) ?? 0), true),
      dmMessageIds: dmMessages.map((message) => message._id),
      ownMessageId: ownMessages[0]?._id ?? "",
      historyMessageId: historyPlain._id,
      accessMessageId: accessMessage._id,
      privateMessageId: privateMessage._id,
      threadMessageId: threadChild.tmid,
    });

    if (manifest.version !== MANIFEST_VERSION) throw new Error("Manifest contract version differs.");

    if (dryRun) {
      // Only the counts, no room names: the output is captured
      // (PROJECT_RULES 1002).
      console.log(
        `Dry run: ${manifest.counts.rooms} rooms, ${manifest.counts.subscriptions} subscriptions, ` +
          `${manifest.counts.messages} messages; history ${manifest.historyRoom.msgs}, ` +
          `access ${manifest.accessRoom.msgs}, restricted ${manifest.limitedRoom.msgs}.`,
      );
      return;
    }

    await mkdir(dirname(manifestPath), { recursive: true });
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    console.log(`Manifest: ${manifestPath}`);
    console.log(
      `Rooms: history ${manifest.historyRoom.msgs} messages, access ${manifest.accessRoom.msgs} messages, ` +
        `restricted room ${manifest.limitedRoom.msgs} messages.`,
    );
  } finally {
    await client.close();
  }
}

await main();
