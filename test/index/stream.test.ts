// SPDX-License-Identifier: AGPL-3.0-only

import { MongoClient, ObjectId } from "mongodb";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { aliasHolders, swapAlias } from "../../src/index/alias.ts";
import { runBackfill } from "../../src/index/backfill.ts";
import { buildLockName, claimBuild } from "../../src/index/build.ts";
import { nextIndexVersion } from "../../src/index/mapping.ts";
import { startStream, holderOverBuild, type StreamHandle } from "../../src/index/stream.ts";
import { loadSettings } from "../../src/config/settings.ts";
import { MemoryStore, type SettingsStore } from "../../src/config/store.ts";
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
  waitFor,
} from "../support/integration.ts";

const os = openSearchClient();
const mongo = new MongoClient(mongoUrl);
const osReady = await openSearchReady(os);
const mongoIsReady = await mongoReady(mongo);
const ready = osReady && mongoIsReady;

const alias = uniqueName("rcsearch-it-stream");
const database = uniqueDatabase();
const created: string[] = [];
const handles: StreamHandle[] = [];

afterAll(async () => {
  for (const handle of handles) await handle.close().catch(() => undefined);
  if (ready) {
    await dropIndices(os, created);
    await mongo.db(database).dropDatabase();
  }
  await os.close();
  await mongo.close();
});

// Every test closes its own streams: a stream from an earlier test would
// otherwise keep watching the same database and trigger a rebuild on the next
// dropDatabase, which competes with the next test for index names.
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close().catch(() => undefined);
});

function settings() {
  return loadSettings({ RCSEARCH_MONGO_DB: database, RCSEARCH_INDEX_ALIAS: alias }, new MemoryStore());
}

/** Fresh database, fresh index, alias pointing at it, one room exists. */
async function prepare(): Promise<{ store: SettingsStore; index: string }> {
  await mongo.db(database).dropDatabase();
  const version = await nextIndexVersion(os, alias);
  const index = await createTrackedIndex(os, created, { alias, version, lang: "de" });
  await swapAlias(os, alias, index);
  await mongo.db(database).collection<RawRow>("rocketchat_room").insertOne({ _id: "R1", t: "c", name: "channel-a" });
  return { store: new MemoryStore(), index };
}

function message(overrides: Record<string, unknown> = {}): RawRow {
  return {
    _id: new ObjectId().toHexString(),
    rid: "R1",
    msg: "The invoice is paid",
    ts: new Date(),
    u: { _id: "U1", username: "testuser" },
    ...overrides,
  };
}

async function start(
  store: SettingsStore,
  rebuild?: () => Promise<string>,
  report?: (message: string) => void,
  waitForLive = true,
): Promise<StreamHandle> {
  const handle = await startStream({
    mongo,
    os,
    settings: settings(),
    store,
    rebuild,
    ...(report === undefined ? {} : { report: (message: string) => report(message) }),
    onChange: (event) => {
      if (process.env.MRS_DEBUG_STREAM) process.stderr.write(`  EVENT ${JSON.stringify(event)}\n`);
    },
  });
  handles.push(handle);
  // An event before the stream is open is not seen by the indexer; almost all
  // tests write right after start. They therefore wait until it is attached.
  if (waitForLive) await handle.live;
  return handle;
}

/** Aborts the wait as soon as the stream has reported an error. */
function untilIndexed(handle: StreamHandle, probe: () => Promise<boolean>): Promise<boolean> {
  return waitFor("the event in the index", async () => {
    const error = handle.lastError();
    if (error) throw error;
    return (await probe()) ? true : undefined;
  });
}

async function documentAt(index: string, id: string): Promise<Record<string, unknown> | undefined> {
  try {
    const response = await os.get({ index, id });
    return response.body._source as Record<string, unknown>;
  } catch (error) {
    if ((error as { meta?: { statusCode?: number } }).meta?.statusCode === 404) return undefined;
    throw error;
  }
}

async function phraseHits(index: string, text: string): Promise<number> {
  const response = await os.search({ index, body: { query: { match_phrase: { "msg.exact": text } } } });
  return (response.body as { hits: { total: { value: number } } }).hits.total.value;
}

