// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Lock and progress of the first index build (K-100).
 *
 * The indexer builds the first index itself when the alias points at no index.
 * Two processes must not do that at the same time: a second start, a restart in
 * the middle of the build and a hand-started `rebuild` run side by side, and two
 * builds created two first indices.
 *
 * The lock therefore lives where every process sees it — in OpenSearch, not in
 * the own store: the command line can run with a different `RCSEARCH_DATA_DIR`,
 * the node is the same. A document in `<alias>-build` carries lock and progress;
 * `create` is atomic and rejects the second candidate. A crashed run leaves a
 * stale lock behind: after `BUILD_STALE_MS` without a heartbeat it may be taken
 * over, and the takeover goes through `if_seq_no`/`if_primary_term` so that two
 * candidates do not take over at the same time.
 *
 * The progress in the same document is the source for the status card and for
 * the "index is being built" message of the search: the search service reads it
 * through the same interface.
 */

import { hostname } from "node:os";
import { Client as OpenSearchClient } from "@opensearch-project/opensearch";

export const BUILD_LOCK_ID = "current";

/**
 * From when a lock without a heartbeat counts as orphaned. The owner renews it
 * every 30 seconds during the build; a gap of five minutes lets a slowly running
 * block finish without a second run taking over.
 */
export const BUILD_STALE_MS = 5 * 60_000;

/**
 * Short form of the build: `backfill` fills the new index, `swap` moves the
 * alias over. `swap` is a value of its own because at that moment the alias still
 * points at no index — the search should not report "no index" then.
 */
export type BuildStage = "backfill" | "swap";

export interface BuildProgress {
  /** Who builds: host and process, for the log. */
  owner: string;
  stage: BuildStage;
  /** The index that is being created; empty as long as it does not exist yet. */
  index: string;
  indexed: number;
  total: number;
  startedAt: string;
  heartbeatAt: string;
}

export interface BuildLease {
  /** Releases the lock; a second call has no effect. */
  release(): Promise<void>;
  /** Writes progress and heartbeat; errors do not end the build. */
  update(fields: Partial<Omit<BuildProgress, "owner" | "startedAt" | "heartbeatAt">>): Promise<void>;
}

function statusCodeOf(error: unknown): number | undefined {
  return (error as { meta?: { statusCode?: number } }).meta?.statusCode;
}

/**
 * Name of the lock index. The alias ends up in an index name, and OpenSearch
 * evaluates comma and asterisk there as a multi-target — the same check as in
 * `indexNameFor`.
 */
export function buildLockName(alias: string): string {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(alias)) {
    throw new Error(`Alias "${alias}" contains forbidden characters (allowed: a-z, 0-9, -).`);
  }
  return `${alias}-build`;
}

function parseProgress(source: Record<string, unknown> | undefined): BuildProgress | undefined {
  if (source === undefined) return undefined;
  const stage = source.stage === "swap" ? "swap" : "backfill";
  const text = (value: unknown): string => (typeof value === "string" ? value : "");
  const number = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
  return {
    owner: text(source.owner),
    stage,
    index: text(source.index),
    indexed: number(source.indexed),
    total: number(source.total),
    startedAt: text(source.startedAt),
    heartbeatAt: text(source.heartbeatAt),
  };
}

/** A heartbeat without a readable timestamp does not count as alive. */
function isFresh(progress: BuildProgress, now = Date.now()): boolean {
  const at = Date.parse(progress.heartbeatAt);
  return Number.isFinite(at) && now - at <= BUILD_STALE_MS;
}

interface LockDocument {
  progress: BuildProgress;
  seqNo: number;
  primaryTerm: number;
}

/**
 * Creates the lock index if it is missing — with one shard and **without** a
 * replica. An automatically created index would get `number_of_replicas: 1`; on
 * a single-node cluster the shard would then stay unassigned forever and the
 * cluster would sit at YELLOW forever from the first start on.
 */
async function ensureLockIndex(client: OpenSearchClient, lock: string): Promise<void> {
  try {
    await client.indices.create({
      index: lock,
      body: { settings: { number_of_shards: 1, number_of_replicas: 0 } },
    });
  } catch (error) {
    // 400 means "it already exists" — also from a version without these settings.
    if (statusCodeOf(error) !== 400) throw error;
  }
}

async function readLock(client: OpenSearchClient, alias: string): Promise<LockDocument | undefined> {
  const lock = buildLockName(alias);
  try {
    const response = await client.get({ index: lock, id: BUILD_LOCK_ID });
    const body = response.body as {
      _source?: Record<string, unknown>;
      _seq_no?: number;
      _primary_term?: number;
    };
    const progress = parseProgress(body._source);
    if (progress === undefined) return undefined;
    return { progress, seqNo: body._seq_no ?? 0, primaryTerm: body._primary_term ?? 0 };
  } catch (error) {
    if (statusCodeOf(error) === 404) return undefined;
    // Only "does not exist" is a no. A read error must not look as if the lock
    // were free — otherwise a second run would build along.
    throw error;
  }
}

