// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Fills the prototype index from the local MongoDB (task 0.2, step 3 of the plan).
 *
 * Creates the index rcsearch-messages-v<N>, indexes all visible messages of the
 * allowed room types and then switches the alias rcsearch-messages over. Deletes
 * nothing from MongoDB.
 *
 *   node scripts/index-messages.ts [--version 1] [--room-types c,p]
 */

import { Client as OpenSearchClient } from "@opensearch-project/opensearch";
import { MongoClient } from "mongodb";
import { indexAlias, mongoDb, mongoUrl, openSearchUrl } from "../lib/config.ts";
import { resolveIndexLanguage } from "../src/index/language.ts";
import { loadIndexDefinition, resourcesPresent } from "../src/index/mapping.ts";
import { toIndexDoc } from "../src/index/transform.ts";
import type { RcMessage, RcRoom } from "../src/index/transform.ts";

const BATCH_SIZE = 1_000;

function argValue(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index === -1 ? undefined : argv[index + 1];
}

/** Indices that currently serve the alias. Empty when the alias does not exist. */
async function aliasHolders(os: OpenSearchClient, alias: string): Promise<string[]> {
  try {
    const response = await os.indices.getAlias({ name: alias });
    return Object.keys(response.body as Record<string, unknown>);
  } catch (error) {
    // Only "does not exist" means empty. A timeout or a red cluster must not lift
    // the safety check, otherwise the serving index is deleted because we could
    // not see its existence.
    const status = (error as { meta?: { statusCode?: number } }).meta?.statusCode;
    if (status === 404) return [];
    throw error;
  }
}