describe.skipIf(!ready)("Initial fill and change stream (Task 2.3)", () => {
  it("an insert shows up in the index", async () => {
    const { store, index } = await prepare();
    await start(store);
    const doc = message();
    await mongo.db(database).collection<RawRow>("rocketchat_message").insertOne(doc);

    const indexed = await waitFor("the inserted message", () => documentAt(index, doc._id as string));
    expect(indexed.msg).toBe("The invoice is paid");
    expect(indexed.room_name).toBe("channel-a");
    expect(indexed.rid).toBe("R1");
    // After the first event the resume token sits in the store.
    expect(store.get("stream.resumeToken")).toBeTypeOf("string");
  }, 30_000);

  it("an edit replaces the text, the old one is no longer findable", async () => {
    const { store, index } = await prepare();
    await start(store);
    const collection = mongo.db(database).collection<RawRow>("rocketchat_message");
    const doc = message({ msg: "old draft" });
    await collection.insertOne(doc);
    await waitFor("the first state", () => documentAt(index, doc._id as string));

    await collection.updateOne({ _id: doc._id }, { $set: { msg: "approved version", editedAt: new Date() } });
    const edited = await waitFor(
      "the edited state",
      async () => {
        const current = await documentAt(index, doc._id as string);
        return current?.msg === "approved version" ? current : undefined;
      },
    );
    expect(edited.msg).toBe("approved version");
    expect(edited.edited_at).toBeDefined();
    // Plan review focus: after the edit the old text must no longer be
    // findable.
    expect(await phraseHits(index, "old draft")).toBe(0);
  }, 30_000);

  it("a delete removes the document", async () => {
    const { store, index } = await prepare();
    await start(store);
    const collection = mongo.db(database).collection<RawRow>("rocketchat_message");
    const doc = message();
    await collection.insertOne(doc);
    await waitFor("the inserted message", () => documentAt(index, doc._id as string));

    await collection.deleteOne({ _id: doc._id });
    await waitFor("the delete in the index", async () => ((await documentAt(index, doc._id as string)) === undefined ? true : undefined));
    expect(await documentAt(index, doc._id as string)).toBeUndefined();
  }, 30_000);

  it("a room rename updates room_name", async () => {
    const { store, index } = await prepare();
    const handle = await start(store);
    const doc = message();
    await mongo.db(database).collection<RawRow>("rocketchat_message").insertOne(doc);
    await waitFor("the inserted message", () => documentAt(index, doc._id as string));

    await mongo.db(database).collection<RawRow>("rocketchat_room").updateOne({ _id: "R1" }, { $set: { name: "channel-b" } });
    const renamed = await untilIndexed(
      handle,
      async () => (await documentAt(index, doc._id as string))?.room_name === "channel-b",
    );
    expect(renamed).toBe(true);
    expect((await documentAt(index, doc._id as string))?.room_name).toBe("channel-b");
  }, 30_000);

  it("a restart continues from the stored token", async () => {
    const { store, index } = await prepare();
    const collection = mongo.db(database).collection<RawRow>("rocketchat_message");
    const first = message({ msg: "before the restart" });
    const firstHandle = await start(store);
    await collection.insertOne(first);
    await waitFor("the first message", () => documentAt(index, first._id as string));

    await firstHandle.close();

    // This message comes into being while the indexer is down. Without the
    // resume token it would be missing; exactly this case occurs on every
    // restart.
    const second = message({ msg: "during the pause" });
    await collection.insertOne(second);

    const secondHandle = await start(store);
    await waitFor("the message from the pause", () => documentAt(index, second._id as string));
    expect((await documentAt(index, second._id as string))?.msg).toBe("during the pause");
    expect(secondHandle.lastError()).toBeUndefined();
  }, 30_000);

  it("a room rename is recognized even without a previously seen message", async () => {
    // Cold start: the stream has never seen the room. If it read the room
    // freshly from MongoDB on the event, the new name would already be there
    // and the rename would go unnoticed.
    const { store, index } = await prepare();
    const doc = message({ msg: "before the rename" });
    await mongo.db(database).collection<RawRow>("rocketchat_message").insertOne(doc);
    await runBackfill({ mongo, os, settings: settings(), index });

    const handle = await start(store);
    await mongo.db(database).collection<RawRow>("rocketchat_room").updateOne({ _id: "R1" }, { $set: { name: "channel-c" } });
    await untilIndexed(handle, async () => (await documentAt(index, doc._id as string))?.room_name === "channel-c");
    expect((await documentAt(index, doc._id as string))?.room_name).toBe("channel-c");
  }, 30_000);

  it("a room topic change updates room_topic in all messages (K-047)", async () => {
    const { store, index } = await prepare();
    const handle = await start(store);
    const doc = message();
    await mongo.db(database).collection<RawRow>("rocketchat_message").insertOne(doc);
    await waitFor("the inserted message", () => documentAt(index, doc._id as string));

    await mongo
      .db(database)
      .collection<RawRow>("rocketchat_room")
      .updateOne({ _id: "R1" }, { $set: { topic: "Invoice review Q4" } });
    await untilIndexed(handle, async () => (await documentAt(index, doc._id as string))?.room_topic === "Invoice review Q4");
    expect((await documentAt(index, doc._id as string))?.room_topic).toBe("Invoice review Q4");
  }, 30_000);

  it("a room description change updates room_description (K-047)", async () => {
    const { store, index } = await prepare();
    const handle = await start(store);
    const doc = message();
    await mongo.db(database).collection<RawRow>("rocketchat_message").insertOne(doc);
    await waitFor("the inserted message", () => documentAt(index, doc._id as string));

    await mongo
      .db(database)
      .collection<RawRow>("rocketchat_room")
      .updateOne({ _id: "R1" }, { $set: { description: "Everything about the card sample" } });
    await untilIndexed(
      handle,
      async () => (await documentAt(index, doc._id as string))?.room_description === "Everything about the card sample",
    );
    expect((await documentAt(index, doc._id as string))?.room_description).toBe("Everything about the card sample");
  }, 30_000);

  it("a deleted room topic disappears from the messages (K-047)", async () => {
    // Without this branch an old topic would stay and keep matching.
    const { store, index } = await prepare();
    await mongo.db(database).collection<RawRow>("rocketchat_room").updateOne({ _id: "R1" }, { $set: { topic: "old topic" } });
    const doc = message();
    const handle = await start(store);
    await mongo.db(database).collection<RawRow>("rocketchat_message").insertOne(doc);
    await waitFor("the inserted message", () => documentAt(index, doc._id as string));
    expect((await documentAt(index, doc._id as string))?.room_topic).toBe("old topic");

    await mongo.db(database).collection<RawRow>("rocketchat_room").updateOne({ _id: "R1" }, { $unset: { topic: "" } });
    await untilIndexed(handle, async () => {
      const current = await documentAt(index, doc._id as string);
      return current !== undefined && !("room_topic" in current);
    });
    expect("room_topic" in ((await documentAt(index, doc._id as string)) ?? {})).toBe(false);
  }, 30_000);

  it("what is written during the rebuild is not missing afterwards", async () => {
    const { store } = await prepare();
    const duringRebuild = message({ msg: "during the rebuild" });
    store.set("stream.resumeToken", JSON.stringify({ _data: "invalid" }));

    let rebuiltIndex = "";
    const rebuild = async (): Promise<string> => {
      const version = await nextIndexVersion(os, alias);
      const next = await createTrackedIndex(os, created, { alias, version, lang: "de" });
      await runBackfill({ mongo, os, settings: settings(), index: next });
      // Write exactly in the window between fill and switch-over.
      await mongo.db(database).collection<RawRow>("rocketchat_message").insertOne(duringRebuild);
      await swapAlias(os, alias, next);
      rebuiltIndex = next;
      return next;
    };

    const handle = await start(store, rebuild);
    await waitFor("the rebuild", async () => (rebuiltIndex.length > 0 ? true : undefined));
    // startAtOperationTime catches up on the event even though it came into
    // being before the new stream was opened.
    await untilIndexed(handle, async () => (await documentAt(rebuiltIndex, duringRebuild._id as string)) !== undefined);
    expect((await documentAt(rebuiltIndex, duringRebuild._id as string))?.msg).toBe("during the rebuild");
  }, 30_000);

  it("an invalid token triggers a rebuild with the alias switch-over", async () => {
    const { store } = await prepare();
    // A token the oplog does not know: the driver or the server answers with a
    // resume error, and the indexer must not get stuck.
    store.set("stream.resumeToken", JSON.stringify({ _data: "invalid" }));

    let rebuilds = 0;
    let rebuiltIndex = "";
    const rebuild = async (): Promise<string> => {
      rebuilds += 1;
      const version = await nextIndexVersion(os, alias);
      const next = await createTrackedIndex(os, created, { alias, version, lang: "de" });
      await swapAlias(os, alias, next);
      rebuiltIndex = next;
      return next;
    };

    await start(store, rebuild);
    await waitFor("the rebuild", async () => (rebuiltIndex.length > 0 ? true : undefined));

    expect(rebuilds).toBe(1);
    expect(await aliasHolders(os, alias)).toEqual([rebuiltIndex]);
    // After the rebuild the stream keeps running on the new index.
    const doc = message({ msg: "after the rebuild" });
    await mongo.db(database).collection<RawRow>("rocketchat_message").insertOne(doc);
    await waitFor("the message in the new index", () => documentAt(rebuiltIndex, doc._id as string));
  }, 30_000);

  it("a corrupted token triggers the rebuild as well", async () => {
    const { store } = await prepare();
    store.set("stream.resumeToken", "no-json");

    let rebuilds = 0;
    const rebuild = async (): Promise<string> => {
      rebuilds += 1;
      const version = await nextIndexVersion(os, alias);
      const next = await createTrackedIndex(os, created, { alias, version, lang: "de" });
      await swapAlias(os, alias, next);
      return next;
    };
    const handle = await start(store, rebuild);
    await waitFor("the rebuild after the corrupted token", async () => (rebuilds > 0 ? true : undefined));
    expect(handle.lastError()).toBeUndefined();
  }, 30_000);

  it("the initial fill takes over only visible messages", async () => {
    await mongo.db(database).dropDatabase();
    await mongo.db(database).collection<RawRow>("rocketchat_room").insertOne({ _id: "R1", t: "c", name: "channel-a" });
    const collection = mongo.db(database).collection<RawRow>("rocketchat_message");
    await collection.insertMany([
      message({ _id: "visible", msg: "visible message" }),
      message({ _id: "system", msg: "system message", t: "uj" }),
      message({ _id: "edited", msg: "edit state", _hidden: true }),
    ]);

    const version = await nextIndexVersion(os, alias);
    const index = await createTrackedIndex(os, created, { alias, version, lang: "de" });
    const stats = await runBackfill({ mongo, os, settings: settings(), index });

    expect(stats.indexed).toBe(1);
    // The filter already applies in the query: system message and edit state
    // are not even read. Only what the transform discards (for instance a
    // missing room) counts as skipped.
    expect(stats.read).toBe(1);
    expect(stats.skipped).toBe(0);
    await os.indices.refresh({ index });
    const count = (await os.count({ index })).body as { count: number };
    expect(count.count).toBe(1);
  }, 30_000);
});

