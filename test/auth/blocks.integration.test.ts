// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Blocklist against a real MongoDB (K-016 L7).
 *
 * The Rocket.Chat 8.9 test data holds no block: the rows are synthetic, but in
 * the real collection and with the real fields (`blocker` on the blocking side,
 * `blocked` on the blocked person), the way `Subscriptions.setBlockedByRoomId`
 * sets them.
 */

import { MongoClient } from "mongodb";
import { afterAll, describe, expect, it } from "vitest";
import { MongoBlocklistSource } from "../../src/auth/blocks.ts";
import { mongoReady, mongoUrl, uniqueDatabase, type RawRow } from "../support/integration.ts";

const mongo = new MongoClient(mongoUrl);
const ready = await mongoReady(mongo);
const database = uniqueDatabase();
/** Own database, never created, for the case "collection missing". */
const emptyDatabase = `${database}_empty`;

afterAll(async () => {
  if (ready) {
    await mongo.db(database).dropDatabase();
    await mongo.db(emptyDatabase).dropDatabase();
  }
  await mongo.close();
});

const SUBSCRIPTIONS = "rocketchat_subscription";

async function seed(rows: RawRow[]): Promise<void> {
  await mongo.db(database).dropDatabase();
  if (rows.length > 0) await mongo.db(database).collection<RawRow>(SUBSCRIPTIONS).insertMany(rows);
}

describe.skipIf(!ready)("Blocklist from rocketchat_subscription", () => {
  it("names the person I blocked in a direct conversation", async () => {
    // This is how Rocket.Chat 8.9 sets a block: my subscription carries
    // blocker, the blocked person's carries blocked.
    await seed([
      { _id: "s-a", rid: "dm-1", t: "d", blocker: true, u: { _id: "A" } },
      { _id: "s-b", rid: "dm-1", t: "d", blocked: true, u: { _id: "B" } },
    ]);
    const source = new MongoBlocklistSource(mongo.db(database), { cacheSeconds: 60 });
    expect([...(await source.blockedUserIds("A"))]).toEqual(["B"]);
  });

  it("is one-sided: the blocked person blocks nobody", async () => {
    // Whoever is blocked still sees the other person — the block works in
    // the direction in which it was issued.
    await seed([
      { _id: "s-a", rid: "dm-1", t: "d", blocker: true, u: { _id: "A" } },
      { _id: "s-b", rid: "dm-1", t: "d", blocked: true, u: { _id: "B" } },
    ]);
    const source = new MongoBlocklistSource(mongo.db(database), { cacheSeconds: 60 });
    expect([...(await source.blockedUserIds("B"))]).toEqual([]);
  });

  it("a block in another room does not count for a different direct conversation", async () => {
    // Two people can be in several direct conversations; what is blocked is
    // the person, not the room history.
    await seed([
      { _id: "s-a1", rid: "dm-1", t: "d", blocker: true, u: { _id: "A" } },
      { _id: "s-b1", rid: "dm-1", t: "d", blocked: true, u: { _id: "B" } },
      { _id: "s-a2", rid: "dm-2", t: "d", u: { _id: "A" } },
      { _id: "s-c2", rid: "dm-2", t: "d", u: { _id: "C" } },
    ]);
    const source = new MongoBlocklistSource(mongo.db(database), { cacheSeconds: 60 });
    expect([...(await source.blockedUserIds("A"))]).toEqual(["B"]);
  });

  it("picks up a new block after the interval expires", async () => {
    await seed([{ _id: "s-a", rid: "dm-1", t: "d", blocker: true, u: { _id: "A" } }]);
    let now = 1_000_000;
    const source = new MongoBlocklistSource(mongo.db(database), { cacheSeconds: 60, now: () => now });
    expect([...(await source.blockedUserIds("A"))]).toEqual([]);
    await mongo.db(database).collection<RawRow>(SUBSCRIPTIONS).insertOne({ _id: "s-b", rid: "dm-1", t: "d", blocked: true, u: { _id: "B" } });
    // Within the interval the old answer stands.
    now += 10_000;
    expect([...(await source.blockedUserIds("A"))]).toEqual([]);
    now += 60_000;
    expect([...(await source.blockedUserIds("A"))]).toEqual(["B"]);
  });

  it("a block in a channel row does not count", async () => {
    // Blocking happens in direct conversations; if the fields ever stood in a
    // channel row, half the staff must not disappear because of it.
    await seed([
      { _id: "s-a", rid: "channel-1", t: "c", blocker: true, u: { _id: "A" } },
      { _id: "s-b", rid: "channel-1", t: "c", blocked: true, u: { _id: "B" } },
    ]);
    const source = new MongoBlocklistSource(mongo.db(database), { cacheSeconds: 60 });
    expect([...(await source.blockedUserIds("A"))]).toEqual([]);
  });

  it("a collection created later is seen on the next access", async () => {
    // A one-off "not found" must not switch the blocklist off for the
    // lifetime of the process.
    await mongo.db(database).dropDatabase();
    const source = new MongoBlocklistSource(mongo.db(database), { cacheSeconds: 0 });
    expect([...(await source.blockedUserIds("A"))]).toEqual([]);
    await seed([
      { _id: "s-a", rid: "dm-9", t: "d", blocker: true, u: { _id: "A" } },
      { _id: "s-b", rid: "dm-9", t: "d", blocked: true, u: { _id: "B" } },
    ]);
    expect([...(await source.blockedUserIds("A"))]).toEqual(["B"]);
  });

  it("when the collection is missing the blocklist is empty instead of blocking the search", async () => {
    const source = new MongoBlocklistSource(mongo.db(emptyDatabase), { cacheSeconds: 60 });
    expect([...(await source.blockedUserIds("A"))]).toEqual([]);
  });
});
