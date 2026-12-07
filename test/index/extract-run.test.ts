// SPDX-License-Identifier: AGPL-3.0-only

/**
 * File content in the index (K-043): the backfill over all files and the path
 * through the change stream. Against the running environment (MongoDB with
 * GridFS, OpenSearch); the extractor is a local HTTP service in the test so
 * that no external network is needed.
 */

import { createServer, type Server } from "node:http";
import { GridFSBucket, MongoClient, ObjectId } from "mongodb";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { aliasHolders, swapAlias } from "../../src/index/alias.ts";
import { runExtraction } from "../../src/index/extract-run.ts";
import { nextIndexVersion } from "../../src/index/mapping.ts";
import { startStream, type StreamHandle } from "../../src/index/stream.ts";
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

const alias = uniqueName("rcsearch-it-filetext");
const database = uniqueDatabase();
const created: string[] = [];
const handles: StreamHandle[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close().catch(() => undefined);
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
});

afterAll(async () => {
  if (ready) {
    await dropIndices(os, created);
    await mongo.db(database).dropDatabase();
  }
  await os.close();
  await mongo.close();
});

/**
 * Extractor stand-in: accepts multipart and answers with the text the test
 * dictates. The request is recorded (language, filename).
 */
async function extractor(text: string, status = 200): Promise<{ url: string; seen: Array<Record<string, unknown>> }> {
  const seen: Array<Record<string, unknown>> = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const config = /name="config"\r?\n\r?\n(.+?)\r?\n/.exec(body)?.[1];
      const filename = /filename="([^"]+)"/.exec(body)?.[1];
      seen.push({ url: request.url, config, filename, method: request.method });
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(status === 200 ? [{ content: text }] : { error: "broken" }));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return { url: `http://127.0.0.1:${port}`, seen };
}

