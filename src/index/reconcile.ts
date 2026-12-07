// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Reconcile between MongoDB and OpenSearch (task 2.3, K-012): document count per
 * room on both sides. Deviating rooms are re-indexed, rooms that are no longer
 * released are removed.
 *
 * Counting is per room instead of in total: a total may match although messages
 * stand in the wrong room or a room is missing entirely. Plan section 5 explicitly
 * requires the comparison per room.
 *
 * The indexer schedules the run (`startReconcileSchedule` below, time from
 * `reconcile.time`); the command `rcsearch reconcile` stays for a run by hand.
 */

import { Client as OpenSearchClient } from "@opensearch-project/opensearch";
import type { Db, MongoClient } from "mongodb";
import type { Settings } from "../config/settings.ts";
import type { SettingsStore } from "../config/store.ts";
import { indexableMessageFilter } from "./backfill.ts";
import { indexSettingsFor, loadRooms, MESSAGE_COLLECTION, ROOM_COLLECTION } from "./rooms.ts";
import { toIndexDoc, type RcMessage, type RcRoom } from "./transform.ts";

export const RECONCILE_RUN_KEY = "reconcile.lastRunAt";
export const RECONCILE_RESULT_KEY = "reconcile.lastResult";

export interface ReconcileReport {
  rid: string;
  mongo: number;
  index: number;
  action: "reindexed" | "pruned";
}

export interface ReconcileResult {
  reports: ReconcileReport[];
  roomsInMongo: number;
  roomsWithDocs: number;
  durationMs: number;
}

export interface ReconcileOptions {
  mongo: MongoClient;
  os: OpenSearchClient;
  settings: Settings;
  index: string;
  store: SettingsStore;
}

/** Document count per room from MongoDB. */
async function countInMongo(db: Db, filter: Record<string, unknown>): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  const cursor = db
    .collection(MESSAGE_COLLECTION)
    .aggregate<{ _id: string; n: number }>([{ $match: filter }, { $group: { _id: "$rid", n: { $sum: 1 } } }], {
      allowDiskUse: true,
    });
  for await (const row of cursor) if (row._id) counts.set(row._id, row.n);
  return counts;
}

/**
 * Document count per room from OpenSearch. A terms aggregation is limited to 10,000
 * buckets; the composite aggregation pages, so that installations with more rooms
 * are counted completely as well.
 */
async function countInIndex(os: OpenSearchClient, index: string): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  let after: { rid: string } | undefined;
  for (;;) {
    const response = await os.search({
      index,
      size: 0,
      body: {
        aggs: {
          rooms: {
            composite: {
              size: 1_000,
              sources: [{ rid: { terms: { field: "rid" } } }],
              ...(after ? { after } : {}),
            },
          },
        },
      },
    });
    const body = response.body as unknown as {
      aggregations: { rooms: { buckets: Array<{ key: { rid: string }; doc_count: number }>; after_key?: { rid: string } } };
    };
    const { buckets, after_key } = body.aggregations.rooms;
    for (const bucket of buckets) counts.set(bucket.key.rid, bucket.doc_count);
    if (buckets.length === 0 || !after_key || after_key.rid === after?.rid) break;
    after = after_key;
  }
  return counts;
}

/**
 * One run, with a visible attempt and a visible failure.
 *
 * The time of the attempt goes into the store before the work: if the run fails in
 * the middle of writing (for instance after deleting a room), the last successful
 * run would otherwise still be visible and the outage invisible. The failure lands
 * in `reconcile.lastResult` and thereby in `status`.
 */
export async function runReconcile(options: ReconcileOptions): Promise<ReconcileResult> {
  const started = Date.now();
  options.store.set(RECONCILE_RUN_KEY, new Date(started).toISOString());
  try {
    return await reconcileOnce(options, started);
  } catch (error) {
    options.store.set(
      RECONCILE_RESULT_KEY,
      JSON.stringify({ reports: 0, error: (error as Error).message }),
    );
    throw error;
  }
}

