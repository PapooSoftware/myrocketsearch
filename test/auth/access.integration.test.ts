// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Access control against the real local environment (acceptance criteria 2 and 3).
 *
 * What is checked is the real index (alias `rcsearch-messages`), the real test
 * accounts and their real memberships. The service runs on its own port, not on
 * 3000 — Rocket.Chat and the search API are two things.
 *
 * What is written goes exclusively into the test database and exclusively what
 * this run creates itself: an additional membership with the prefix
 * `mrs-it-`, which disappears again in the `afterAll`. Without manifest, Rocket.Chat
 * or MongoDB the test skips itself with a named reason.
 */

import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MongoClient, type Db } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuthService, MongoSubscriptionSource } from "../../src/auth/user.ts";
import { loadSettings } from "../../src/config/settings.ts";
import { MemoryStore } from "../../src/config/store.ts";
import { assertTestDatabase, buildDirectRoom } from "../../lib/testsystem/seed.ts";
import { createMongoMessageSource } from "../../src/search/context.ts";
import type { SearchClient } from "../../src/search/query.ts";
import { buildServer } from "../../src/server.ts";
import { mongoUrl, openSearchClient, openSearchReady, uniqueName } from "../support/integration.ts";
import { acquireTestLock } from "../support/lock.ts";

const rcUrl = process.env.MRS_UI_URL ?? "http://127.0.0.1:3000";
const database = assertTestDatabase(process.env.MRS_MONGO_DB ?? "rocketchat_test");
const password = process.env.MRS_TEST_PASSWORD ?? "MRS-Testpasswort-2026!";
const CACHE_SECONDS = 2;
/**
 * Everything this file writes carries the id of this run (K-079): two runs
 * against the same test database — concurrently, or one from an aborted run —
 * may neither hand out the same id nor delete each other's rows. Before, they
 * were named the same in every run.
 */
const RUN_ID = uniqueName("mrs-it");
const SUBSCRIPTION_PREFIX = `${RUN_ID}-sub-`;
const MESSAGE_PREFIX = `${RUN_ID}-msg-`;
/** K-069: ids of the system room this run creates for the admin area. */
const SYSTEM_ROOM_PREFIX = `${RUN_ID}-dm`;
/** Leftovers are only cleared after this time; a running run is younger. */
const STALE_ARTIFACT_MS = 10 * 60 * 1_000;

interface ManifestRoom {
  _id: string;
  name: string;
  t: string;
  msgs: number;
}

interface Manifest {
  version: number;
  accessRoom: ManifestRoom;
  dmRoom: ManifestRoom;
  ownRoom: ManifestRoom;
  limitedRoom: ManifestRoom;
  accessMessageId: string;
  ownMessageId: string;
  threadMessageId: string;
  /** K-069: missing in manifests from runs before the own account without a room. */
  accounts?: {
    admin?: { username: string };
    ohneRaum?: { username: string; password: string };
  };
}

function loadManifest(): Manifest | undefined {
  try {
    return JSON.parse(readFileSync(join(process.cwd(), ".yesmem", "tmp", "testsystem-manifest.json"), "utf8")) as Manifest;
  } catch {
    return undefined;
  }
}

