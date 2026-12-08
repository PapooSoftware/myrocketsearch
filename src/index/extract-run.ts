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
import {
  fileIdsOf,
  fileTextFields,
  fileTextForUpload,
  loadUpload,
  ocrLanguageFor,
  rcLanguage,
  type FileTextReason,
} from "./filetext.ts";
import { codeTokenFieldsMapped, contentFieldsMapped } from "./mapping.ts";
import { describeOpenSearchFailure, withOpenSearchRetry } from "./opensearch-retry.ts";
import { MESSAGE_COLLECTION } from "./rooms.ts";
import type { RcMessage } from "./transform.ts";

/**
 * Messages in a row whose write is refused before the run gives up: a node that
 * rejects five writes in a row is broken, and waiting a minute per remaining
 * message would turn one outage into hours.
 */
const MAX_CONSECUTIVE_WRITE_FAILURES = 5;

/** Counters by reason for "no text"; `failed` is the only one that is retried. */
type ReasonCounter =
  | "empty"
  | "tooLarge"
  | "notInGridfs"
  | "missing"
  | "unsupportedFormat"
  | "noTranscription"
  | "securityLimit"
  | "invalid"
  | "unreadable"
  | "failed";

const REASON_COUNTER: Readonly<Record<FileTextReason, ReasonCounter>> = {
  empty: "empty",
  "too-large": "tooLarge",
  "not-in-gridfs": "notInGridfs",
  missing: "missing",
  "unsupported-format": "unsupportedFormat",
  "no-transcription": "noTranscription",
  "security-limit": "securityLimit",
  invalid: "invalid",
  unreadable: "unreadable",
  failed: "failed",
};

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
  /** The extractor does not read this type at all (xberg 1010). */
  unsupportedFormat: number;
  /** Audio or video without transcription configured (xberg 1013). */
  noTranscription: number;
  /** Refused by the extractor's own safety limits (xberg 1016). */
  securityLimit: number;
  /** The extractor judged the input invalid (xberg 1003). */
  invalid: number;
  /** The bytes could not be parsed (xberg 1001). */
  unreadable: number;
  /** Technical failure, time limit, unknown verdict: retried on the next run. */
  failed: number;
  /** Messages whose content could not be written into the index; retried on the next run. */
  notWritten: number;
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
  /** Tests only: own waiting between OpenSearch retries. */
  retrySleep?: (ms: number) => Promise<void>;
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
    unsupportedFormat: 0,
    noTranscription: 0,
    securityLimit: 0,
    invalid: 0,
    unreadable: 0,
    failed: 0,
    notWritten: 0,
    language,
    durationMs: 0,
    averageFileMs: 0,
  };
  const retryOptions = {
    report: options.report,
    ...(options.retrySleep === undefined ? {} : { sleep: options.retrySleep }),
  };
  /** Text per file; the same file hangs on several messages. */
  const cache = new Map<string, string | null>();
  /** Upper bound as in the event stream: the run should not grow with the stock. */
  const MAX_CACHED_FILES = 5_000;
  const durations: number[] = [];
  const pageSize = 200;
  let after: string | undefined;
  let consecutiveWriteFailures = 0;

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
    let hits: CandidateHit[];
    try {
      const response = await withOpenSearchRetry(() => os.search({ index, body }), retryOptions);
      hits = ((response.body as { hits?: { hits?: unknown } }).hits?.hits ?? []) as CandidateHit[];
    } catch (error) {
      // Without the query there is no next page. What was written stays written;
      // the next run picks up the rest. One sentence, not a stack.
      throw new Error(
        `OpenSearch did not answer the query on ${index} (${describeOpenSearchFailure(error)}): ` +
          `the run stops here, the next one continues.`,
      );
    }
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
          else {
            stats[REASON_COUNTER[outcome.reason]] += 1;
            // Only a technical failure is retried. A verdict is final: the file
            // is not sent again on the next run.
            if (outcome.reason === "failed") retry = true;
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
      try {
        await withOpenSearchRetry(
          () => os.update({ index, id: messageId, body: { doc: fields }, refresh: false }, { ignore: [404] }),
          retryOptions,
        );
      } catch (error) {
        // The write did not get through even with pauses: the message stays
        // without `file_text` and the next run takes it up again.
        consecutiveWriteFailures += 1;
        stats.notWritten += 1;
        options.report?.(`content of message ${messageId} not written (${describeOpenSearchFailure(error)})`);
        if (consecutiveWriteFailures >= MAX_CONSECUTIVE_WRITE_FAILURES) {
          throw new Error(
            `OpenSearch refused ${consecutiveWriteFailures} writes in a row ` +
              `(${describeOpenSearchFailure(error)}): the run stops here. ` +
              `What was written stays; the next run continues.`,
          );
        }
        continue;
      }
      consecutiveWriteFailures = 0;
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

  try {
    await withOpenSearchRetry(() => os.indices.refresh({ index }), retryOptions);
  } catch (error) {
    // The content is written either way; without the refresh it becomes
    // visible a moment later, which is no reason to fail the run.
    options.report?.("the index did not answer the final refresh", error);
  }
  stats.durationMs = Date.now() - started;
  stats.averageFileMs =
    durations.length === 0 ? 0 : Math.round(durations.reduce((sum, value) => sum + value, 0) / durations.length);
  return stats;
}