async function reconcileOnce(
  { mongo, os, settings, index, store }: ReconcileOptions,
  started: number,
): Promise<ReconcileResult> {
  const db = mongo.db(settings.mongo.db);
  const rooms = await loadRooms(db, settings);
  const filter = indexableMessageFilter(rooms);
  const indexSettings = indexSettingsFor(settings);

  const inMongo = await countInMongo(db, filter);
  const inIndex = await countInIndex(os, index);

  const reports: ReconcileReport[] = [];

  // Rooms in the index without matching documents in MongoDB: room removed, room
  // encrypted or all messages have become system/history states. The comparison runs
  // over the Mongo count, not over the room list: otherwise a room would stay whose
  // messages have all fallen out of the filter.
  for (const [rid, indexCount] of inIndex) {
    if (inMongo.has(rid)) continue;
    await os.deleteByQuery({
      index,
      refresh: true,
      conflicts: "proceed",
      body: { query: { term: { rid } } },
    });
    reports.push({ rid, mongo: 0, index: indexCount, action: "pruned" });
  }

  // Rooms with a deviating number: rebuild completely. Re-indexing individual
  // documents would not help with deleted messages.
  for (const [rid, mongoCount] of inMongo) {
    const indexCount = inIndex.get(rid) ?? 0;
    if (mongoCount === indexCount) continue;
    const room = rooms.get(rid) as RcRoom;
    // Preserve the content of uploaded files (K-043): re-indexing writes the
    // documents from the message, and the content is not in there. Without this step
    // the nightly reconcile would lose the content of every room whose count deviates
    // — without anyone noticing.
    const contents = await existingContents(os, index, rid);
    await os.deleteByQuery({
      index,
      refresh: false,
      conflicts: "proceed",
      body: { query: { term: { rid } } },
    });
    // Write in blocks instead of collecting everything in memory: a large room may
    // hold six-digit message counts.
    let buffer: Record<string, unknown>[] = [];
    const flush = async (): Promise<void> => {
      if (buffer.length === 0) return;
      const response = await os.bulk({
        refresh: false,
        body: buffer.flatMap((doc) => [{ index: { _index: index, _id: doc.id as string } }, doc]),
      });
      if (response.body.errors) {
        const failed = (response.body.items as Array<{ index?: { _id?: string; error?: { type?: string } } }>).filter(
          (item) => item.index?.error,
        );
        throw new Error(
          `Re-indexing room ${rid} failed (${failed.length}): ${failed[0]?.index?.error?.type ?? "unknown"}`,
        );
      }
      buffer = [];
    };
    for await (const message of db
      .collection<RcMessage>(MESSAGE_COLLECTION)
      .find({ ...filter, rid }, { batchSize: 1_000 })) {
      const docIndexed = toIndexDoc(message, room, indexSettings);
      if (!docIndexed) continue;
      const kept = contents.get(docIndexed.id);
      // The content hangs on the message, not on the run: it is written along.
      if (kept !== undefined) Object.assign(docIndexed, kept);
      buffer.push(docIndexed as unknown as Record<string, unknown>);
      if (buffer.length >= 1_000) await flush();
    }
    await flush();
    await os.indices.refresh({ index });
    reports.push({ rid, mongo: mongoCount, index: indexCount, action: "reindexed" });
  }

  const result: ReconcileResult = {
    reports,
    roomsInMongo: rooms.size,
    roomsWithDocs: inMongo.size,
    durationMs: Date.now() - started,
  };
  store.set(RECONCILE_RESULT_KEY, JSON.stringify({ reports: reports.length, roomsInMongo: rooms.size }));
  return result;
}

/** Rooms for the output: identifier, type and name are no message contents. */
export async function roomLabel(db: Db, rid: string): Promise<string> {
  const room = await db.collection<RcRoom>(ROOM_COLLECTION).findOne({ _id: rid }, { projection: { name: 1 } });
  return room?.name ?? rid;
}

/** Content of uploaded files per document of a room (K-043, K-071). */
type ContentFields = {
  file_text: string;
  file_text_preview: string;
  /** Derived from `file_text` (K-071); without it the reconcile would lose the code search. */
  file_code_tokens?: string;
};

async function existingContents(
  os: OpenSearchClient,
  index: string,
  rid: string,
): Promise<Map<string, ContentFields>> {
  const contents = new Map<string, ContentFields>();
  const response = await os.search({
    index,
    body: {
      // The window limit of OpenSearch (10,000) suffices for the content carriers of
      // one room; what lies above it is fetched by the extraction run.
      size: 10_000,
      _source: ["id", "file_text", "file_text_preview", "file_code_tokens"],
      query: { bool: { filter: [{ term: { rid } }, { exists: { field: "file_text" } }] } },
    },
  });
  const hits = ((response.body as { hits?: { hits?: unknown } }).hits?.hits ?? []) as Array<{
    _id?: string;
    _source?: { id?: unknown; file_text?: unknown; file_text_preview?: unknown; file_code_tokens?: unknown };
  }>;
  for (const hit of hits) {
    const id = typeof hit._source?.id === "string" ? hit._source.id : hit._id;
    if (typeof id !== "string") continue;
    contents.set(id, {
      file_text: typeof hit._source?.file_text === "string" ? hit._source.file_text : "",
      file_text_preview: typeof hit._source?.file_text_preview === "string" ? hit._source.file_text_preview : "",
      // A missing field is NOT recomputed: `toIndexDoc` does not know the file text,
      // and it arises from `file_text` only in `fileTextFields`. Whoever needs the
      // value finds it through the next extraction run.
      ...(typeof hit._source?.file_code_tokens === "string" ? { file_code_tokens: hit._source.file_code_tokens } : {}),
    });
  }
  return contents;
}

