// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Cleans up left-over test indices on the OpenSearch node (K-054).
 *
 * A test run registers its index names only when it creates them, and `afterAll`
 * does not run when the process crashes or is aborted. That cannot be caught
 * inside the run, so this script works from the outside. It touches only indices
 * with the test prefix that are older than the age limit.
 *
 * The age limit is a heuristic, not proof of ownership: a run that lasts longer
 * than the limit, and a clock skew between node and machine, go undetected. So
 * run the script by hand and not during a running test series; for long series
 * raise the limit with `--min-age-minutes=N`.
 *
 *   npm run cleanup:test-indices
 *   npm run cleanup:test-indices -- --min-age-minutes=180
 *
 * Output: number removed, number kept.
 */

import { Client as OpenSearchClient } from "@opensearch-project/opensearch";
import { pathToFileURL } from "node:url";

export const TEST_INDEX_PREFIX = "rcsearch-it-";
/** A running test is as a rule younger; one hour of distance protects it. */
export const MIN_AGE_MINUTES = 60;

// Derived from the prefix, not written as a literal: a change to the constant
// must change the deletion selection too. OpenSearch reads comma and asterisk in
// index names as selection, so harmless characters only. Lower case is no
// restriction: OpenSearch and indexNameFor reject upper case in index names, so a
// test index is always lower case.
const TEST_INDEX_PATTERN = new RegExp(
  `^${TEST_INDEX_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[a-z0-9-]+$`,
);

export interface IndexEntry {
  name: string;
  /** Creation time in milliseconds since the epoch; 0 when unknown. */
  createdAt: number;
}

/**
 * Loopback only: otherwise the deleter hits a foreign cluster as soon as
 * `MRS_OPENSEARCH_URL` is set globally. A different target needs the explicit
 * opt-in `MRS_CLEANUP_ALLOW_REMOTE=1`.
 */
export function isLoopbackHost(rawUrl: string): boolean {
  try {
    const { hostname } = new URL(rawUrl);
    return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]";
  } catch {
    return false;
  }
}

/**
 * Selects the names to delete: test prefix and older than the age limit. A pure
 * function, so the limit is testable without a node. An index without a known
 * creation time stays — a destructive selection does not guess.
 */
export function staleTestIndices(
  entries: readonly IndexEntry[],
  now: number,
  minAgeMs = MIN_AGE_MINUTES * 60_000,
): { remove: string[]; keep: string[] } {
  const remove: string[] = [];
  const keep: string[] = [];
  for (const entry of entries) {
    if (!TEST_INDEX_PATTERN.test(entry.name)) continue;
    const known = Number.isFinite(entry.createdAt) && entry.createdAt > 0;
    if (known && now - entry.createdAt >= minAgeMs) remove.push(entry.name);
    else keep.push(entry.name);
  }
  return { remove, keep };
}

/** Limit from `--min-age-minutes=N`; the default applies when nothing is set. */
export function parseMinAgeMs(argv: readonly string[]): number {
  const arg = argv.find((value) => value.startsWith("--min-age-minutes="));
  if (arg === undefined) return MIN_AGE_MINUTES * 60_000;
  const raw = arg.slice("--min-age-minutes=".length);
  // An empty or 0 value switches the age limit off and deletes the indices of a
  // running run too — a typo must not trigger that.
  const minutes = raw.trim() === "" ? Number.NaN : Number(raw);
  if (!Number.isFinite(minutes) || minutes < 1) {
    throw new Error(`--min-age-minutes expects a number >= 1, was: "${raw}"`);
  }
  return minutes * 60_000;
}

async function main(): Promise<void> {
  const node = process.env.MRS_OPENSEARCH_URL ?? "http://127.0.0.1:9200";
  if (!isLoopbackHost(node) && process.env.MRS_CLEANUP_ALLOW_REMOTE !== "1") {
    throw new Error(
      `Target ${node} is not on the loopback. For another cluster set MRS_CLEANUP_ALLOW_REMOTE=1.`,
    );
  }
  const ageLimit = parseMinAgeMs(process.argv.slice(2));

  const client = new OpenSearchClient({ node });
  try {
    const response = await client.cat.indices({ format: "json", h: ["index", "creation.date"] });
    const rows = response.body as Array<{ index?: string; "creation.date"?: string }>;
    const entries: IndexEntry[] = rows
      .filter((row): row is { index: string; "creation.date"?: string } => typeof row.index === "string")
      .map((row) => ({ name: row.index, createdAt: Number(row["creation.date"] ?? 0) }));

    const { remove, keep } = staleTestIndices(entries, Date.now(), ageLimit);
    if (remove.length > 0) {
      // A name can disappear between `cat` and `delete` (a run's afterAll).
      // ignore_unavailable skips it; without the switch OpenSearch aborts the
      // whole bulk delete and the run reports "Removed: N" although nothing was
      // deleted (measured 03.12.2026).
      await client.indices.delete({ index: remove.join(","), ignore_unavailable: true }, { ignore: [404] });
    }
    console.log(
      `Removed: ${remove.length}, kept: ${keep.length} (only test indices older than ${ageLimit / 60_000} minutes are deleted).`,
    );
  } finally {
    await client.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
