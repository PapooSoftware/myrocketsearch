// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Shared connection data for import, indexing and measurement runs.
 *
 * The defaults fit the compose environment (compose.dev.yml) and access from
 * the machine itself. Other environments set the MRS_* variables.
 *
 * directConnection: the replica set announces itself under the container name
 * "mongo:27017". The machine cannot resolve that name, so the driver connects
 * straight to the published port instead of following the replica set's member
 * address.
 */

export const mongoUrl = process.env.MRS_MONGO_URL ?? "mongodb://127.0.0.1:27017/?directConnection=true";
export const mongoDb = process.env.MRS_MONGO_DB ?? "rocketchat";
export const openSearchUrl = process.env.MRS_OPENSEARCH_URL ?? "http://127.0.0.1:9200";
export const indexAlias = process.env.MRS_INDEX_ALIAS ?? "rcsearch-messages";

/** Path to the data export. Required for import and measurement, never kept in the repo. */
export function requireDataDir(): string {
  const dir = process.env.MRS_DATA_DIR;
  if (!dir) {
    throw new Error("MRS_DATA_DIR is missing: set the path to the mongoexport dump (do not keep it in the repo).");
  }
  return dir;
}
