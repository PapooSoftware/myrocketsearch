// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Connections to MongoDB and OpenSearch in one place. The clients are not
 * checked here, only built; the ping functions report reachability, so that
 * healthz and the CLI give the same answer.
 */

import { Client as OpenSearchClient } from "@opensearch-project/opensearch";
import { MongoClient, type MongoClientOptions } from "mongodb";
import type { Settings } from "./config/settings.ts";

/**
 * Time limit per request to OpenSearch. The package default would be 30 s; a
 * hanging node would leave the interface waiting 30 seconds without an error
 * message. Five seconds lie far above the measured p95 (under 60 ms) and well
 * below any waiting time a human experiences as hanging.
 */
export const OPENSEARCH_REQUEST_TIMEOUT_MS = 5_000;

export function createOpenSearchClient(settings: Settings): OpenSearchClient {
  return new OpenSearchClient({
    node: settings.openSearch.url,
    requestTimeout: OPENSEARCH_REQUEST_TIMEOUT_MS,
    ...(settings.openSearch.username
      ? { auth: { username: settings.openSearch.username, password: settings.openSearch.password ?? "" } }
      : {}),
  });
}

export function createMongoClient(settings: Settings, options?: MongoClientOptions): MongoClient {
  // K-081: the driver default is 30 seconds; an unreachable MongoDB host should
  // count as "unreachable" sooner, otherwise the healthcheck and the start hang.
  return new MongoClient(settings.mongo.url, { serverSelectionTimeoutMS: 5_000, ...options });
}

export async function pingOpenSearch(client: OpenSearchClient): Promise<boolean> {
  try {
    await client.cluster.health({});
    return true;
  } catch {
    return false;
  }
}

export async function pingMongo(client: MongoClient): Promise<boolean> {
  try {
    await client.db().command({ ping: 1 });
    return true;
  } catch {
    return false;
  }
}
