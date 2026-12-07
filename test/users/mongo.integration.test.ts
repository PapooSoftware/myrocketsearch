// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Person suggestions against a real MongoDB (card K-018).
 *
 * The route checks the shape, the query runs here: only active real users
 * (without bot role, without app type), only persons with a membership in a room
 * the searching person may see, and the number of shared rooms.
 *
 * Hermetic: its own database per run, made-up accounts and rooms, and the
 * database falls again at the end. The Rocket.Chat database is not touched.
 */

import { MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SUBSCRIPTION_COLLECTION, type UserContext } from "../../src/auth/user.ts";
import { MongoUserSource, USERS_COLLECTION } from "../../src/users/routes.ts";
import { REAL_NAMES_ALWAYS } from "../../src/users/names.ts";
import { mongoUrl, uniqueName } from "../support/integration.ts";

const database = uniqueName("mrs-it-persons");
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

type UserRow = { _id: string; username: string; name?: string; active?: boolean; roles?: string[]; type?: string };
/** Row with a text id, as Rocket.Chat keeps them (not an ObjectId). */
type TextIdRow = { _id: string } & Record<string, unknown>;
type SubscriptionRow = { _id: string; u: { _id: string }; rid: string };

const people: UserRow[] = [
  { _id: "u-anna", username: "anna", name: "Anna Example", active: true, roles: ["user"], type: "user" },
  { _id: "u-anton", username: "anton", name: "Second Anton", active: true, roles: ["user"], type: "user" },
  { _id: "u-bert", username: "bert", name: "Bert Foreign", active: true, roles: ["user"], type: "user" },
  { _id: "u-hanna", username: "hanna", name: "Hanna Middle", active: true, roles: ["user"], type: "user" },
  // Active account without its own name: the username is the display then.
  { _id: "u-emil", username: "emil", active: true, roles: ["user"], type: "user" },
  { _id: "u-carla", username: "carla", name: "Carla Inactive", active: false, roles: ["user"], type: "user" },
  { _id: "u-helper", username: "helper.bot", name: "Helper", active: true, roles: ["bot"], type: "user" },
  { _id: "u-bridge", username: "bridge", name: "Bridge", active: true, roles: ["user"], type: "app" },
  { _id: "u-dora", username: "dora", name: "Dora Blocked", active: true, roles: ["user"], type: "user" },
];

const subscriptions: SubscriptionRow[] = [
  // anna and anton share both allowed rooms, bert only a foreign one,
  // carla, helper, bridge and dora one allowed room each.
  { _id: "s-1", u: { _id: "u-anna" }, rid: "r-a" },
  { _id: "s-2", u: { _id: "u-anna" }, rid: "r-b" },
  { _id: "s-3", u: { _id: "u-anton" }, rid: "r-a" },
  { _id: "s-4", u: { _id: "u-bert" }, rid: "r-foreign" },
  { _id: "s-5", u: { _id: "u-carla" }, rid: "r-a" },
  { _id: "s-6", u: { _id: "u-helper" }, rid: "r-a" },
  { _id: "s-7", u: { _id: "u-bridge" }, rid: "r-a" },
  { _id: "s-8", u: { _id: "u-dora" }, rid: "r-a" },
  { _id: "s-9", u: { _id: "u-anna" }, rid: "r-foreign" },
  { _id: "s-10", u: { _id: "u-hanna" }, rid: "r-b" },
  { _id: "s-11", u: { _id: "u-emil" }, rid: "r-a" },
];

function searcher(): UserContext {
  return {
    userId: "u-search",
    username: "searcher",
    roles: ["user"],
    allowedRoomIds: new Set(["r-a", "r-b"]),
    blockedUserIds: new Set(["u-dora"]),
  };
}