async function login(username: string, secret: string = password): Promise<{ userId: string; token: string } | undefined> {
  try {
    const response = await fetch(`${rcUrl}/api/v1/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ user: username, password: secret }),
    });
    const body = (await response.json()) as { status?: string; data?: { userId?: string; authToken?: string } };
    if (body.status !== "success" || !body.data?.userId || !body.data.authToken) return undefined;
    return { userId: body.data.userId, token: body.data.authToken };
  } catch {
    return undefined;
  }
}

const manifest = loadManifest();
const openSearch = openSearchClient();
const openSearchOk = await openSearchReady(openSearch);
const mongo = new MongoClient(mongoUrl);

let db: Db | undefined;
let mongoOk = false;
try {
  await mongo.connect();
  db = mongo.db(database);
  await db.command({ ping: 1 });
  mongoOk = true;
} catch {
  mongoOk = false;
}

const noRoomAccount = manifest?.accounts?.ohneRaum;
const tokens = mongoOk && manifest ? {
  full: await login("mrs-test-viel"),
  limited: await login("mrs-test-wenig"),
  admin: await login("mrs-admin"),
  // K-069: own account without any membership. The admin area is not a usable
  // probe — the instance creates system rooms for it on its own (update notice
  // from rocket.cat, incident 04.12.2026 00:54). The sign-in uses the password from
  // the manifest: when MRS_TEST_PASSWORD differs from the creating run, the
  // password of the account belongs in the manifest, not the one of the environment.
  ohneRaum: noRoomAccount === undefined ? undefined : await login(noRoomAccount.username, noRoomAccount.password),
} : { full: undefined, limited: undefined, admin: undefined, ohneRaum: undefined };

const ready = openSearchOk && mongoOk && manifest !== undefined &&
  tokens.full !== undefined && tokens.limited !== undefined && tokens.admin !== undefined;

const noRoomReady = ready && tokens.ohneRaum !== undefined;

// The bot exists in every Rocket.Chat; when it is missing, the incident cannot be
// reproduced and the test skips itself with a name.
const rocketCat = (mongoOk && db !== undefined
  ? await db
      .collection("users")
      .findOne({ username: "rocket.cat" }, { projection: { _id: 1, username: 1, name: 1 } })
  : null) as unknown as { _id: string; username: string; name?: string } | null;
const systemRoomReady = noRoomReady && rocketCat !== null;

if (!ready) {
  console.warn(
    "SKIP: access control test needs OpenSearch, MongoDB, Rocket.Chat and the manifest " +
      "(.yesmem/tmp/testsystem-manifest.json); at least one is missing.",
  );
} else if (noRoomAccount === undefined) {
  console.warn(
    "SKIP: K-069 check needs the test user without a room; the manifest does not name accounts.ohneRaum " +
      "(own/scripts/add-test-user.ts creates it and extends the manifest).",
  );
} else if (tokens.ohneRaum === undefined) {
  // The manifest names the account, the sign-in fails: the account is missing in
  // the database or its hash does not match the password in the manifest. The two
  // cases need different handling, which is why they stand apart here.
  console.warn(
    `SKIP: sign-in as ${noRoomAccount.username} failed — the account is missing in ${database} or its ` +
      "password differs (own/scripts/add-test-user.ts names both cases).",
  );
} else if (!systemRoomReady) {
  console.warn("SKIP: K-069 incident check needs the account rocket.cat in the test database.");
}

let baseUrl = "";
let app: Awaited<ReturnType<typeof buildServer>> | undefined;
/** Lock over the whole file (K-079); without it two runs reach into each other. */
let lockRelease: (() => Promise<void>) | undefined;

interface SystemRoom {
  roomId: string;
  subscriptionIds: string[];
  messageIds: string[];
}

/** What this run creates; the afterAll removes it by exact id. */
let systemRoom: SystemRoom | undefined;

/**
 * Creates a DM room for the admin area with rocket.cat — the shape the
 * Rocket.Chat update notice produced on 04.12.2026 00:54 (K-069). Without this
 * reproduction the incident would only be claimed.
 *
 * The ids are in `systemRoom` BEFORE the first insert: if an insert aborts, the
 * afterAll still finds what of it lies in the database.
 */
async function createSystemRoomForAdmin(
  target: Db,
  admin: { userId: string },
  adminUsername: string,
  bot: { _id: string; username: string; name?: string },
): Promise<void> {
  const roomId = uniqueName(SYSTEM_ROOM_PREFIX);
  const set = buildDirectRoom({
    _id: roomId,
    // `name` is unique in rocketchat_room. Without its own name all runs would
    // carry "mrs-adminrocket.cat", and a second run — concurrent or from an
    // aborted, not yet cleared one — would fail in beforeAll with a duplicate
    // key and take all tests of the file down with it (K-079).
    name: roomId,
    participants: [
      { _id: admin.userId, username: adminUsername, name: "Test administration" },
      { _id: bot._id, username: bot.username, name: bot.name ?? bot.username },
    ],
    texts: ["*Update your Rocket.Chat* New version available"],
    now: new Date(),
  });
  systemRoom = {
    roomId: set.room._id,
    subscriptionIds: set.subscriptions.map((subscription) => subscription._id),
    messageIds: set.messages.map((message) => message._id),
  };
  await target.collection("rocketchat_room").insertOne(set.room as never);
  await target.collection("rocketchat_subscription").insertMany(set.subscriptions as never);
  await target.collection("rocketchat_message").insertMany(set.messages as never);
}

beforeAll(async () => {
  if (!ready || db === undefined) return;
  // One run per database: the tests here read and write state that is visible to
  // the other run too (a membership that only stands for the duration of one test
  // would change its room list). The waiting ones accept a longer run; 4× this
  // file fits into the hook limit.
  lockRelease = await acquireTestLock(join(tmpdir(), "myrocketsearch-test-db.lock"), { timeoutMs: 25_000 });
  const settings = loadSettings(
    {
      RCSEARCH_MONGO_URL: mongoUrl,
      RCSEARCH_MONGO_DB: database,
      RCSEARCH_RC_INTERNAL_URL: rcUrl,
      RCSEARCH_AUTH_CACHE_SECONDS: String(CACHE_SECONDS),
      RCSEARCH_INDEX_ALIAS: "rcsearch-messages",
    },
    new MemoryStore(),
  );
  const auth = new AuthService({
    rcApiUrl: settings.rocketchat.url,
    subscriptions: new MongoSubscriptionSource(db, { includePublicRooms: false }),
    cacheSeconds: settings.auth.cacheSeconds,
  });
  app = buildServer({
    settings,
    probes: { openSearch: async () => true, mongo: async () => true },
    api: {
      auth,
      search: openSearch as unknown as SearchClient,
      messages: createMongoMessageSource(db),
    },
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  if (address === null || typeof address === "string") throw new Error("The test server has no port.");
  baseUrl = `http://127.0.0.1:${address.port}`;

  // K-069: the incident applies to the WHOLE file, not only to the check that
  // describes it — before, the system room was only created in the second test, and
  // the other admin tests never ran in the incident state. It does not depend on
  // the account without a room: the reproduction only needs the admin area and the bot.
  if (ready && rocketCat !== null) {
    await createSystemRoomForAdmin(
      db,
      tokens.admin as { userId: string },
      manifest?.accounts?.admin?.username ?? "mrs-admin",
      rocketCat,
    );
  }
});

afterAll(async () => {
  // Only what this run created is cleared.
  if (db !== undefined) {
    await db.collection("rocketchat_subscription").deleteMany({ _id: { $regex: `^${SUBSCRIPTION_PREFIX}` } } as never);
    await db.collection("rocketchat_message").deleteMany({ _id: { $regex: `^${MESSAGE_PREFIX}` } } as never);
    // K-069: the reproduced system room — by exact id, so that no foreign room
    // (such as a real update notice) disappears with it.
    if (systemRoom !== undefined) {
      await db.collection("rocketchat_room").deleteMany({ _id: { $in: [systemRoom.roomId] } } as never);
      await db.collection("rocketchat_subscription").deleteMany({ _id: { $in: systemRoom.subscriptionIds } } as never);
      await db.collection("rocketchat_message").deleteMany({ _id: { $in: systemRoom.messageIds } } as never);
    }
    // An aborted run (Ctrl-C, timeout) does not reach the afterAll; its rows carry
    // the id of another run. That is why the shared prefix is cleared too — but
    // only what is clearly older than this run: a second, concurrently running run
    // must not have its rows pulled from under its feet (K-079).
    const staleBefore = new Date(Date.now() - STALE_ARTIFACT_MS);
    const leftover = await db
      .collection("rocketchat_room")
      .find({ _id: { $regex: "^mrs-it-.*-dm-" }, ts: { $lt: staleBefore } } as never)
      .project({ _id: 1 })
      .toArray();
    for (const room of leftover as unknown as Array<{ _id: string }>) {
      await db.collection("rocketchat_room").deleteMany({ _id: room._id } as never);
      await db.collection("rocketchat_subscription").deleteMany({ rid: room._id } as never);
      await db.collection("rocketchat_message").deleteMany({ rid: room._id } as never);
    }
    // A leftover membership from the revocation section blocks the next run
    // ((rid, u._id) is unique). Subscriptions carry their creation time in `ts`, so
    // the age is reliable here. Messages are deliberately NOT found via their `ts`:
    // the messages of the "deleted copy" case deliberately carry an old ts and
    // belong to a running run.
    await db
      .collection("rocketchat_subscription")
      .deleteMany({ _id: { $regex: "^mrs-it-.*-sub-" }, ts: { $lt: staleBefore } } as never);
  }
  if (app !== undefined) await app.close();
  await mongo.close();
  await openSearch.close();
  // Last: only when nothing is being cleared any more may the next run come in.
  await lockRelease?.();
});

interface SearchAnswer {
  total: number;
  hits: Array<{ id: string; rid: string }>;
  facets: { rooms: Array<{ key: string; count: number }> };
}

async function search(who: { userId: string; token: string }, parameters: Record<string, string>): Promise<SearchAnswer> {
  // Since 2.0.0 the filters travel in a POST body (no search term in an address).
  const response = await fetch(`${baseUrl}/rc-search/api/search`, {
    method: "POST",
    body: JSON.stringify(parameters),
    headers: { "content-type": "application/json", "X-User-Id": who.userId, "X-Auth-Token": who.token },
  });
  expect(response.status).toBe(200);
  return (await response.json()) as SearchAnswer;
}

async function waitForCacheExpiry(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, CACHE_SECONDS * 1_000 + 300));
}

