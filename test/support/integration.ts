// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Shared scaffold for tests that need a running environment
 * (OpenSearch and MongoDB from compose.dev.yml).
 *
 * Two rules so that these tests touch nothing that exists:
 * - every test run gets its own names (process and time part), so that two runs
 *   or a left-over index never collide;
 * - only what the run created itself is cleaned up.
 *
 * If the environment is missing, the tests skip themselves with a named reason.
 */

import { Client as OpenSearchClient } from "@opensearch-project/opensearch";
import { MongoClient } from "mongodb";
import type { LangProfile } from "../../src/index/language.ts";
import { createIndex, indexNameFor, resourcesPresent } from "../../src/index/mapping.ts";

export const openSearchUrl = process.env.MRS_OPENSEARCH_URL ?? "http://127.0.0.1:9200";
export const mongoUrl = process.env.MRS_MONGO_URL ?? "mongodb://127.0.0.1:27017/?directConnection=true";

/** Row in a test collection: identifiers are text here, not ObjectId. */
export type RawRow = { _id: string; [key: string]: unknown };

let counter = 0;

/** Own name per run: process, time and counter. */
export function uniqueName(prefix: string): string {
  counter += 1;
  return `${prefix}-${process.pid.toString(36)}-${Date.now().toString(36)}-${counter}`;
}

export function openSearchClient(): OpenSearchClient {
  return new OpenSearchClient({ node: openSearchUrl });
}

/**
 * Reachability plus analyzer resources: without `analysis/de_DE.words` in the
 * node's config directory the index creation fails with a raw OpenSearch
 * message. The reason belongs in the output, not in a silent skip.
 */
export async function openSearchReady(client: OpenSearchClient): Promise<boolean> {
  // Two attempts: right after a measurement with many queries the node with
  // 512 MB heap occasionally does not answer in time. A test that silently skips
  // because of that checks nothing — exactly what must not happen.
  let healthy = false;
  for (let attempt = 0; attempt < 2 && !healthy; attempt += 1) {
    try {
      await client.cluster.health({}, { requestTimeout: 15_000 });
      healthy = true;
    } catch {
      if (attempt === 1) {
        console.warn(`SKIP: OpenSearch at ${openSearchUrl} is not reachable.`);
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }
  if (!(await resourcesPresent("de"))) {
    console.warn("SKIP: analyzer resources are missing — run `npm run analyzer:resources` first.");
    return false;
  }
  return true;
}

/**
 * MongoDB in replica set mode. Change streams require that; a standalone answers
 * `watch()` with an error that looks like a code defect.
 */
export async function mongoReady(client: MongoClient): Promise<boolean> {
  try {
    await client.connect();
    const status = await client.db("admin").command({ replSetGetStatus: 1 });
    if (!status.ok) {
      console.warn("SKIP: MongoDB does not run in replica set mode.");
      return false;
    }
    return true;
  } catch (error) {
    console.warn(`SKIP: MongoDB at ${mongoUrl} is not reachable (${(error as Error).message}).`);
    return false;
  }
}

/**
 * Creates an own test index and records its name in `created` before the
 * server-side creation.
 *
 * `createIndex` creates the index and returns afterwards. If it throws on the
 * way back (timeout, socket reset, 5xx after the apply), the index exists on the
 * node without the run knowing it — `afterAll` then drops nothing and it stays
 * behind (K-054). That is why the name is formed and tracked first; a drop of a
 * name that was never created has no effect.
 */
export async function createTrackedIndex(
  client: OpenSearchClient,
  created: string[],
  options: { alias: string; version: number; lang: LangProfile },
): Promise<string> {
  const index = indexNameFor(options.alias, options.version);
  created.push(index);
  await createIndex({ client, ...options });
  return index;
}

export async function dropIndices(client: OpenSearchClient, names: string[]): Promise<void> {
  // OpenSearch reads comma and asterisk as a multi-target; a destructive function
  // therefore gets only names from its own pattern.
  const safe = names.filter((name) => /^[a-z0-9][a-z0-9-]*$/.test(name));
  if (safe.length === 0) return;
  // ignore_unavailable: if a name is missing (createIndex threw before the
  // creation), OpenSearch otherwise aborts the bulk delete completely and deletes
  // NOTHING — the transport-side ignore:[404] swallows exactly that abort.
  // Measured 03.12.2026: [present, missing] + ignore:[404] → 404, the present
  // index stays; ignore_unavailable → 200, the present index is gone.
  await client.indices.delete({ index: safe.join(","), ignore_unavailable: true }, { ignore: [404] });
}

/** Own database name per run — never write into Carsten's test database. */
export function uniqueDatabase(): string {
  return uniqueName("rcsearch_it").replace(/-/g, "_");
}

/**
 * Waits until the query delivers something. OpenSearch refreshes indices about
 * once per second by default; an indexer may therefore be briefly invisible.
 * The test waits for the result, not for a fixed time.
 */
export async function waitFor<T>(
  what: string,
  probe: () => Promise<T | undefined | null>,
  timeoutMs = 8_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined && value !== null) return value;
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timeout while waiting for ${what}${last ? ` (last: ${String(last)})` : ""}`);
}