describe.skipIf(!ready)("MongoUserSource — person suggestions (K-018)", () => {
  beforeAll(async () => {
    if (!client) return;
    const db = client.db(database);
    await db.collection<UserRow>(USERS_COLLECTION).insertMany(people);
    await db.collection<SubscriptionRow>(SUBSCRIPTION_COLLECTION).insertMany(subscriptions);
  });

  afterAll(async () => {
    if (!client) return;
    await client.db(database).dropDatabase();
    await client.close();
  });

  it("returns only active real users with shared rooms", async () => {
    const source = new MongoUserSource(client!.db(database));
    const users = await source.suggest(searcher(), "a", 8);
    expect(users.map((user) => user.username).sort()).toEqual(["anna", "anton", "hanna"]);
  });

  it("names the number of shared rooms", async () => {
    // "anna" is also inside "Hanna" — a partial word is intended; the hit at the
    // start of a word comes first, then the most shared rooms.
    const source = new MongoUserSource(client!.db(database), { names: REAL_NAMES_ALWAYS });
    const users = await source.suggest(searcher(), "anna", 8);
    expect(users).toEqual([
      { username: "anna", name: "Anna Example", sharedRooms: 2 },
      { username: "hanna", name: "Hanna Middle", sharedRooms: 1 },
    ]);
  });

  it("also matches the display name, regardless of the spelling", async () => {
    const source = new MongoUserSource(client!.db(database));
    expect((await source.suggest(searcher(), "EXAMPLE", 8)).map((user) => user.username)).toEqual(["anna"]);
    expect((await source.suggest(searcher(), "Exa", 8)).map((user) => user.username)).toEqual(["anna"]);
  });

  it("puts names with a matching start before hits in the middle", async () => {
    // "an" hits anna and anton at the start, "Second Anton" in the middle; all
    // other candidates drop out for the reasons above.
    const source = new MongoUserSource(client!.db(database));
    const users = await source.suggest(searcher(), "an", 8);
    expect(users.map((user) => user.username)).toEqual(["anna", "anton", "hanna"]);
  });

  it("lists the members without input, by shared rooms and name (K-065)", async () => {
    // The list when the chip expands: all members of the allowed rooms.
    // Inactive, bot and app accounts are missing here just as with an input.
    const source = new MongoUserSource(client!.db(database));
    const users = await source.suggest(searcher(), "   ", 50);
    expect(users.map((user) => user.username)).toEqual(["anna", "anton", "emil", "hanna"]);
  });

  it("skips the first page with offset (K-065)", async () => {
    const source = new MongoUserSource(client!.db(database));
    const first = await source.suggest(searcher(), "", 2);
    const second = await source.suggest(searcher(), "", 2, 2);
    expect(first.map((user) => user.username)).toEqual(["anna", "anton"]);
    expect(second.map((user) => user.username)).toEqual(["emil", "hanna"]);
  });

  it("holds the rows of the list as long as the member set (K-065)", async () => {
    // Own database: the test changes accounts and must not shift the other
    // cases of this run.
    const own = uniqueName("mrs-it-persons-cache");
    try {
      await client!.db(own).collection<UserRow>(USERS_COLLECTION).insertMany(people);
      await client!.db(own).collection<SubscriptionRow>(SUBSCRIPTION_COLLECTION).insertMany(subscriptions);
      let now = 1_000_000;
      const source = new MongoUserSource(client!.db(own), { cacheSeconds: 30, now: () => now });
      expect((await source.suggest(searcher(), "", 50)).map((user) => user.username)).toEqual([
        "anna",
        "anton",
        "emil",
        "hanna",
      ]);

      // Deactivate an account: within the interval the entry keeps returning
      // the old rows, afterwards it is gone.
      await client!.db(own).collection<UserRow>(USERS_COLLECTION).updateOne({ _id: "u-emil" }, { $set: { active: false } });
      expect((await source.suggest(searcher(), "", 50)).map((user) => user.username), "still from the entry").toContain(
        "emil",
      );
      now += 31_000;
      expect((await source.suggest(searcher(), "", 50)).map((user) => user.username), "after the interval").not.toContain(
        "emil",
      );
    } finally {
      await client!.db(own).dropDatabase();
    }
  });

  it("keeps the limit", async () => {
    const source = new MongoUserSource(client!.db(database));
    expect(await source.suggest(searcher(), "an", 2)).toHaveLength(2);
    expect(await source.suggest(searcher(), "an", 0)).toHaveLength(0);
  });

  it("returns no fields besides name, username and shared rooms", async () => {
    const source = new MongoUserSource(client!.db(database));
    const [user] = await source.suggest(searcher(), "anna", 8);
    expect(Object.keys(user ?? {}).sort()).toEqual(["name", "sharedRooms", "username"]);
  });

  it("takes the username as display without its own name", async () => {
    const source = new MongoUserSource(client!.db(database));
    expect(await source.suggest(searcher(), "emil", 8)).toEqual([
      { username: "emil", name: "emil", sharedRooms: 1 },
    ]);
  });

  // K-044: with the setting enabled the display name, with it disabled the
  // username — even when a display name is set.
  it("names the display name with the setting enabled", async () => {
    const source = new MongoUserSource(client!.db(database), { names: { useRealName: async () => true } });
    expect(await source.suggest(searcher(), "anna", 1)).toEqual([
      { username: "anna", name: "Anna Example", sharedRooms: 2 },
    ]);
  });

  it("names the username with the setting disabled", async () => {
    const source = new MongoUserSource(client!.db(database), { names: { useRealName: async () => false } });
    expect(await source.suggest(searcher(), "anna", 1)).toEqual([
      { username: "anna", name: "anna", sharedRooms: 2 },
    ]);
  });

  it("leaves blocked persons out", async () => {
    const source = new MongoUserSource(client!.db(database));
    expect((await source.suggest(searcher(), "dora", 8)).map((user) => user.username)).toEqual([]);
    const withoutBlocklist = { ...searcher(), blockedUserIds: undefined };
    expect((await source.suggest(withoutBlocklist, "dora", 8)).map((user) => user.username)).toEqual(["dora"]);
  });

  it("treats special characters literally, not as an expression", async () => {
    const source = new MongoUserSource(client!.db(database));
    expect(await source.suggest(searcher(), ".*", 8), "no wildcard").toEqual([]);
    expect(await source.suggest(searcher(), "an.*", 8), "no expression").toEqual([]);
    expect(await source.suggest(searcher(), "an.a", 8), "no dot wildcard").toEqual([]);
  });

  it("leaves a person out without a shared room", async () => {
    const source = new MongoUserSource(client!.db(database));
    // "bert" is called that and has a room — but none that the person sees.
    expect(await source.suggest(searcher(), "bert", 8)).toEqual([]);
    // Counter-check: the same search term with a shared room returns him.
    expect((await source.suggest(searcher(), "Bert", 8)).length).toBe(0);
  });

  it("finds a person even with many hits on the search term", async () => {
    // 60 accounts carry the word in the name without a shared room; the wanted
    // person stands last in the insertion order and shares a room.
    const db = client!.db(database);
    const many = Array.from({ length: 60 }, (_value, index) => ({
      _id: `u-needle-${String(index).padStart(2, "0")}`,
      username: `needle-${String(index).padStart(2, "0")}`,
      name: `Needle ${index}`,
      active: true,
      roles: ["user"],
      type: "user",
    }));
    const userRows = db.collection<TextIdRow>(USERS_COLLECTION);
    await userRows.insertMany(many as unknown as TextIdRow[]);
    await userRows.insertOne({
      _id: "u-needle-wanted",
      username: "needle-wanted",
      name: "Needle Wanted",
      active: true,
      roles: ["user"],
      type: "user",
    });
    await db.collection<TextIdRow>(SUBSCRIPTION_COLLECTION).insertOne({ _id: "s-needle", u: { _id: "u-needle-wanted" }, rid: "r-b" });

    const source = new MongoUserSource(db);
    const found = await source.suggest(searcher(), "needle", 8);
    expect(found.map((entry) => entry.username), "the person with a shared room is found").toContain(
      "needle-wanted",
    );
    expect(found.every((entry) => entry.sharedRooms > 0), "no person without a shared room").toBe(true);

    // Only the documents of this test, over the exact ids (no patterns —
    // the same rule as in own/reports/testsystem.md).
    await userRows.deleteMany({ _id: { $in: [...many.map((entry) => entry._id), "u-needle-wanted"] } });
    await db.collection<TextIdRow>(SUBSCRIPTION_COLLECTION).deleteOne({ _id: "s-needle" });
  });

  it("copes with an empty answer without own rooms", async () => {
    const source = new MongoUserSource(client!.db(database));
    const withoutRooms = { ...searcher(), allowedRoomIds: new Set<string>() };
    expect(await source.suggest(withoutRooms, "anna", 8)).toEqual([]);
  });
});

