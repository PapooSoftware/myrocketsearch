// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Operational status (plan section 9, operations): documents in the index, lag
 * of the stream, last reconcile. The numbers come from MongoDB, OpenSearch and
 * the own store — none of them is estimated.
 */

import { Client as OpenSearchClient } from "@opensearch-project/opensearch";
import type { MongoClient } from "mongodb";
import type { Settings } from "../config/settings.ts";
import type { SettingsStore } from "../config/store.ts";
import type { LangProfile } from "./language.ts";
import { aliasHolders } from "./alias.ts";
import { indexableMessageFilter } from "./backfill.ts";
import { readBuildProgress, type BuildProgress } from "./build.ts";
import { indexLanguage } from "./mapping.ts";
import { loadRooms, MESSAGE_COLLECTION } from "./rooms.ts";
import { LAST_EVENT_KEY, RESUME_KEY } from "./stream.ts";
import { RECONCILE_RESULT_KEY, RECONCILE_RUN_KEY } from "./reconcile.ts";

export interface StatusReport {
  alias: string;
  index: string | null;
  /**
   * The analyzer profile of the index (K-096): what is configured and what the
   * index under the alias was built with. `built: null` means it could not be
   * read — an old index without a language analyzer, or no reachable mapping.
   */
  language: { configured: string; built: string | null };
  /** Indices under the alias name that do not serve the alias (orphans). */
  orphans: string[];
  documents: number;
  mongo: { expectedDocuments: number; rooms: number };
  stream: { resumeToken: boolean; lastEventAt: string | null; lagSeconds: number | null; backlog: number };
  lastReconcile: { at: string | null; reports: number | null; error: string | null };
  /**
   * The first build in progress (K-100); `null` means "none". It is here because
   * the indexer runs it and the status card should show it.
   */
  build: BuildProgress | null;
}

export interface StatusOptions {
  mongo: MongoClient;
  os: OpenSearchClient;
  settings: Settings;
  store: SettingsStore;
}

export async function collectStatus({ mongo, os, settings, store }: StatusOptions): Promise<StatusReport> {
  const db = mongo.db(settings.mongo.db);
  const rooms = await loadRooms(db, settings);
  const expectedDocuments = await db.collection(MESSAGE_COLLECTION).countDocuments(indexableMessageFilter(rooms));

  const holders = await aliasHolders(os, settings.index.alias);
  const index = holders[0] ?? null;
  let documents = 0;
  if (index) {
    const count = await os.count({ index });
    documents = (count.body as { count: number }).count;
  }
  // The language of the index lives in its mapping; an old index without a
  // language analyzer reports "unknown", not "wrong". A read error must not make
  // the operational status unusable — it is "unknown" here as well.
  let built: LangProfile | undefined;
  try {
    built = index === null ? undefined : await indexLanguage(os, index);
  } catch {
    built = undefined;
  }

  // Orphans: indices that stay behind after an aborted run. They cost space and
  // make the next version number harder to read; they are deleted by hand, not
  // by the status.
  let orphans: string[] = [];
  try {
    const pattern = new RegExp(`^${settings.index.alias}-v\\d+$`);
    const response = await os.indices.get({ index: `${settings.index.alias}-v*` });
    orphans = Object.keys(response.body as Record<string, unknown>).filter(
      (name) => pattern.test(name) && name !== index,
    );
  } catch {
    // No index with a matching name: then there are no orphans either.
    orphans = [];
  }

  const lastEventAt = store.get(LAST_EVENT_KEY) ?? null;
  const lagSeconds = lastEventAt ? Math.max(0, Math.round((Date.now() - Date.parse(lastEventAt)) / 1000)) : null;
  const reconcileResult = store.get(RECONCILE_RESULT_KEY);
  let reconcileReports: number | null = null;
  let reconcileError: string | null = null;
  if (reconcileResult) {
    try {
      const parsed = JSON.parse(reconcileResult) as { reports: number; error?: unknown };
      reconcileReports = parsed.reports;
      // A failed run stays visible: otherwise the status would keep showing the
      // last successful run (K-012).
      reconcileError = typeof parsed.error === "string" ? parsed.error : null;
    } catch {
      // A corrupted value in the store must not make the operations report
      // unusable; it then reports "unknown".
      reconcileReports = null;
    }
  }

  return {
    alias: settings.index.alias,
    index,
    language: { configured: settings.index.language, built: built ?? null },
    orphans,
    documents,
    mongo: { expectedDocuments, rooms: rooms.size },
    stream: {
      resumeToken: store.get(RESUME_KEY) !== undefined,
      lastEventAt,
      lagSeconds,
      backlog: expectedDocuments - documents,
    },
    lastReconcile: {
      at: store.get(RECONCILE_RUN_KEY) ?? null,
      reports: reconcileReports,
      error: reconcileError,
    },
    // A read error on the lock must not make the operations report unusable; it
    // then reports "no build".
    build: await readBuildProgress(os, settings.index.alias).catch(() => null),
  };
}
