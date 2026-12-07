// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Initial fill: write all indexable messages into an index, in blocks and with
 * progress.
 *
 * The run only reads and keeps a single block in memory — the holdings can be
 * large, the machine small. Sorting is by `_id`, so that a run reproducibly
 * sees the same order.
 */

import { Client as OpenSearchClient } from "@opensearch-project/opensearch";
import type { Db, MongoClient } from "mongodb";
import type { Settings } from "../config/settings.ts";
import { indexSettingsFor, loadRooms, MESSAGE_COLLECTION } from "./rooms.ts";
import { toIndexDoc, type RcMessage, type RcRoom } from "./transform.ts";

export interface BackfillStats {
  /** Messages read. */
  read: number;
  indexed: number;
  /** Messages that the filter rules exclude. */
  skipped: number;
  batches: number;
  durationMs: number;
  /** 95 % of the bulk requests were faster than this value. */
  p95BatchMs: number;
}

export interface BackfillOptions {
  mongo: MongoClient;
  os: OpenSearchClient;
  settings: Settings;
  index: string;
  batchSize?: number;
  onProgress?: (progress: { indexed: number; total: number }) => void;
}

function percentile(values: number[], fraction: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1);
  return sorted[index] ?? 0;
}

/** Message filter — the one place where it stands. */
export function indexableMessageFilter(rooms: Map<string, RcRoom>): Record<string, unknown> {
  return {
    t: { $exists: false },
    _hidden: { $ne: true },
    rid: { $in: [...rooms.keys()] },
  };
}

export async function runBackfill({
  mongo,
  os,
  settings,
  index,
  batchSize = settings.index.batchSize,
  onProgress,
}: BackfillOptions): Promise<BackfillStats> {
  const db: Db = mongo.db(settings.mongo.db);
  const rooms = await loadRooms(db, settings);
  const filter = indexableMessageFilter(rooms);
  const collection = db.collection<RcMessage>(MESSAGE_COLLECTION);
  const total = await collection.countDocuments(filter);
  const indexSettings = indexSettingsFor(settings);

  const started = Date.now();
  const batchDurations: number[] = [];
  let read = 0;
  let indexed = 0;
  let skipped = 0;
  let batches = 0;
  let buffer: Record<string, unknown>[] = [];

  const flush = async (): Promise<void> => {
    if (buffer.length === 0) return;
    const batchStarted = Date.now();
    const body = buffer.flatMap((doc) => [{ index: { _index: index, _id: doc.id as string } }, doc]);
    const response = await os.bulk({ body, refresh: false });
    if (response.body.errors) {
      const failed = (
        response.body.items as Array<{ index?: { _id?: string; error?: { type?: string } } }>
      ).filter((item) => item.index?.error);
      // Name only type and identifier: the full response contains a preview of
      // the field value, that is real message text in the log.
      throw new Error(
        `Bulk indexing failed (${failed.length}): ${failed[0]?.index?.error?.type ?? "unknown"} at _id ${failed[0]?.index?._id ?? "?"}`,
      );
    }
    indexed += buffer.length;
    batches += 1;
    batchDurations.push(Date.now() - batchStarted);
    buffer = [];
    onProgress?.({ indexed, total });
  };

  const cursor = collection.find(filter, { batchSize }).sort({ _id: 1 });
  for await (const message of cursor) {
    read += 1;
    const doc = toIndexDoc(message, rooms.get(message.rid ?? ""), indexSettings);
    if (doc === null) {
      skipped += 1;
      continue;
    }
    buffer.push(doc as unknown as Record<string, unknown>);
    if (buffer.length >= batchSize) await flush();
  }
  await flush();
  await os.indices.refresh({ index });

  return {
    read,
    indexed,
    skipped,
    batches,
    durationMs: Date.now() - started,
    p95BatchMs: percentile(batchDurations, 0.95),
  };
}