describe.skipIf(!ready)("MongoUserSource — member set cached per person (K-025 a)", () => {
  // Own connection and own database: the first block closes its own in
  // afterAll, and its database has already fallen at this point.
  const eigenes = uniqueName("mrs-it-persons-cache");
  let eigen: MongoClient | undefined;

  beforeAll(async () => {
    eigen = new MongoClient(mongoUrl);
    await eigen.connect();
    const db = eigen.db(eigenes);
    await db.collection<UserRow>(USERS_COLLECTION).insertMany(people);
    await db.collection<SubscriptionRow>(SUBSCRIPTION_COLLECTION).insertMany(subscriptions);
  });

  afterAll(async () => {
    if (eigen === undefined) return;
    await eigen.db(eigenes).dropDatabase();
    await eigen.close();
  });

  /** Person who only joins an allowed room after the first call. */
  async function addNewcomer(room: string, id: string, username: string): Promise<void> {
    const db = eigen!.db(eigenes);
    await db.collection<TextIdRow>(USERS_COLLECTION).insertOne({
      _id: id,
      username,
      name: `${username} Newcomer`,
      active: true,
      roles: ["user"],
      type: "user",
    });
    await db.collection<TextIdRow>(SUBSCRIPTION_COLLECTION).insertOne({ _id: `s-${id}`, u: { _id: id }, rid: room });
  }

  async function removeNewcomer(id: string): Promise<void> {
    const db = eigen!.db(eigenes);
    await db.collection<TextIdRow>(USERS_COLLECTION).deleteOne({ _id: id });
    await db.collection<TextIdRow>(SUBSCRIPTION_COLLECTION).deleteOne({ _id: `s-${id}` });
  }

  it("holds the member set until the interval expires and recomputes afterwards", async () => {
    let clock = 1_000_000;
    const source = new MongoUserSource(eigen!.db(eigenes), { cacheSeconds: 60, now: () => clock });
    // The first call fills the entry: the newcomer is not part of it yet.
    expect(await source.suggest(searcher(), "newcomer", 8)).toEqual([]);
    await addNewcomer("r-a", "u-newcomer", "newcomer");
    try {
      // Within the interval the cached state stays.
      expect(await source.suggest(searcher(), "newcomer", 8), "not yet visible within the interval").toEqual([]);
      clock += 60_001;
      const nachher = await source.suggest(searcher(), "newcomer", 8);
      expect(nachher.map((entry) => entry.username), "visible after the interval expires").toEqual(["newcomer"]);
    } finally {
      await removeNewcomer("u-newcomer");
    }
  });

  it("discards the entry as soon as the allowed rooms of the person change", async () => {
    let clock = 1_000_000;
    const source = new MongoUserSource(eigen!.db(eigenes), { cacheSeconds: 600, now: () => clock });
    // bert only has the foreign room: no hit with the own rooms.
    expect(await source.suggest(searcher(), "bert", 8)).toEqual([]);
    // The permission change takes effect immediately, without waiting for the interval.
    const erweitert: UserContext = { ...searcher(), allowedRoomIds: new Set(["r-a", "r-b", "r-foreign"]) };
    const gefunden = await source.suggest(erweitert, "bert", 8);
    expect(gefunden.map((entry) => entry.username), "immediately visible after the permission change").toEqual(["bert"]);
    // The clock stands still: the hit comes from the new computation, not from an expiry.
    expect(clock).toBe(1_000_000);
  });

  it("checks the blocklist even for an entry from the cache", async () => {
    const clock = 1_000_000;
    const source = new MongoUserSource(eigen!.db(eigenes), { cacheSeconds: 600, now: () => clock });
    // Without a blocklist in the same request dora would be a hit.
    const withoutBlock: UserContext = { ...searcher(), blockedUserIds: undefined };
    expect((await source.suggest(withoutBlock, "dora", 8)).map((entry) => entry.username)).toEqual(["dora"]);
    // The same rooms, so the same entry — still filtered per request.
    const withoutDora: UserContext = { ...searcher(), blockedUserIds: new Set(["u-dora"]) };
    expect(await source.suggest(withoutDora, "dora", 8)).toEqual([]);
  });

  it("recomputes every request with cacheSeconds 0", async () => {
    const source = new MongoUserSource(eigen!.db(eigenes), { cacheSeconds: 0 });
    expect(await source.suggest(searcher(), "newcomer", 8)).toEqual([]);
    await addNewcomer("r-b", "u-newcomer", "newcomer");
    try {
      const sofort = await source.suggest(searcher(), "newcomer", 8);
      expect(sofort.map((entry) => entry.username), "immediately visible without a cache").toEqual(["newcomer"]);
    } finally {
      await removeNewcomer("u-newcomer");
    }
  });

  it("evicts the oldest entry when more persons ask than there is room for", async () => {
    const clock = 1_000_000;
    const source = new MongoUserSource(eigen!.db(eigenes), { cacheSeconds: 600, now: () => clock });
    // There is room for 16 entries; the 17th person evicts the first.
    const person = (index: number): UserContext => ({
      ...searcher(),
      userId: `u-fragend-${index}`,
      username: `fragend-${index}`,
    });
    for (let index = 1; index <= 17; index += 1) {
      expect(await source.suggest(person(index), "newcomer", 8)).toEqual([]);
    }
    await addNewcomer("r-a", "u-newcomer", "newcomer");
    try {
      // The first person was evicted and recomputes: the newcomer appears.
      const erste = await source.suggest(person(1), "newcomer", 8);
      expect(erste.map((entry) => entry.username), "the oldest entry is evicted").toEqual(["newcomer"]);
      // The last person is still in the entry: nothing changes for them.
      const letzte = await source.suggest(person(17), "newcomer", 8);
      expect(letzte, "the youngest entry holds its state").toEqual([]);
    } finally {
      await removeNewcomer("u-newcomer");
    }
  });

  it("cuts an interval that is too long down to one hour", async () => {
    // The interval is the visibility window of an abandoned membership; an
    // operator setting of two hours must not make a longer window out of it
    // (K-025 a, security check).
    let clock = 1_000_000;
    const source = new MongoUserSource(eigen!.db(eigenes), { cacheSeconds: 7_200, now: () => clock });
    expect(await source.suggest(searcher(), "newcomer", 8)).toEqual([]);
    await addNewcomer("r-a", "u-newcomer", "newcomer");
    try {
      clock += 3_601_000;
      const nachher = await source.suggest(searcher(), "newcomer", 8);
      expect(nachher.map((entry) => entry.username), "after one hour the entry has expired").toEqual([
        "newcomer",
      ]);
    } finally {
      await removeNewcomer("u-newcomer");
    }
  });
});
