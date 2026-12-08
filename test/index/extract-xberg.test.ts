// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The extract run against the real extractor (the image from
 * deploy/compose.example.yml, profile `files`).
 *
 * The other tests answer like the extractor would; this one proves that the
 * types we send are actually read, and that a refusal is recognized from a real
 * answer. Synthetic files only: a .txt stored with a generic type, an .ogg and a
 * CSV beyond the cell limit.
 *
 * Without a reachable extractor the tests skip themselves with a named reason;
 * the address comes from `MRS_XBERG_URL`, default http://127.0.0.1:8123.
 */

import { GridFSBucket, MongoClient, ObjectId } from "mongodb";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { swapAlias } from "../../src/index/alias.ts";
import { runExtraction } from "../../src/index/extract-run.ts";
import { nextIndexVersion } from "../../src/index/mapping.ts";
import { loadSettings } from "../../src/config/settings.ts";
import { MemoryStore } from "../../src/config/store.ts";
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

const xbergUrl = process.env.MRS_XBERG_URL ?? "http://127.0.0.1:8123";

const os = openSearchClient();
const mongo = new MongoClient(mongoUrl);
const osReady = await openSearchReady(os);
const mongoIsReady = await mongoReady(mongo);
const xbergReady = await reachable(xbergUrl);
const ready = osReady && mongoIsReady && xbergReady;

const alias = uniqueName("rcsearch-it-xberg");
const database = uniqueDatabase();
const created: string[] = [];

async function reachable(url: string): Promise<boolean> {
  try {
    const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(3_000) });
    return response.ok;
  } catch {
    console.warn(`SKIP: the extractor at ${url} is not reachable (start it with --profile files).`);
    return false;
  }
}

afterEach(async () => {
  await mongo.db(database).dropDatabase();
});

afterAll(async () => {
  if (osReady) await dropIndices(os, created);
  await os.close();
  await mongo.close();
});

function settings() {
  return loadSettings(
    {
      RCSEARCH_MONGO_DB: database,
      RCSEARCH_INDEX_ALIAS: alias,
      RCSEARCH_INDEX_EXTRACT_URL: xbergUrl,
    },
    new MemoryStore(),
  );
}

async function prepare(): Promise<string> {
  await mongo.db(database).dropDatabase();
  const version = await nextIndexVersion(os, alias);
  const index = await createTrackedIndex(os, created, { alias, version, lang: "de" });
  await swapAlias(os, alias, index);
  await mongo.db(database).collection<RawRow>("rocketchat_room").insertOne({ _id: "R1", t: "c", name: "channel-a" });
  return index;
}

/** Creates an upload (and its GridFS bytes when `store` is GridFS). */
async function upload(name: string, bytes: Buffer, type: string): Promise<string> {
  const db = mongo.db(database);
  const id = new ObjectId().toHexString();
  const bucket = new GridFSBucket(db, { bucketName: "rocketchat_uploads" });
  await new Promise<void>((resolve, reject) => {
    const stream = bucket.openUploadStreamWithId(id as unknown as ObjectId, name);
    stream.on("error", reject);
    stream.on("finish", () => resolve());
    stream.end(bytes);
  });
  await db
    .collection<{ _id: string }>("rocketchat_uploads")
    .insertOne({ _id: id, name, type, size: bytes.length, store: "GridFS:Uploads" } as { _id: string });
  return id;
}

async function indexMessage(index: string, fileId: string, name: string, type: string): Promise<string> {
  const id = new ObjectId().toHexString();
  const msg = `attached: ${name}`;
  await mongo
    .db(database)
    .collection<RawRow>("rocketchat_message")
    .insertOne({
      _id: id,
      rid: "R1",
      msg,
      ts: new Date(),
      u: { _id: "U1", username: "testuser" },
      file: { _id: fileId, name, type },
    });
  await os.index({ index, id, body: { id, rid: "R1", has_file: true, msg }, refresh: true });
  return id;
}

async function documentAt(index: string, id: string): Promise<Record<string, unknown> | undefined> {
  const response = await os.get({ index, id });
  return response.body._source as Record<string, unknown>;
}

describe.skipIf(!ready)("Extraction against the real extractor", () => {
  it("reads a text file whose stored type is generic, and names the refusals", async () => {
    const index = await prepare();
    const text = await upload("notes.txt", Buffer.from("The quick brown fox jumps over the lazy dog.\n"), "application/force-download");
    const audio = await upload("memo.ogg", Buffer.from("OggS not really audio"), "audio/ogg");
    // 120,060 cells: as text/csv the extractor refuses this (100,000 cell limit),
    // as text/plain it reads it — the reason the extension map does not route CSV
    // into the table reader.
    const columns = 60;
    const rows = 2_000;
    const csv = [`${Array.from({ length: columns }, (_, i) => `c${i}`).join(",")}`]
      .concat(Array.from({ length: rows }, () => Array.from({ length: columns }, () => "1").join(",")))
      .join("\n");
    const table = await upload("big.csv", Buffer.from(csv), "text/csv");
    const broken = await upload("broken.pdf", Buffer.from("%PDF-1.4\nthis is not a pdf\n"), "application/pdf");

    const textId = await indexMessage(index, text, "notes.txt", "application/force-download");
    await indexMessage(index, audio, "memo.ogg", "audio/ogg");
    const tableId = await indexMessage(index, table, "big.csv", "text/csv");
    await indexMessage(index, broken, "broken.pdf", "application/pdf");

    const stats = await runExtraction({ mongo, os, settings: settings(), index, retrySleep: async () => undefined });

    expect(stats).toMatchObject({
      candidates: 4,
      updated: 2,
      marked: 2,
      extracted: 2,
      noTranscription: 1,
      unreadable: 1,
      securityLimit: 0,
      failed: 0,
    });
    expect(String((await documentAt(index, textId))?.file_text)).toContain("quick brown fox");
    expect(String((await documentAt(index, tableId))?.file_text)).toContain("c0");
  });
});