/**
 * K-100: the indexer builds the first index itself. For that the tests create
 * a state without an alias — `prepare()` would set the alias already and thus
 * skip exactly the case at issue.
 */
async function messagesWithoutIndex(ids: string[]): Promise<void> {
  await mongo.db(database).dropDatabase();
  await mongo.db(database).collection<RawRow>("rocketchat_room").insertOne({ _id: "R1", t: "c", name: "channel-a" });
  await mongo.db(database)
    .collection<RawRow>("rocketchat_message")
    .insertMany(ids.map((id) => message({ _id: id, msg: `message ${id}` })));
  await dropEverythingUnderAlias();
}

/** The automatic build creates indices and the lock: no tracker knows them. */
async function dropEverythingUnderAlias(): Promise<void> {
  let names: string[] = [];
  try {
    const response = await os.indices.get({ index: `${alias}-*` });
    names = Object.keys(response.body as Record<string, unknown>);
  } catch {
    return;
  }
  const safe = names.filter((name) => /^[a-z0-9][a-z0-9-]*$/.test(name));
  if (safe.length === 0) return;
  await os.indices.delete({ index: safe.join(","), ignore_unavailable: true }, { ignore: [404] });
}

async function documentsIn(index: string): Promise<number> {
  await os.indices.refresh({ index });
  const count = (await os.count({ index })).body as { count: number };
  return count.count;
}

