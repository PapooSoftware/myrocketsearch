// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The reader of the UI_Use_Real_Name setting against a real MongoDB (K-044).
 *
 * Hermetic: its own database per run, dropped again at the end. The
 * Rocket.Chat database is not touched — only the one document in the own
 * collection is written.
 */

import { MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MongoDisplayNames, USE_REAL_NAME_SETTING } from "../../src/users/names.ts";
import { mongoUrl, uniqueName } from "../support/integration.ts";

const database = uniqueName("mrs-it-names");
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

afterAll(async () => {
  if (client !== undefined && ready) await client.db(database).dropDatabase();
  await client?.close();
});

const collection = (): ReturnType<MongoClient["db"]>["collection"] => {
  if (client === undefined) throw new Error("no client");
  return client.db(database).collection.bind(client.db(database));
};

async function setValue(value: unknown): Promise<void> {
  await collection()("rocketchat_settings").updateOne(
    { _id: USE_REAL_NAME_SETTING } as never,
    { $set: { value, type: "boolean", group: "Layout" } },
    { upsert: true },
  );
}

describe.runIf(ready)("UI_Use_Real_Name from the database (K-044)", () => {
  beforeAll(async () => {
    await collection()("rocketchat_settings").deleteMany({});
  });

  it("reads an enabled field as true", async () => {
    await setValue(true);
    const names = new MongoDisplayNames(client!.db(database), { cacheSeconds: 0 });
    expect(await names.useRealName()).toBe(true);
  });

  it("reads a disabled field as false", async () => {
    await setValue(false);
    const names = new MongoDisplayNames(client!.db(database), { cacheSeconds: 0 });
    expect(await names.useRealName()).toBe(false);
  });

  it("counts as off as long as the document is missing", async () => {
    await collection()("rocketchat_settings").deleteMany({});
    const names = new MongoDisplayNames(client!.db(database), { cacheSeconds: 0 });
    expect(await names.useRealName()).toBe(false);
  });
});
