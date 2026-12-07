// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Follow-up run for file contents (K-043): every message whose file has no text in
 * the index yet is extracted afterwards and added through `_update`.
 *
 * The import path stays untouched by this — the first fill keeps writing only the
 * message's details, and this run fetches the content afterwards. The import
 * duration therefore does not change, and an outage of the extractor does not hold
 * up the build.
 *
 * The language is read once per run and named in the report.
 */

import type { Client as OpenSearchClient } from "@opensearch-project/opensearch";
import type { Db, MongoClient } from "mongodb";
import type { Settings } from "../config/settings.ts";
import { fileIdsOf, fileTextFields, fileTextForUpload, loadUpload, ocrLanguageFor, rcLanguage } from "./filetext.ts";
import { codeTokenFieldsMapped, contentFieldsMapped } from "./mapping.ts";
import { MESSAGE_COLLECTION } from "./rooms.ts";
import type { RcMessage } from "./transform.ts";

export interface ExtractionStats {
  /** Messages with a file and without content in the index. */
  candidates: number;
  /** Messages to which a text was added. */
  updated: number;
  /** Files with text (also from the run's cache). */
  extracted: number;
  /** Messages that were marked as processed without content. */
  marked: number;
  /** File without text: image without writing, empty scan, unreadable. */
  empty: number;
  tooLarge: number;
  notInGridfs: number;
  missing: number;
  failed: number;
  /** OCR language actually used. */
  language: string;
  durationMs: number;
  /** Average extraction duration per file in milliseconds. */
  averageFileMs: number;
}

export interface ExtractionOptions {
  mongo: MongoClient;
  os: OpenSearchClient;
  settings: Settings;
  /** Target index; without it the index that the alias currently serves. */
  index: string;
  /** Only the first N messages (for a short trial run). */
  limit?: number;
  /** Override the language; without it from instance language and setting. */
  language?: string;
  report?: (message: string, error?: unknown) => void;
}

interface CandidateHit {
  _id?: unknown;
  _source?: { id?: unknown };
}

export async function runExtraction(options: ExtractionOptions): Promise<ExtractionStats> {
  const { mongo, os, settings, index } = options;
  const started = Date.now();
  if (settings.index.extractUrl.length === 0) {
    throw new Error("index.extractUrl is empty: content extraction is switched off.");
  }
  const db: Db = mongo.db(settings.mongo.db);
  const language = options.language ?? ocrLanguageFor(await rcLanguage(db, options.report), settings.index.ocrLanguages);
  // An index from before K-043 receives the fields dynamically, that is without a
  // German analyzer: the run reports that instead of silently matching worse.
  if (!(await contentFieldsMapped(os, index))) {
    options.report?.("index without content fields (file_text): a rebuild with the current mapping is needed");
  }
  // K-071: the same run writes `file_code_tokens`. If the field is not in the
  // index, it arises dynamically with the standard analyzer — the file content
  // would then be findable only as a bare word, and a second run no longer touches
  // the message (it already carries `file_text`).
  if ((await codeTokenFieldsMapped(os, index)) === false) {
    options.report?.("index without a field for code strings (code_tokens): a rebuild with the current mapping is needed");
  }

  const stats: ExtractionStats = {
    candidates: 0,
    updated: 0,
    extracted: 0,
    marked: 0,
    empty: 0,
    tooLarge: 0,
    notInGridfs: 0,
    missing: 0,
    failed: 0,
    language,
    durationMs: 0,
    averageFileMs: 0,
  };
  /** Text per file; the same file hangs on several messages. */
  const cache = new Map<string, string | null>();
  /** Upper bound as in the event stream: the run should not grow with the stock. */
  const MAX_CACHED_FILES = 5_000;
  const durations: number[] = [];
  const pageSize = 200;
  let after: string | undefined;

  for (;;) {
    const body: Record<string, unknown> = {
      size: pageSize,
      _source: ["id"],
      query: {
        bool: {
          filter: [{ term: { has_file: true } }],
          must_not: [{ exists: { field: "file_text" } }],
        },
      },
      sort: [{ id: { order: "asc" } }],
      ...(after !== undefined ? { search_after: [after] } : {}),
    };
    const response = await os.search({ index, body });
    const hits = ((response.body as { hits?: { hits?: unknown } }).hits?.hits ?? []) as CandidateHit[];
    if (hits.length === 0) break;

    for (const hit of hits) {
      if (options.limit !== undefined && stats.candidates >= options.limit) break;
      const messageId = String(hit._source?.id ?? hit._id ?? "");
      if (messageId.length === 0) continue;
      stats.candidates += 1;

      const message = await db
        .collection<RcMessage>(MESSAGE_COLLECTION)
        .findOne({ _id: messageId }, { projection: { _id: 1, file: 1, attachments: 1 } });
      if (!message) continue;

      const texts: string[] = [];
      /** A failed attempt is temporary: the message stays a candidate. */
      let retry = false;
      for (const fileId of fileIdsOf(message)) {
        if (!cache.has(fileId)) {
          const fileStarted = Date.now();
          const upload = await loadUpload(db, fileId);
          if (upload === undefined) {
            cache.set(fileId, null);
            stats.missing += 1;
            continue;
          }
          const outcome = await fileTextForUpload({
            db,
            upload,
            endpoint: settings.index.extractUrl,
            language,
            report: options.report,
          });
          cache.set(fileId, outcome.text ?? null);
          durations.push(Date.now() - fileStarted);
          if (outcome.reason === undefined) stats.extracted += 1;
          else if (outcome.reason === "empty") stats.empty += 1;
          else if (outcome.reason === "too-large") stats.tooLarge += 1;
          else if (outcome.reason === "not-in-gridfs") stats.notInGridfs += 1;
          else if (outcome.reason === "missing") stats.missing += 1;
          else {
            stats.failed += 1;
            retry = true;
          }
          while (cache.size > MAX_CACHED_FILES) {
            const oldest = cache.keys().next().value;
            if (oldest === undefined) break;
            cache.delete(oldest);
          }
        }
        const text = cache.get(fileId);
        if (typeof text === "string" && text.length > 0) texts.push(text);
      }

      // Write anyway without text, as long as nothing failed: an empty value means
      // "processed, no content" and takes the message out of the candidate set.
      // Otherwise every run would again pass over all images without writing and
      // all messages whose file no longer exists.
      if (texts.length === 0 && retry) continue;
      const fields = texts.length > 0 ? fileTextFields(texts.join("\n\n")) : { file_text: "", file_text_preview: "", file_code_tokens: "" };
      // A message deleted during the run is no reason to abort.
      await os.update({ index, id: messageId, body: { doc: fields }, refresh: false }, { ignore: [404] });
      if (texts.length > 0) stats.updated += 1;
      else stats.marked += 1;
    }

    const last = hits[hits.length - 1]?._source?.id ?? hits[hits.length - 1]?._id;
    if (typeof last !== "string") break;
    // Without a new anchor the loop would keep going on the same page; a file whose
    // message carries no `id` field in the index must not hold up the run.
    if (last === after) break;
    after = last;
    if (hits.length < pageSize) break;
    if (options.limit !== undefined && stats.candidates >= options.limit) break;
  }

  await os.indices.refresh({ index });
  stats.durationMs = Date.now() - started;
  stats.averageFileMs =
    durations.length === 0 ? 0 : Math.round(durations.reduce((sum, value) => sum + value, 0) / durations.length);
  return stats;
}