function settings(extractUrl: string) {
  return loadSettings(
    {
      RCSEARCH_MONGO_DB: database,
      RCSEARCH_INDEX_ALIAS: alias,
      RCSEARCH_INDEX_EXTRACT_URL: extractUrl,
    },
    new MemoryStore(),
  );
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

/** Creates an upload in GridFS and returns its id. */
async function upload(name: string, bytes: Buffer, store = "GridFS:Uploads"): Promise<string> {
  const db = mongo.db(database);
  // Rocket.Chat hands out string ids (not ObjectId), also for GridFS files.
  const id = new ObjectId().toHexString();
  if (store === "GridFS:Uploads") {
    const bucket = new GridFSBucket(db, { bucketName: "rocketchat_uploads" });
    await new Promise<void>((resolve, reject) => {
      const stream = bucket.openUploadStreamWithId(id as unknown as ObjectId, name);
      stream.on("error", reject);
      stream.on("finish", () => resolve());
      stream.end(bytes);
    });
  }
  await db.collection<{ _id: string }>("rocketchat_uploads").insertOne({
    _id: id,
    name,
    type: "application/pdf",
    size: bytes.length,
    store,
  } as { _id: string });
  return id;
}

function message(fileId: string, overrides: Record<string, unknown> = {}): RawRow {
  return {
    _id: new ObjectId().toHexString(),
    rid: "R1",
    msg: "The invoice is attached",
    ts: new Date(),
    u: { _id: "U1", username: "testuser" },
    file: { _id: fileId, name: "invoice.pdf", type: "application/pdf" },
    ...overrides,
  };
}

/**
 * Creates the message in MongoDB and writes it into the index. The backfill
 * takes the file ids from the database, not from the index: only `has_file` is
 * stored there.
 */
async function indexMessage(index: string, doc: RawRow): Promise<void> {
  await mongo.db(database).collection<RawRow>("rocketchat_message").insertOne(doc);
  await os.index({
    index,
    id: doc._id as string,
    body: { id: doc._id, rid: doc.rid, has_file: true, msg: doc.msg },
    refresh: true,
  });
}

async function documentAt(index: string, id: string): Promise<Record<string, unknown> | undefined> {  try {
    const response = await os.get({ index, id });
    return response.body._source as Record<string, unknown>;
  } catch (error) {
    if ((error as { meta?: { statusCode?: number } }).meta?.statusCode === 404) return undefined;
    throw error;
  }
}

describe.skipIf(!ready)("File content in the index (K-043)", () => {
  it("carries the content along as file_text during the backfill", async () => {
    const { index } = await prepare();
    const fileId = await upload("invoice.pdf", Buffer.from("arbitrary bytes"));
    const doc = message(fileId);
    await indexMessage(index, doc);
    const fake = await extractor("Revenue rose by eight percent.");

    const stats = await runExtraction({ mongo, os, settings: settings(fake.url), index });

    expect(stats).toMatchObject({ candidates: 1, updated: 1, extracted: 1, language: "deu+eng" });
    expect((await documentAt(index, doc._id as string))?.file_text).toBe("Revenue rose by eight percent.");
    // The filename goes along, the language sits in the config block.
    expect(fake.seen[0]?.filename).toBe("invoice.pdf");
    expect(JSON.parse(String(fake.seen[0]?.config))).toEqual({ ocr: { language: "deu+eng" } });
  });

  it("skips files above the size limit and files outside GridFS", async () => {
    const { index } = await prepare();
    const big = await upload("large.pdf", Buffer.alloc(8));
    await mongo.db(database).collection("rocketchat_uploads").updateOne({ _id: big } as never, { $set: { size: 21 * 1024 * 1024 } });
    const remote = await upload("remote.pdf", Buffer.alloc(8), "S3:Uploads");
    for (const fileId of [big, remote]) {
      await indexMessage(index, message(fileId));
    }
    const fake = await extractor("whatever");

    const stats = await runExtraction({ mongo, os, settings: settings(fake.url), index });

    expect(stats).toMatchObject({ candidates: 2, updated: 0, tooLarge: 1, notInGridfs: 1 });
    expect(fake.seen).toHaveLength(0);
  });

  it("omits the content when the extractor fails", async () => {
    const { index } = await prepare();
    const fileId = await upload("invoice.pdf", Buffer.from("arbitrary bytes"));
    const doc = message(fileId);
    await indexMessage(index, doc);
    const fake = await extractor("whatever", 500);

    const stats = await runExtraction({ mongo, os, settings: settings(fake.url), index });

    expect(stats).toMatchObject({ candidates: 1, updated: 0, failed: 1 });
    const stored = await documentAt(index, doc._id as string);
    expect(stored?.file_text).toBeUndefined();
    // The hit via the message text stays untouched.
    expect(stored?.msg).toBe("The invoice is attached");
    expect(stored?.has_file).toBe(true);
  });

  it("notes messages without content and finds nothing on the second run", async () => {
    const { index } = await prepare();
    // Two permanent reasons: file too large, no storage. The first run
    // processes them, the second no longer sees them as candidates.
    const big = await upload("large.pdf", Buffer.alloc(8));
    await mongo.db(database).collection("rocketchat_uploads").updateOne({ _id: big } as never, { $set: { size: 21 * 1024 * 1024 } });
    await indexMessage(index, message(big));
    const fake = await extractor("whatever");

    const first = await runExtraction({ mongo, os, settings: settings(fake.url), index });
    expect(first).toMatchObject({ candidates: 1, updated: 0, tooLarge: 1, marked: 1 });

    const second = await runExtraction({ mongo, os, settings: settings(fake.url), index });
    expect(second).toMatchObject({ candidates: 0, updated: 0, marked: 0 });
  });

  it("enters the content already on the event in the change stream", async () => {
    const { store, index } = await prepare();
    const fake = await extractor("Revenue rose by eight percent.");
    const handle = await startStream({
      mongo,
      os,
      settings: settings(fake.url),
      store,
      report: () => undefined,
    });
    handles.push(handle);

    const fileId = await upload("invoice.pdf", Buffer.from("arbitrary bytes"));
    const doc = message(fileId);
    await mongo.db(database).collection<RawRow>("rocketchat_message").insertOne(doc);

    const indexed = await waitFor("the file content", () => documentAt(index, doc._id as string));
    const withText = await waitFor("file_text", async () => {
      const stored = await documentAt(index, doc._id as string);
      return stored?.file_text === "Revenue rose by eight percent." ? stored : undefined;
    });
    expect(withText.file_text).toBe("Revenue rose by eight percent.");
    expect(indexed.has_file).toBe(true);

    // An edit of the same message does not lose the content: the cache holds
    // it, and the text is written again.
    await mongo
      .db(database)
      .collection<RawRow>("rocketchat_message")
      .updateOne({ _id: doc._id }, { $set: { msg: "The invoice is attached (edited)" } });
    const edited = await waitFor("the edited message", async () => {
      const stored = await documentAt(index, doc._id as string);
      return stored?.msg === "The invoice is attached (edited)" ? stored : undefined;
    });
    expect(edited.file_text).toBe("Revenue rose by eight percent.");
  });

  it("writes no content without an extractor address", async () => {
    const { store, index } = await prepare();
    const handle = await startStream({ mongo, os, settings: settings(""), store, report: () => undefined });
    handles.push(handle);

    const fileId = await upload("invoice.pdf", Buffer.from("arbitrary bytes"));
    const doc = message(fileId);
    await mongo.db(database).collection<RawRow>("rocketchat_message").insertOne(doc);

    const stored = await waitFor("the message without extraction", async () => {
      const found = await documentAt(index, doc._id as string);
      return found?.has_file === true ? found : undefined;
    });
    expect(stored.file_text).toBeUndefined();
  });
});