/* ------------------------------------------------------- Schedule (K-012) */

/**
 * Next run at time `HH:MM` (local time) after `from`. The same time today if it is
 * still to come, otherwise tomorrow. "off" schedules nothing.
 *
 * Deliberately a time and not an interval: the reconcile is a nightly run, and a
 * fixed time stays the same point in time across restarts.
 */
export function nextReconcileAt(from: Date, time: string): Date | undefined {
  const match = /^(\d{2}):(\d{2})$/.exec(time.trim());
  if (!match) return undefined;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const next = new Date(from);
  next.setHours(hour, minute, 0, 0);
  if (next.getTime() <= from.getTime()) next.setDate(next.getDate() + 1);
  return next;
}

export interface ReconcileScheduleOptions {
  /** Time from `reconcile.time`; "off" switches the schedule off. */
  time: string;
  /** The run itself (runReconcile with the alias holder). */
  run: () => Promise<unknown>;
  report?: (message: string, error: unknown) => void;
  now?: () => Date;
  setTimer?: (fire: () => void, delayMs: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Time of the last run (ms), for instance from `reconcile.lastRunAt`. */
  lastRunAt?: () => number | undefined;
}

export interface ReconcileSchedule {
  /** Time of the scheduled run; `undefined` with "off". */
  nextAt(): Date | undefined;
  /** Cancels the timer and waits for a running reconcile to finish. */
  close(): Promise<void>;
}


/**
 * Timer for the reconcile. Runs in the indexer, not in the HTTP service: the
 * reconcile writes into the index, and a second writer in the service would shift
 * the load to where requests are answered.
 *
 * An error in the run does not end the schedule: the next run is scheduled anyway,
 * the message goes to `report`. Otherwise the reconcile would stand still forever
 * after a single outage.
 */
export function startReconcileSchedule(options: ReconcileScheduleOptions): ReconcileSchedule {
  const now = options.now ?? (() => new Date());
  const setTimer = options.setTimer ?? ((fire, delayMs) => setTimeout(fire, delayMs));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
  let handle: unknown;
  let planned: Date | undefined;
  let closed = false;
  let inFlight: Promise<void> | undefined;

  const runOnce = (): void => {
    inFlight = (async () => {
      try {
        await options.run();
      } catch (error) {
        // An outage does not end the schedule: otherwise the reconcile would stand
        // still forever after a single error.
        options.report?.("reconcile failed", error);
      }
    })().finally(() => {
      inFlight = undefined;
    });
    void inFlight.then(() => scheduleNext());
  };

  function scheduleNext(): void {
    if (closed) return;
    const next = nextReconcileAt(now(), options.time);
    planned = next;
    if (next === undefined) return;
    handle = setTimer(runOnce, Math.max(0, next.getTime() - now().getTime()));
  }

  // A run is overdue when the last run lies before the last scheduled point in time
  // — not after a fixed deadline. Otherwise a restart shortly after the time (say
  // 03:35 with 03:30) would lose the run of the whole day.
  const slot = nextReconcileAt(now(), options.time);
  const lastSlot = slot === undefined ? undefined : slot.getTime() - 24 * 60 * 60 * 1000;
  const lastRun = options.lastRunAt?.();
  const overdue = lastSlot !== undefined && lastRun !== undefined && lastRun < lastSlot;
  if (overdue) {
    // Overdue: run immediately, then follow the daily schedule again.
    planned = now();
    handle = setTimer(runOnce, 0);
  } else {
    scheduleNext();
  }

  return {
    nextAt: () => planned,
    async close() {
      closed = true;
      if (handle !== undefined) clearTimer(handle);
      // A running reconcile writes and deletes in the index; aborting it in the middle
      // of a room would leave an empty room behind. Wait instead of cutting it off.
      await inFlight;
    },
  };
}
