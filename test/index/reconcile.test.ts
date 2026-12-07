// SPDX-License-Identifier: AGPL-3.0-only

import { MongoClient } from "mongodb";
import { afterAll, describe, expect, it } from "vitest";
import { loadSettings } from "../../src/config/settings.ts";
import { MemoryStore } from "../../src/config/store.ts";
import { nextIndexVersion } from "../../src/index/mapping.ts";
import { runBackfill } from "../../src/index/backfill.ts";
import { runReconcile } from "../../src/index/reconcile.ts";
import {
  createTrackedIndex,
  dropIndices,
  mongoReady,
  mongoUrl,
  openSearchClient,
  openSearchReady,
  type RawRow,
  uniqueDatabase,
  uniqueName,
} from "../support/integration.ts";

const os = openSearchClient();
const mongo = new MongoClient(mongoUrl);
const osReady = await openSearchReady(os);
const mongoIsReady = await mongoReady(mongo);
const ready = osReady && mongoIsReady;

const alias = uniqueName("rcsearch-it-reconcile");
const database = uniqueDatabase();
const created: string[] = [];

afterAll(async () => {
  if (ready) {
    await dropIndices(os, created);
    await mongo.db(database).dropDatabase();
  }
  await os.close();
  await mongo.close();
});

function settings() {
  return loadSettings({ RCSEARCH_MONGO_DB: database, RCSEARCH_INDEX_ALIAS: alias }, new MemoryStore());
}

async function prepare(): Promise<{ index: string; store: MemoryStore }> {
  await mongo.db(database).dropDatabase();
  await mongo.db(database).collection<RawRow>("rocketchat_room").insertMany([
    { _id: "R1", t: "c", name: "channel-a" },
    { _id: "R2", t: "p", name: "group-b" },
  ]);
  await mongo.db(database).collection<RawRow>("rocketchat_message").insertMany([
    { _id: "M1", rid: "R1", msg: "message one", ts: new Date(), u: { _id: "U1", username: "a" } },
    { _id: "M2", rid: "R1", msg: "message two", ts: new Date(), u: { _id: "U1", username: "a" } },
    { _id: "M3", rid: "R2", msg: "message three", ts: new Date(), u: { _id: "U2", username: "b" } },
  ]);
  const version = await nextIndexVersion(os, alias);
  const index = await createTrackedIndex(os, created, { alias, version, lang: "de" });
  await runBackfill({ mongo, os, settings: settings(), index });
  return { index, store: new MemoryStore() };
}

describe.skipIf(!ready)("Reconcile between MongoDB and OpenSearch", () => {
  it("reindexes a room whose document is missing from the index", async () => {
    const { index, store } = await prepare();
    await os.delete({ index, id: "M2", refresh: true });

    const result = await runReconcile({ mongo, os, settings: settings(), index, store });

    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]).toMatchObject({ rid: "R1", mongo: 2, index: 1, action: "reindexed" });
    const restored = await os.get({ index, id: "M2" });
    expect((restored.body as { _source: { msg: string } })._source.msg).toBe("message two");
    expect(store.get("reconcile.lastRunAt")).toBeTypeOf("string");
  }, 30_000);

  it("keeps a file's content while reindexing (K-043)", async () => {
    const { index, store } = await prepare();
    // The content exists only in the index; the message in MongoDB does not
    // know it.
    await os.update({
      index,
      id: "M2",
      body: {
        doc: {
          file_text: "Revenue rose by eight percent.",
          file_text_preview: "Revenue rose",
          // Derived from the file text (K-071): after reindexing it must still
          // be there, otherwise the reconcile would lose the code search.
          file_code_tokens: "<?php echo 1;",
        },
      },
      refresh: true,
    });
    // Make the count of R1 differ so that the room is rebuilt.
    await os.delete({ index, id: "M1", refresh: true });

    const result = await runReconcile({ mongo, os, settings: settings(), index, store });

    expect(result.reports).toContainEqual({ rid: "R1", mongo: 2, index: 1, action: "reindexed" });
    const kept = await os.get({ index, id: "M2" });
    const source = (kept.body as { _source: { file_text?: string; msg?: string; file_code_tokens?: string } })._source;
    expect(source.file_text).toBe("Revenue rose by eight percent.");
    expect(source.file_code_tokens).toBe("<?php echo 1;");
    expect(source.msg).toBe("message two");
  }, 30_000);

  it("keeps the file id while reindexing (K-090)", async () => {
    // file_id is derived from the message (message.file._id) and therefore
    // written along on a rebuild. The test pins that down: if the field were
    // ever written into the index only afterwards, the reconcile would lose it
    // silently — and the image preview would disappear without an error message.
    const { index, store } = await prepare();
    await mongo
      .db(database)
      .collection<RawRow>("rocketchat_message")
      .updateOne({ _id: "M2" }, { $set: { file: { _id: "F9", name: "photo.png", type: "image/png" } } });
    await os.delete({ index, id: "M1", refresh: true });

    const result = await runReconcile({ mongo, os, settings: settings(), index, store });

    expect(result.reports).toContainEqual({ rid: "R1", mongo: 2, index: 1, action: "reindexed" });
    const kept = await os.get({ index, id: "M2" });
    const source = (kept.body as { _source: { file_id?: string } })._source;
    expect(source.file_id).toBe("F9");
  }, 30_000);

  it("reports a tie without deviations", async () => {
    const { index, store } = await prepare();
    const result = await runReconcile({ mongo, os, settings: settings(), index, store });
    expect(result.reports).toEqual([]);
  }, 30_000);

  it("removes documents from a room that may no longer be indexed", async () => {
    const { index, store } = await prepare();
    // Plan section 5: encrypted rooms are always excluded. If a room is
    // encrypted afterwards, its hits must not stay.
    await mongo.db(database).collection<RawRow>("rocketchat_room").updateOne({ _id: "R2" }, { $set: { encrypted: true } });

    const result = await runReconcile({ mongo, os, settings: settings(), index, store });

    expect(result.reports).toContainEqual({ rid: "R2", mongo: 0, index: 1, action: "pruned" });
    const remaining = await os.count({ index });
    expect((remaining.body as { count: number }).count).toBe(2);
  }, 30_000);

  it("removes documents of a room whose messages all fell out of the filter", async () => {
    // The room still exists and is still allowed, but has no indexable message
    // left. Through the room list alone it would not be findable; the Mongo
    // count is what decides.
    const { index, store } = await prepare();
    await mongo.db(database)
      .collection<RawRow>("rocketchat_message")
      .updateOne({ _id: "M3" }, { $set: { _hidden: true } });

    const result = await runReconcile({ mongo, os, settings: settings(), index, store });

    expect(result.reports).toContainEqual({ rid: "R2", mongo: 0, index: 1, action: "pruned" });
    expect(await os.get({ index, id: "M3" }).then(() => "present").catch(() => "gone")).toBe("gone");
  }, 30_000);
});