/**
 * The running build, or `null`: no document, or one without a heartbeat. The
 * progress of a crashed run says nothing about the present.
 */
export async function readBuildProgress(
  client: OpenSearchClient,
  alias: string,
  now = Date.now(),
): Promise<BuildProgress | null> {
  const document = await readLock(client, alias);
  if (document === undefined || !isFresh(document.progress, now)) return null;
  return document.progress;
}

function leaseFor(client: OpenSearchClient, alias: string, document: LockDocument): BuildLease {
  const lock = buildLockName(alias);
  let current = document;
  let held = true;
  /**
   * Writes run one after another. Heartbeat and progress come from two ticks and
   * must not share the same version state: otherwise the second write would get a
   * 409 and the owner would consider its lock lost although it still holds it.
   */
  let queue: Promise<void> = Promise.resolve();

  const write = async (next: BuildProgress): Promise<void> => {
    const response = await client.index({
      index: lock,
      id: BUILD_LOCK_ID,
      body: next,
      if_seq_no: current.seqNo,
      if_primary_term: current.primaryTerm,
    });
    const body = response.body as { _seq_no?: number; _primary_term?: number };
    current = { progress: next, seqNo: body._seq_no ?? 0, primaryTerm: body._primary_term ?? 0 };
  };

  return {
    async release() {
      if (!held) return;
      held = false;
      // First finish the own writes, then delete only the OWN lock: after a
      // takeover the document belongs to another run, and this one must not
      // clear that run's lock.
      await queue;
      await client
        .delete(
          { index: lock, id: BUILD_LOCK_ID, if_seq_no: current.seqNo, if_primary_term: current.primaryTerm },
          { ignore: [404, 409] },
        )
        .catch(() => undefined);
    },
    update(fields) {
      queue = queue.then(async () => {
        if (!held) return;
        const next: BuildProgress = {
          ...current.progress,
          ...fields,
          heartbeatAt: new Date().toISOString(),
        };
        try {
          await write(next);
        } catch (error) {
          // Progress is best effort: a rejected write does not end the build. A
          // conflict can however mean that another run took over the lock — then
          // it is gone.
          if (statusCodeOf(error) !== 409) return;
          const fresh = await readLock(client, alias).catch(() => undefined);
          const mine =
            fresh !== undefined &&
            fresh.progress.owner === current.progress.owner &&
            fresh.progress.startedAt === current.progress.startedAt;
          if (!mine) {
            held = false;
            return;
          }
          // Still our lock: the own state was merely outdated. Catch up once with
          // the fresh state.
          current = fresh;
          try {
            await write({ ...next, heartbeatAt: new Date().toISOString() });
          } catch {
            // Give up, the next tick tries again.
          }
        }
      });
      return queue;
    },
  };
}

/**
 * Takes the lock for the first build.
 *
 * `null` means: another process is building right now. The caller then waits for
 * the alias instead of creating a second index itself. The lock carries the index
 * only once `update({ index })` knows it.
 */
export async function claimBuild(
  client: OpenSearchClient,
  alias: string,
  now = new Date(),
): Promise<BuildLease | null> {
  const lock = buildLockName(alias);
  const startedAt = now.toISOString();
  const progress: BuildProgress = {
    owner: `${hostname()}:${process.pid}`,
    stage: "backfill",
    index: "",
    indexed: 0,
    total: 0,
    startedAt,
    heartbeatAt: startedAt,
  };
  try {
    await ensureLockIndex(client, lock);
    await client.create({ index: lock, id: BUILD_LOCK_ID, body: progress });
    const document = await readLock(client, alias);
    return document === undefined ? null : leaseFor(client, alias, document);
  } catch (error) {
    if (statusCodeOf(error) !== 409) throw error;
  }
  // The document belongs to another run. Only a stale lock may be taken over,
  // and the takeover itself is optimistically locked.
  const existing = await readLock(client, alias);
  if (existing === undefined || isFresh(existing.progress, now.getTime())) return null;
  try {
    const response = await client.index({
      index: lock,
      id: BUILD_LOCK_ID,
      body: progress,
      if_seq_no: existing.seqNo,
      if_primary_term: existing.primaryTerm,
    });
    const body = response.body as { _seq_no?: number; _primary_term?: number };
    return leaseFor(client, alias, {
      progress,
      seqNo: body._seq_no ?? 0,
      primaryTerm: body._primary_term ?? 0,
    });
  } catch (error) {
    if (statusCodeOf(error) === 409) return null;
    throw error;
  }
}
