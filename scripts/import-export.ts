// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Loads a mongoexport dump into the local MongoDB.
 *
 * The dump stays outside the repository; the path comes exclusively through
 * --data-dir or MRS_DATA_DIR. The files rooms.jsonl, subscriptions.jsonl,
 * users.jsonl and messages.jsonl.gz are expected in Extended JSON, as mongoexport
 * writes them.
 *
 *   node scripts/import-export.ts --data-dir /path/to/dump [--force] [--only messages]
 */

import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createGunzip } from "node:zlib";
import { BSON, MongoClient } from "mongodb";
import type { AnyBulkWriteOperation, Document } from "mongodb";
import { mongoDb as defaultDb, mongoUrl as defaultUrl } from "../lib/config.ts";

const { EJSON } = BSON;

interface Source {
  file: string;
  collection: string;
  gzip: boolean;
}

const SOURCES: Source[] = [
  { file: "rooms.jsonl", collection: "rocketchat_room", gzip: false },
  { file: "subscriptions.jsonl", collection: "rocketchat_subscription", gzip: false },
  { file: "users.jsonl", collection: "users", gzip: false },
  { file: "messages.jsonl.gz", collection: "rocketchat_message", gzip: true },
];

const BATCH_SIZE = 2_000;

function argValue(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index === -1 ? undefined : argv[index + 1];
}

async function loadSource(
  client: MongoClient,
  dbName: string,
  dir: string,
  source: Source,
  force: boolean,
): Promise<{ collection: string; inserted: number; invalid: number; seconds: number }> {
  const path = join(dir, source.file);
  await stat(path); // fail early and clearly when the dump is incomplete

  const collection = client.db(dbName).collection(source.collection);
  const existing = await collection.estimatedDocumentCount();
  if (existing > 0) {
    if (!force) {
      throw new Error(
        `${source.collection} already contains ${existing} documents. With --force the collection is emptied first.`,
      );
    }
    await collection.drop();
  }

  const started = process.hrtime.bigint();
  const raw = createReadStream(path);
  const input = source.gzip ? raw.pipe(createGunzip()) : raw;
  const lines = createInterface({ input, crlfDelay: Infinity });

  let batch: Document[] = [];
  let inserted = 0;
  let invalid = 0;

  const flush = async (): Promise<void> => {
    if (batch.length === 0) return;
    const operations: AnyBulkWriteOperation<Document>[] = batch.map((doc) => ({
      insertOne: { document: doc },
    }));
    await collection.bulkWrite(operations, { ordered: false });
    inserted += batch.length;
    batch = [];
  };

  for await (const line of lines) {
    if (line.length === 0) continue;
    let doc: Document;
    try {
      doc = EJSON.parse(line, { relaxed: true }) as Document;
    } catch {
      invalid += 1;
      continue;
    }
    batch.push(doc);
    if (batch.length >= BATCH_SIZE) {
      await flush();
      if (inserted % 50_000 === 0) {
        process.stderr.write(`  ${source.collection}: ${inserted} documents\n`);
      }
    }
  }
  await flush();

  const seconds = Number(process.hrtime.bigint() - started) / 1e9;
  return { collection: source.collection, inserted, invalid, seconds };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const dir = argValue(argv, "--data-dir") ?? process.env.MRS_DATA_DIR;
  if (!dir) {
    throw new Error("Path to the dump missing: set --data-dir <path> or MRS_DATA_DIR.");
  }
  const force = argv.includes("--force");
  const only = argValue(argv, "--only");
  const url = process.env.MRS_MONGO_URL ?? defaultUrl;
  const dbName = process.env.MRS_MONGO_DB ?? defaultDb;

  // Import writes and can empty collections with --force. Only against the local
  // machine, never against a remote store — production is thereby excluded at
  // this level (global constraints in the plan).
  // Check every seed of the string: the driver connects the whole list,
  // otherwise "mongodb://localhost,prod.example.com" would suffice.
  const authority = url.replace(/^mongodb(\+srv)?:\/\//, "").split("/")[0] ?? "";
  const hosts = authority
    .split(",")
    .map((seed) => seed.replace(/^[^@]*@/, "").replace(/^\[|\]$/g, "").split(":")[0] ?? "")
    .filter(Boolean);
  const local = ["localhost", "127.0.0.1", "::1", "mongo"];
  const remote = hosts.filter((host) => !local.includes(host));
  if (remote.length > 0 && !argv.includes("--allow-remote")) {
    throw new Error(
      `MRS_MONGO_URL points at "${remote.join(", ")}", not at the local machine. Import there only with --allow-remote.`,
    );
  }

  const sources = only ? SOURCES.filter((s) => s.collection.endsWith(only) || s.file.startsWith(only)) : SOURCES;
  if (sources.length === 0) {
    throw new Error(`--only ${only} matches no source (${SOURCES.map((s) => s.file).join(", ")}).`);
  }

  const client = new MongoClient(url);
  await client.connect();
  try {
    console.log(`Import into ${dbName} from ${dir}`);
    const totalStart = Date.now();
    let totalDocs = 0;
    let totalInvalid = 0;
    for (const source of sources) {
      const result = await loadSource(client, dbName, dir, source, force);
      totalDocs += result.inserted;
      totalInvalid += result.invalid;
      console.log(
        `${result.collection.padEnd(26)} ${String(result.inserted).padStart(8)} documents` +
          `${result.invalid > 0 ? `, ${result.invalid} unreadable` : ""}` +
          ` in ${result.seconds.toFixed(1)} s`,
      );
    }
    const totalSeconds = (Date.now() - totalStart) / 1000;
    console.log(
      `Total: ${totalDocs} documents in ${totalSeconds.toFixed(1)} s` +
        (totalInvalid > 0 ? `, ${totalInvalid} lines not readable` : ""),
    );
  } finally {
    await client.close();
  }
}

await main();
