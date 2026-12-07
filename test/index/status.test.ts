// SPDX-License-Identifier: AGPL-3.0-only

import { MongoClient } from "mongodb";
import { afterAll, describe, expect, it } from "vitest";
import { claimBuild } from "../../src/index/build.ts";
import { collectStatus } from "../../src/index/status.ts";
import { loadSettings } from "../../src/config/settings.ts";
import { MemoryStore } from "../../src/config/store.ts";
import {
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
const ready = (await openSearchReady(os)) && (await mongoReady(mongo));

const alias = uniqueName("rcsearch-it-status");
const database = uniqueDatabase();

afterAll(async () => {
  if (ready) {
    await dropIndices(os, [`${alias}-build`]);
    await mongo.db(database).dropDatabase();
  }
  await os.close();
  await mongo.close();
});

function settings() {
  return loadSettings({ RCSEARCH_MONGO_DB: database, RCSEARCH_INDEX_ALIAS: alias }, new MemoryStore());
}

describe.skipIf(!ready)("operating status during the first build (K-100)", () => {
  it("names the running build with its progress", async () => {
    await mongo.db(database).dropDatabase();
    await mongo.db(database).collection<RawRow>("rocketchat_room").insertOne({ _id: "R1", t: "c", name: "channel-a" });

    const lease = await claimBuild(os, alias);
    expect(lease).not.toBeNull();
    await lease!.update({ index: `${alias}-v1`, indexed: 7, total: 20 });

    const status = await collectStatus({ mongo, os, settings: settings(), store: new MemoryStore() });
    expect(status.build).toMatchObject({ stage: "backfill", index: `${alias}-v1`, indexed: 7, total: 20 });

    await lease!.release();
    const after = await collectStatus({ mongo, os, settings: settings(), store: new MemoryStore() });
    expect(after.build).toBeNull();
  });
});