describe.skipIf(!ready)("Access control against real accounts and the real index", () => {
  it("the limited person gets no hits from the access room", async () => {
    const answer = await search(tokens.limited as { userId: string; token: string }, {
      q: "",
      rooms: (manifest as Manifest).accessRoom._id,
    });
    expect(answer.total).toBe(0);
    expect(answer.hits).toEqual([]);
  });

  it("the limited person only sees the own rooms in their list", async () => {
    const answer = await search(tokens.limited as { userId: string; token: string }, { q: "" });
    expect(answer.hits.length).toBeGreaterThan(0);
    const rids = new Set(answer.hits.map((hit) => hit.rid));
    expect(rids.has((manifest as Manifest).accessRoom._id)).toBe(false);
    expect([...rids].every((rid) => rid === (manifest as Manifest).limitedRoom._id || rid === (manifest as Manifest).dmRoom._id)).toBe(true);
  });

  it("the admin area gets no hits from the direct conversation", async () => {
    // The admin area has no membership; the access control asks for
    // memberships, not roles (plan section 6).
    const answer = await search(tokens.admin as { userId: string; token: string }, {
      q: "",
      rooms: (manifest as Manifest).dmRoom._id,
    });
    expect(answer.total).toBe(0);
  });

  it("a foreign room id as filter still returns only allowed hits", async () => {
    const answer = await search(tokens.limited as { userId: string; token: string }, {
      q: "",
      rooms: `${(manifest as Manifest).accessRoom._id},${(manifest as Manifest).limitedRoom._id}`,
    });
    expect(answer.hits.length).toBeGreaterThan(0);
    expect(answer.hits.every((hit) => hit.rid === (manifest as Manifest).limitedRoom._id)).toBe(true);
    expect(answer.facets.rooms.map((facet) => facet.key)).toEqual([(manifest as Manifest).limitedRoom._id]);
  });

  it("the context of a message from the access room yields 404 for the limited person", async () => {
    const response = await fetch(`${baseUrl}/rc-search/api/context/${(manifest as Manifest).accessMessageId}`, {
      method: "POST",
      body: JSON.stringify({ before: "2", after: "2" }),

      headers: {
        "content-type": "application/json",
        "X-User-Id": (tokens.limited as { userId: string }).userId,
        "X-Auth-Token": (tokens.limited as { token: string }).token,
      },
    });
    expect(response.status).toBe(404);
  });

  it("the context of the same message is open to the full-access person", async () => {
    const response = await fetch(`${baseUrl}/rc-search/api/context/${(manifest as Manifest).accessMessageId}`, {
      method: "POST",
      body: JSON.stringify({ before: "2", after: "2" }),

      headers: {
        "content-type": "application/json",
        "X-User-Id": (tokens.full as { userId: string }).userId,
        "X-Auth-Token": (tokens.full as { token: string }).token,
      },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { message: { id: string }, before: unknown[], after: unknown[] };
    expect(body.message.id).toBe((manifest as Manifest).accessMessageId);
    expect(Array.isArray(body.before)).toBe(true);
  });

  it("after revoking the membership and expiry of the cache no hits come from the room any more", async () => {
    const target = (manifest as Manifest).ownRoom;
    const limited = tokens.limited as { userId: string; token: string };
    const subscriptions = (db as Db).collection("rocketchat_subscription");

    // The membership (room, person) is uniquely indexed: it cannot be created
    // twice, and a second run would take it away from the first. That is why the
    // WHOLE file holds the lock (see beforeAll) — not only this section: the
    // membership is visible to the read tests above too as long as it stands (K-079).
    try {
      // Own, distinctive test membership — not the one of the seed. The user
      // stands nested under `u._id`: a flat key "u._id" is stored by MongoDB as a
      // literal field name and is not found by the query on the path u._id.
      await subscriptions.insertOne({
        _id: uniqueName(SUBSCRIPTION_PREFIX),
        rid: target._id,
        u: { _id: limited.userId, username: "mrs-test-wenig" },
        t: target.t,
        name: target.name,
        roles: [],
        open: true,
        alert: false,
        unread: 0,
        ts: new Date(),
        _updatedAt: new Date(),
      } as never);

      await waitForCacheExpiry();
      const before = await search(limited, { q: "", rooms: target._id });
      expect(before.total).toBe(target.msgs);

      await subscriptions.deleteMany({ _id: { $regex: `^${SUBSCRIPTION_PREFIX}` } } as never);
      await waitForCacheExpiry();

      const after = await search(limited, { q: "", rooms: target._id });
      expect(after.total).toBe(0);
      expect(after.hits).toEqual([]);
    } finally {
      // Even when an assertion above snaps: otherwise the own membership lies
      // around for up to ten minutes and blocks every following run with E11000
      // ((rid, u._id) is unique) — the failure case must not be worse than the
      // success case.
      await subscriptions.deleteMany({ _id: { $regex: `^${SUBSCRIPTION_PREFIX}` } } as never);
    }
    // Waiting for the lock (up to 20 s) plus two cache windows of 2.3 s each.
  }, 45_000);

  it("the context of a thread reply stays in the thread", async () => {
    const response = await fetch(`${baseUrl}/rc-search/api/context/${(manifest as Manifest).threadMessageId}`, {
      method: "POST",
      body: JSON.stringify({ before: "2", after: "2" }),

      headers: {
        "content-type": "application/json",
        "X-User-Id": (tokens.full as { userId: string }).userId,
        "X-Auth-Token": (tokens.full as { token: string }).token,
      },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { message: { tmid?: string }, before: Array<{ tmid?: string }>, after: Array<{ tmid?: string }> };
    const neighbours = [...body.before, ...body.after];
    expect(neighbours.length).toBeGreaterThan(0);
    // All neighbours belong to the same thread — otherwise replies would stand
    // in the picture without their question.
    expect(neighbours.every((entry) => entry.tmid === body.message.tmid)).toBe(true);
  });

  it("a deleted message (history copy) cannot be fetched via the context", async () => {
    const id = `${MESSAGE_PREFIX}hidden`;
    const own = (manifest as Manifest).ownRoom;
    await (db as Db).collection("rocketchat_message").insertMany([
      {
        _id: id,
        rid: own._id,
        msg: "Test message with a hidden copy",
        ts: new Date("2026-01-01T10:00:00.000Z"),
        _hidden: true,
        u: { _id: "mrsTsFull00000001", username: "mrs-test-viel" },
      },
      {
        _id: `${MESSAGE_PREFIX}twin-a`,
        rid: own._id,
        msg: "Test message twin one",
        ts: new Date("2026-01-02T10:00:00.000Z"),
        u: { _id: "mrsTsFull00000001", username: "mrs-test-viel" },
      },
      {
        _id: `${MESSAGE_PREFIX}twin-b`,
        rid: own._id,
        msg: "Test message twin two",
        ts: new Date("2026-01-02T10:00:00.000Z"),
        u: { _id: "mrsTsFull00000001", username: "mrs-test-viel" },
      },
    ] as never);

    const headers = {
      "content-type": "application/json",
      "X-User-Id": (tokens.full as { userId: string }).userId,
      "X-Auth-Token": (tokens.full as { token: string }).token,
    };
    const hidden = await fetch(`${baseUrl}/rc-search/api/context/${id}`, {
      method: "POST",
      body: JSON.stringify({ before: "2", after: "2" }),
      headers,
    });
    expect(hidden.status).toBe(404);

    // A tie down to the millisecond: the twin must appear as a neighbour.
    const twin = await fetch(`${baseUrl}/rc-search/api/context/${MESSAGE_PREFIX}twin-a`, {
      method: "POST",
      body: JSON.stringify({ before: "2", after: "2" }),
      headers,
    });
    expect(twin.status).toBe(200);
    const body = (await twin.json()) as { after: Array<{ id: string }>, before: Array<{ id: string }> };
    expect([...body.before, ...body.after].map((entry) => entry.id)).toContain(`${MESSAGE_PREFIX}twin-b`);
  });

  it("the search without sign-in answers 401", async () => {
    const response = await fetch(`${baseUrl}/rc-search/api/search`, {
      method: "POST",
      body: JSON.stringify({ q: "invoice" }),
      headers: { "content-type": "application/json" },
    });
    expect(response.status).toBe(401);
  });

  it("the old GET form of the search answers 405 instead of reading the address", async () => {
    // 2.0.0: the parameters belong in the body. The shim answers before the login
    // is checked, and it does not echo the term.
    const response = await fetch(`${baseUrl}/rc-search/api/search?q=invoice`);
    expect(response.status).toBe(405);
    expect(await response.text()).not.toContain("invoice");
  });
});

describe.skipIf(!ready)("Option to include public channels (task 3.1)", () => {
  it.skipIf(!noRoomReady)(
    "without the option the test user without a room has no rooms, with the option all public channels",
    async () => {
      const noRoom = tokens.ohneRaum as { userId: string };
      // Initial state: the account really has no subscription — otherwise the test would check nothing.
      const subscriptions = await (db as Db)
        .collection("rocketchat_subscription")
        .countDocuments({ "u._id": noRoom.userId });
      expect(subscriptions).toBe(0);

      const withoutOption = new MongoSubscriptionSource(db as Db, { includePublicRooms: false });
      const withOption = new MongoSubscriptionSource(db as Db, { includePublicRooms: true });

      expect((await withoutOption.roomsFor(noRoom.userId)).size).toBe(0);

      const publicRooms = await (db as Db).collection("rocketchat_room").countDocuments({ t: "c" });
      expect(publicRooms).toBeGreaterThan(0);
      const allowed = await withOption.roomsFor(noRoom.userId);
      expect(allowed.size).toBe(publicRooms);
      const privateRooms = await (db as Db).collection("rocketchat_room").countDocuments({ t: { $ne: "c" } });
      expect(privateRooms).toBeGreaterThan(0); // otherwise the test would check nothing
      expect(allowed.has((manifest as Manifest).accessRoom._id)).toBe(false);
    },
  );

  it.skipIf(!systemRoomReady)(
    "a system room at the admin area does not hit the test user without a room",
    async () => {
      const noRoom = tokens.ohneRaum as { userId: string };
      const admin = tokens.admin as { userId: string };

      // The incident of 04.12.2026 00:54, reproduced in the beforeAll: the
      // admin area HAS a subscription now. Asked through it, the question about the
      // memberships would be red — that is why the check above asks the account
      // "mrs-ohne-raum", which stands next to it for the whole run. // lang-de
      expect(systemRoom).toBeDefined();
      const withoutOption = new MongoSubscriptionSource(db as Db, { includePublicRooms: false });
      expect((await withoutOption.roomsFor(admin.userId)).has((systemRoom as SystemRoom).roomId)).toBe(true);
      expect((await withoutOption.roomsFor(noRoom.userId)).size).toBe(0);
    },
  );
});
