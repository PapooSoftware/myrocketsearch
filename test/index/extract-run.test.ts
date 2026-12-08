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
 * dictates — or with a ready-made answer body (a refusal envelope). The request
 * is recorded (language, filename).
 */
async function extractor(
  text: string | Record<string, unknown>,
  status = 200,
): Promise<{ url: string; seen: Array<Record<string, unknown>> }> {
  const seen: Array<Record<string, unknown>> = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const config = /name="config"\r?\n\r?\n(.+?)\r?\n/.exec(body)?.[1];
      const filename = /filename="([^"]+)"/.exec(body)?.[1];
      const type = /Content-Type: ([^\r\n]+)/i.exec(body)?.[1];
      seen.push({ url: request.url, config, filename, type, method: request.method });
      response.writeHead(status, { "content-type": "application/json" });
      const answer = typeof text === "string" ? [{ content: text }] : text;
      response.end(JSON.stringify(status === 200 ? answer : { error: "broken" }));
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
 * Client whose `update` answers a 429 for the given calls (counted from 1) and
 * then works normally. Wraps the real client, so the run really writes.
 */
function flakyClient(client: typeof os, failingCalls: number[]): { client: typeof os; calls: number } {
  const failing = new Set(failingCalls);
  const state = { calls: 0 };
  const proxy = new Proxy(client, {
    get(target, property, receiver) {
      if (property === "update") {
        return async (params: unknown, options?: unknown) => {
          state.calls += 1;
          if (failing.has(state.calls)) {
            throw Object.assign(new Error("Response Error (429)"), {
              name: "ResponseError",
              meta: { statusCode: 429, body: { error: { type: "circuit_breaking_exception" } } },
            });
          }
          return target.update(params as never, options as never);
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return {
    client: proxy as unknown as typeof os,
    get calls(): number {
      return state.calls;
    },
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

  it("marks a refused file once and does not send it again", async () => {
    const { index } = await prepare();
    const fileId = await upload("notes.txt", Buffer.from("plain text"));
    const doc = message(fileId, { file: { _id: fileId, name: "notes.txt", type: "application/force-download" } });
    await indexMessage(index, doc);
    const fake = await extractor({
      results: [],
      errors: [{ index: 0, code: 1010, error_type: "unsupported_format", source: "notes.txt", message: "refused" }],
      summary: { inputs: 1, results: 0, errors: 1 },
    });

    const first = await runExtraction({ mongo, os, settings: settings(fake.url), index });
    expect(first).toMatchObject({ candidates: 1, updated: 0, marked: 1, unsupportedFormat: 1, failed: 0 });
    // The claimed type was replaced by one the extractor reads.
    expect(fake.seen[0]?.type).toBe("text/plain");

    const second = await runExtraction({ mongo, os, settings: settings(fake.url), index });
    expect(second).toMatchObject({ candidates: 0, marked: 0 });
    // One upload in total: a verdict is not repeated.
    expect(fake.seen).toHaveLength(1);
  });

  it("survives an OpenSearch 429 while writing the content", async () => {
    const { index } = await prepare();
    const fileId = await upload("invoice.pdf", Buffer.from("arbitrary bytes"));
    const doc = message(fileId);
    await indexMessage(index, doc);
    const fake = await extractor("Revenue rose by eight percent.");

    // The circuit breaker answers twice, then the node takes the write.
    const flaky = flakyClient(os, [1, 2]);
    const stats = await runExtraction({
      mongo,
      os: flaky.client,
      settings: settings(fake.url),
      index,
      retrySleep: async () => undefined,
    });

    expect(stats).toMatchObject({ candidates: 1, updated: 1, failed: 0 });
    expect(flaky.calls).toBe(3);
    expect((await documentAt(index, doc._id as string))?.file_text).toBe("Revenue rose by eight percent.");
  });

  it("reports a message as not written when the 429 never passes, and goes on", async () => {
    const { index } = await prepare();
    const first = message(await upload("a.pdf", Buffer.from("bytes")));
    const second = message(await upload("b.pdf", Buffer.from("bytes")));
    await indexMessage(index, first);
    await indexMessage(index, second);
    const fake = await extractor("Text");

    // All seven attempts of the first write answer 429; the second message's
    // write gets through. One message is reported as not written, the run goes on.
    const flaky = flakyClient(os, [1, 2, 3, 4, 5, 6, 7]);
    const stats = await runExtraction({
      mongo,
      os: flaky.client,
      settings: settings(fake.url),
      index,
      retrySleep: async () => undefined,
    });

    expect(stats.notWritten).toBe(1);
    expect(stats.failed).toBe(0);
    expect(stats.updated).toBe(1);
    expect(stats.extracted).toBe(2);
    const stored = await documentAt(index, second._id as string);
    expect(stored?.file_text).toBe("Text");
  });

  it("stops when the index refuses every write", async () => {
    const { index } = await prepare();
    for (let i = 0; i < 5; i += 1) {
      await indexMessage(index, message(await upload(`f${i}.pdf`, Buffer.from("bytes"))));
    }
    const fake = await extractor("Text");

    // Every attempt of every write answers 429: the node is not coming back, and
    // a run that spends a minute per message on it is worth stopping.
    const flaky = flakyClient(os, Array.from({ length: 35 }, (_, i) => i + 1));
    await expect(
      runExtraction({
        mongo,
        os: flaky.client,
        settings: settings(fake.url),
        index,
        retrySleep: async () => undefined,
      }),
    ).rejects.toThrow(/writes/);
  });

  it("keeps the mark 'without text' when the message is edited", async () => {
    const { store, index } = await prepare();
    const fileId = await upload("memo.pdf", Buffer.from("bytes"));
    const doc = message(fileId);
    await indexMessage(index, doc);
    const refusing = {
      results: [],
      errors: [{ index: 0, code: 1010, error_type: "unsupported_format", source: "memo.pdf", message: "" }],
      summary: { inputs: 1, results: 0, errors: 1 },
    };
    const fake = await extractor(refusing);

    const marked = await runExtraction({ mongo, os, settings: settings(fake.url), index });
    expect(marked).toMatchObject({ candidates: 1, marked: 1, unsupportedFormat: 1 });
    expect((await documentAt(index, doc._id as string))?.file_text).toBe("");

    // The live path rewrites the whole document on an edit; the mark must survive
    // it, or the next extract run uploads the refused file all over again.
    const handle = await startStream({ mongo, os, settings: settings(fake.url), store, report: () => undefined });
    handles.push(handle);
    // An event written before the change stream is open is not seen.
    await handle.live;
    await mongo
      .db(database)
      .collection<RawRow>("rocketchat_message")
      .updateOne({ _id: doc._id }, { $set: { msg: "The invoice is attached (edited)" } });
    const edited = await waitFor("the edited message", async () => {
      const stored = await documentAt(index, doc._id as string);
      return stored?.msg === "The invoice is attached (edited)" ? stored : undefined;
    });
    expect(edited.file_text).toBe("");

    const again = await runExtraction({ mongo, os, settings: settings(fake.url), index });
    expect(again).toMatchObject({ candidates: 0, marked: 0 });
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