describe.skipIf(!ready)("First index without an alias (K-100)", () => {
  afterEach(dropEverythingUnderAlias);

  it("builds the first index itself and streams afterwards", async () => {
    await messagesWithoutIndex(["one", "two"]);
    const reports: string[] = [];

    const handle = await start(new MemoryStore(), undefined, (line) => reports.push(line));
    const [built] = await waitFor("the self-built alias", async () => {
      const error = handle.lastError();
      if (error) throw error;
      const holders = await aliasHolders(os, alias);
      return holders.length > 0 ? holders : undefined;
    }, 20_000);

    expect(built).toMatch(new RegExp(`^${alias}-v\\d+$`));
    expect(await documentsIn(built!)).toBe(2);
    expect(reports.some((line) => line.includes("First index"))).toBe(true);

    // The stream continues on the self-built index.
    const later = message({ msg: "after the build" });
    await mongo.db(database).collection<RawRow>("rocketchat_message").insertOne(later);
    await untilIndexed(handle, async () => (await documentAt(built!, later._id as string)) !== undefined);
  }, 40_000);

  it("a second start does not build again", async () => {
    await messagesWithoutIndex(["one"]);
    const first = await start(new MemoryStore());
    const [index] = await waitFor("the first build", async () => {
      const error = first.lastError();
      if (error) throw error;
      const holders = await aliasHolders(os, alias);
      return holders.length > 0 ? holders : undefined;
    }, 20_000);
    const before = await os.indices.get({ index: `${alias}-v*` });
    const countBefore = await documentsIn(index!);

    await start(new MemoryStore());
    await new Promise((resolve) => setTimeout(resolve, 1_500));

    expect(await aliasHolders(os, alias)).toEqual([index]);
    expect(Object.keys(before.body as Record<string, unknown>).sort()).toEqual(
      Object.keys((await os.indices.get({ index: `${alias}-v*` })).body as Record<string, unknown>).sort(),
    );
    expect(await documentsIn(index!)).toBe(countBefore);
  }, 40_000);

  it("waits while another process builds, then streams its index", async () => {
    await messagesWithoutIndex(["one"]);
    // Another run holds the lock and creates its index.
    const lease = await claimBuild(os, alias);
    expect(lease).not.toBeNull();
    const otherIndex = await createTrackedIndex(os, created, {
      alias,
      version: await nextIndexVersion(os, alias),
      lang: "de",
    });

    const reports: string[] = [];
    // Do not wait for the stream: it opens only once the other build is done —
    // and that is exactly what this test checks.
    const handle = await start(new MemoryStore(), undefined, (line) => reports.push(line), false);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    // No second build: the alias stays empty while the other one builds.
    expect(await aliasHolders(os, alias)).toEqual([]);

    await swapAlias(os, alias, otherIndex);
    await lease!.release();
    await handle.live;

    const later = message({ msg: "foreign build" });
    await mongo.db(database).collection<RawRow>("rocketchat_message").insertOne(later);
    await untilIndexed(handle, async () => (await documentAt(otherIndex, later._id as string)) !== undefined);
    expect(reports.some((line) => line.includes("Another process"))).toBe(true);
  }, 40_000);

  it("a stale lock does not hold up the first build", async () => {
    await messagesWithoutIndex(["one"]);
    const stale = new Date(Date.now() - 6 * 60_000).toISOString();
    await os.index({
      index: buildLockName(alias),
      id: "current",
      body: {
        owner: "crashed:1",
        stage: "backfill",
        index: "",
        indexed: 0,
        total: 0,
        startedAt: stale,
        heartbeatAt: stale,
      },
    });

    const handle = await start(new MemoryStore());
    const [built] = await waitFor("the build despite the stale lock", async () => {
      const error = handle.lastError();
      if (error) throw error;
      const holders = await aliasHolders(os, alias);
      return holders.length > 0 ? holders : undefined;
    }, 20_000);

    expect(await documentsIn(built!)).toBe(1);
  }, 40_000);
});

describe("a finished build of another process takes precedence (K-100)", () => {
  it("leaves an existing alias holder in place instead of falling back to its own state", () => {
    // A manually started rebuild finished first: its index is the newer one.
    // Re-pointing would throw the search back onto an older state.
    expect(holderOverBuild("rcsearch-messages-v2", "rcsearch-messages-v1")).toBe("rcsearch-messages-v2");
    expect(holderOverBuild(undefined, "rcsearch-messages-v1")).toBeUndefined();
    expect(holderOverBuild("rcsearch-messages-v1", "rcsearch-messages-v1")).toBeUndefined();
  });
});