async function indexExists(os: OpenSearchClient, index: string): Promise<boolean> {
  try {
    await os.indices.get({ index });
    return true;
  } catch (error) {
    const status = (error as { meta?: { statusCode?: number } }).meta?.statusCode;
    if (status === 404) return false;
    throw error;
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const requestedVersion = argValue(argv, "--version") ?? "1";
  if (!/^\d+$/.test(requestedVersion)) {
    // The value ends up in an index name, and delete/getAlias evaluate commas and
    // placeholders; "1,foreign-index" would reach foreign indices.
    throw new Error(`--version must be a number, was: ${requestedVersion}`);
  }
  const roomTypes = (argValue(argv, "--room-types") ?? process.env.MRS_ROOM_TYPES ?? "c,p,d")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(indexAlias)) {
    throw new Error(`MRS_INDEX_ALIAS contains illegal characters: ${indexAlias}`);
  }

  const mongo = new MongoClient(mongoUrl);
  const os = new OpenSearchClient({ node: openSearchUrl });

  // A value the analyzer chain does not know aborts here with the message from
  // resolveIndexLanguage — instead of silently building a different profile.
  const profile = resolveIndexLanguage(process.env.RCSEARCH_INDEX_LANGUAGE ?? "");
  // Without a word list the index creation fails with a raw OpenSearch message
  // (the Docker mount otherwise creates an empty directory).
  if (!(await resourcesPresent(profile))) {
    throw new Error("Language resources missing: run `npm run analyzer:resources` first.");
  }
  await mongo.connect();

  try {
    const db = mongo.db(mongoDb);

    const rooms = new Map<string, RcRoom>();
    const cursor = db
      .collection<RcRoom>("rocketchat_room")
      .find({ t: { $in: roomTypes }, encrypted: { $ne: true } }, { projection: { t: 1, name: 1, fname: 1 } });
    for await (const room of cursor) rooms.set(room._id, room);
    console.log(`Rooms of types ${roomTypes.join(",")}: ${rooms.size}`);

    // Which indices serve the alias right now? The alias is released from them in
    // a targeted way at the end (no placeholder, otherwise a newer version loses
    // the alias along with it).
    const holders = await aliasHolders(os, indexAlias);

    // Never delete an index that currently serves the search: better take the next
    // free version number and clean up only after switching. What is checked is
    // the existence of the index, not only alias membership — an aborted run
    // leaves indices without an alias, and two concurrent runs must not choose the
    // same name.
    let version = Number(requestedVersion);
    let indexName = `${indexAlias}-v${version}`;
    while (await indexExists(os, indexName)) {
      version += 1;
      indexName = `${indexAlias}-v${version}`;
    }
    const definition = await loadIndexDefinition(profile);
    await os.indices.create({ index: indexName, body: definition });

    const started = Date.now();
    const total = await db
      .collection("rocketchat_message")
      .countDocuments({ t: { $exists: false }, _hidden: { $ne: true }, rid: { $in: [...rooms.keys()] } });

    let read = 0;
    let indexed = 0;
    let skipped = 0;
    let buffer: Array<Record<string, unknown>> = [];

    const flush = async (): Promise<void> => {
      if (buffer.length === 0) return;
      const body = buffer.flatMap((doc) => [{ index: { _index: indexName, _id: doc.id as string } }, doc]);
      const response = await os.bulk({ body, refresh: false });
      if (response.body.errors) {
        const failed = (response.body.items as Array<{ index?: { _id?: string; error?: { type?: string } } }>).filter(
          (item) => item.index?.error,
        );
        // Name only type and id: the full response carries a preview of the field
        // value, that is real message text in the error log.
        throw new Error(
          `Bulk indexing failed (${failed.length}): ${failed[0]?.index?.error?.type ?? "unknown"} at _id ${failed[0]?.index?._id ?? "?"}`,
        );
      }
      indexed += buffer.length;
      buffer = [];
      if (indexed % 25_000 === 0) {
        const seconds = (Date.now() - started) / 1000;
        process.stderr.write(`  ${indexed}/${total} (${(indexed / seconds).toFixed(0)}/s)\n`);
      }
    };

    const messages = db
      .collection("rocketchat_message")
      .find(
        { t: { $exists: false }, _hidden: { $ne: true }, rid: { $in: [...rooms.keys()] } },
        { batchSize: BATCH_SIZE },
      );

    for await (const message of messages) {
      read += 1;
      const doc = toIndexDoc(message as unknown as RcMessage, rooms.get(message.rid ?? ""), { roomTypes });
      if (doc === null) {
        skipped += 1;
        continue;
      }
      buffer.push(doc as unknown as Record<string, unknown>);
      if (buffer.length >= BATCH_SIZE) await flush();
    }
    await flush();

    await os.indices.refresh({ index: indexName });
    // Switch the alias in a targeted way: release only the indices that really hold it.
    await os.indices.updateAliases({
      body: {
        actions: [
          ...holders
            .filter((held) => held !== indexName)
            .map((held) => ({ remove: { index: held, alias: indexAlias } })),
          { add: { index: indexName, alias: indexAlias } },
        ],
      },
    });
    // Clean up only after switching: from here on the previous version is no longer
    // in use and can be rebuilt in 36 s.
    for (const held of holders) {
      if (held === indexName) continue;
      await os.indices.delete({ index: held }, { ignore: [404] });
      console.log(`Removed previous version: ${held}`);
    }
    const aliasResponse = await os.indices.getAlias({ name: indexAlias });

    const stats = await os.indices.stats({ index: indexName });
    const sizeBytes = (stats.body as { _all: { primaries: { store: { size_in_bytes: number } } } })._all.primaries.store
      .size_in_bytes;
    const count = (stats.body as { _all: { primaries: { docs: { count: number } } } })._all.primaries.docs.count;
    const seconds = (Date.now() - started) / 1000;

    console.log(`Index ${indexName}: ${count} documents, ${(sizeBytes / 1024 / 1024).toFixed(1)} MB`);
    console.log(`Read: ${read}, indexed: ${indexed}, skipped: ${skipped}`);
    console.log(`Initial fill: ${seconds.toFixed(1)} s (${(indexed / seconds).toFixed(0)} documents/s)`);
    console.log(`Alias ${indexAlias} → ${Object.keys(aliasResponse.body).join(", ")}`);
  } finally {
    await mongo.close();
  }
}

await main();
