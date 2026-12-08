// SPDX-License-Identifier: AGPL-3.0-only

/**
 * File content of an uploaded file.
 *
 * Where the bytes come from: Rocket.Chat usually stores uploads in GridFS
 * (collection `rocketchat_uploads` with `rocketchat_uploads.chunks`). We read
 * them over the same read connection as the messages — the extractor only sees
 * bytes, and the indexer holds no credential for Rocket.Chat. If a file lives
 * elsewhere (S3, filesystem), it is skipped and counted; the message hit via
 * name and description is unaffected by that.
 *
 * The OCR language comes from the instance language (`rocketchat_settings`,
 * `_id` `Language`). On Rocket.Chat 8.9 the value is often empty; then the own
 * setting `index.ocrLanguages` applies.
 */

import { GridFSBucket, type Db, type ObjectId } from "mongodb";
import { codeTokensOf } from "../search/code.ts";
import { EXTRACT_MAX_BYTES, ExtractionRefusedError, extractText, type ExtractRefusal } from "./extract.ts";
import { mediaTypeForExtraction } from "./mediatype.ts";
import type { RcMessage } from "./transform.ts";

export const UPLOAD_COLLECTION = "rocketchat_uploads";
export const RC_SETTINGS_COLLECTION = "rocketchat_settings";
/** Storage kind we can read. Everything else is skipped. */
export const GRIDFS_STORE = "GridFS:Uploads";

export interface UploadedFile {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  store: string;
}

interface UploadDoc {
  _id?: string;
  name?: string;
  type?: string;
  size?: number;
  store?: string;
}

export async function loadUpload(db: Db, fileId: string): Promise<UploadedFile | undefined> {
  const doc = await db.collection<UploadDoc>(UPLOAD_COLLECTION).findOne({ _id: fileId });
  if (!doc) return undefined;
  return {
    id: String(doc._id ?? fileId),
    name: typeof doc.name === "string" && doc.name.length > 0 ? doc.name : fileId,
    mimeType: typeof doc.type === "string" && doc.type.length > 0 ? doc.type : "application/octet-stream",
    size: typeof doc.size === "number" ? doc.size : 0,
    store: typeof doc.store === "string" ? doc.store : "",
  };
}

/** The file exceeds the size limit while reading; it is aborted. */
export class UploadTooLargeError extends Error {
  constructor() {
    super("The file is larger than the size limit and is not read.");
    this.name = "UploadTooLargeError";
  }
}

/**
 * Bytes from GridFS. `undefined` when the upload does not live there.
 *
 * `maxBytes` aborts the read as soon as the limit is exceeded: the size given in
 * the storage document may be missing or wrong, and then the memory demand would
 * depend on the file instead of the limit. The caller treats that as "too
 * large".
 */
export async function readUploadBytes(db: Db, fileId: string, maxBytes = EXTRACT_MAX_BYTES): Promise<Buffer | undefined> {
  const bucket = new GridFSBucket(db, { bucketName: UPLOAD_COLLECTION });
  const parts: Buffer[] = [];
  let total = 0;
  try {
    // Rocket.Chat stores uploads under a TEXT identifier; the driver types the
    // identifier as ObjectId. The runtime value is the string, and that is
    // exactly how `files_id` lies in the collection.
    for await (const chunk of bucket.openDownloadStream(fileId as unknown as ObjectId)) {
      const part = Buffer.from(chunk);
      total += part.byteLength;
      // The stream ends with the loop; the parts read drop out of memory on
      // return.
      if (total > maxBytes) throw new UploadTooLargeError();
      parts.push(part);
    }
  } catch (error) {
    // "FileNotFound" means: no such upload in GridFS. Other errors are a real
    // outage and are reported.
    if ((error as { code?: string }).code === "ENOENT" || /FileNotFound/i.test(String((error as Error)?.message))) {
      return undefined;
    }
    throw error;
  }
  return Buffer.concat(parts);
}

/**
 * Mapping of the Rocket.Chat language to the extractor's code (ISO 639-3). The
 * list covers the languages for which Rocket.Chat ships an interface and for
 * which the extractor knows a Tesseract model.
 */
export const OCR_LANGUAGES: Readonly<Record<string, string>> = {
  ar: "ara",
  cs: "ces",
  da: "dan",
  de: "deu",
  el: "ell",
  en: "eng",
  es: "spa",
  fi: "fin",
  fr: "fra",
  he: "heb",
  hi: "hin",
  hu: "hun",
  it: "ita",
  ja: "jpn",
  ko: "kor",
  nl: "nld",
  no: "nor",
  pl: "pol",
  pt: "por",
  ro: "ron",
  ru: "rus",
  sv: "swe",
  tr: "tur",
  uk: "ukr",
  zh: "chi_sim",
};

/** Language for the OCR: the instance language, otherwise the own setting. */
export function ocrLanguageFor(instanceLanguage: string | undefined, fallback: string): string {
  const tag = (instanceLanguage ?? "").trim().toLowerCase();
  if (tag.length === 0) return fallback;
  // "de-DE" and "de_DE" carry the language in the first segment.
  const base = tag.split(/[-_]/)[0] ?? "";
  return OCR_LANGUAGES[base] ?? fallback;
}

/** Instance language from the settings collection; `undefined` when empty. */
export async function rcLanguage(
  db: Db,
  report?: (message: string, error?: unknown) => void,
): Promise<string | undefined> {
  try {
    const doc = await db.collection<{ _id?: string; value?: unknown }>(RC_SETTINGS_COLLECTION).findOne({ _id: "Language" });
    return typeof doc?.value === "string" && doc.value.trim().length > 0 ? doc.value : undefined;
  } catch (error) {
    // A failure here does not change the result (the fallback applies), but it
    // belongs in the log: otherwise extraction would silently run with the wrong
    // language and the report would claim success.
    report?.("instance language not readable", error);
    return undefined;
  }
}

/** File identifiers of a message: its own file and the files of the attachments. */
export function fileIdsOf(message: RcMessage): string[] {
  const ids = [
    message.file?._id,
    ...(message.attachments ?? []).flatMap((attachment) => [attachment.fileId, fileIdFromLink(attachment.title_link)]),
  ].filter((id): id is string => typeof id === "string" && id.length > 0);
  return [...new Set(ids)];
}

/**
 * Identifier from an attachment link. Rocket.Chat does not write the file of an
 * attachment as a field, but into the path (`/file-upload/<id>/<name>`).
 *
 * Only RELATIVE links count. The author of the message sets `title_link`
 * freely: with an absolute address `https://fremd.example/file-upload/<id>/…`
 * one could otherwise pull the content of a foreign, unshared file into one's
 * own message — the index filters rooms on the document, not on the source of
 * the bytes.
 */
export function fileIdFromLink(link: string | undefined): string | undefined {
  if (typeof link !== "string" || !link.startsWith("/")) return undefined;
  const match = /^\/(?:file-upload|ufs\/[^/]+)\/([A-Za-z0-9_-]{2,64})(?:\/|$)/.exec(link);
  return match?.[1];
}

/**
 * The two fields for the content of a file.
 *
 * `file_text` is the searchable text; `file_text_preview` is the first few
 * characters of it for the excerpt and the heading. Separated because a hit
 * response would otherwise send the complete file content along: search reads
 * only the beginning, the field for search stays in the index.
 */
export const PREVIEW_CHARS = 4_000;

/**
 * The fields from the extracted text.
 *
 * `file_code_tokens` is added here and not in the message: the file content
 * exists only after extraction, and both ways there — the change stream and the
 * backfill — go through this function. Only when the text contains one of the
 * code characters, otherwise the growth of the index would be without use.
 */
export function fileTextFields(text: string): {
  file_text: string;
  file_text_preview: string;
  file_code_tokens?: string;
} {
  const codeTokens = codeTokensOf(text);
  return {
    file_text: text,
    file_text_preview: text.slice(0, PREVIEW_CHARS),
    ...(codeTokens.length > 0 ? { file_code_tokens: codeTokens.join(" ") } : {}),
  };
}

/** Why a file contributed no text. The extraction verdicts are final, `failed` is retried. */
export type FileTextReason =
  | "missing"
  | "not-in-gridfs"
  | "too-large"
  | "empty"
  | "failed"
  | ExtractRefusal;

export interface FileTextOutcome {
  text?: string;
  reason?: FileTextReason;
}

export interface FileTextOptions {
  db: Db;
  upload: UploadedFile;
  /** Empty means: extraction off. */
  endpoint: string;
  language: string;
  timeoutMs?: number;
  maxBytes?: number;
  fetch?: typeof fetch;
  /** Tests only: bytes instead of GridFS. */
  readBytes?: (db: Db, fileId: string) => Promise<Buffer | undefined>;
  report?: (message: string, error?: unknown) => void;
}

/**
 * Text of a file, or the reason why there is none. Never throws: a failed
 * extraction keeps the message findable via name and description, it is no
 * reason to stop indexing.
 */
export async function fileTextForUpload(options: FileTextOptions): Promise<FileTextOutcome> {
  const { upload } = options;
  if (upload.store !== GRIDFS_STORE) return { reason: "not-in-gridfs" };
  const maxBytes = options.maxBytes ?? EXTRACT_MAX_BYTES;
  if (upload.size > maxBytes) return { reason: "too-large" };
  // Before the read: a file that is not sent costs neither the GridFS read nor a
  // waiting extractor. The claimed type is not what the extractor reads by.
  const mediaType = mediaTypeForExtraction(upload.name, upload.mimeType);
  if (mediaType === undefined) return { reason: "no-transcription" };

  const read = options.readBytes ?? ((db: Db, fileId: string) => readUploadBytes(db, fileId, maxBytes));
  let bytes: Buffer | undefined;
  try {
    bytes = await read(options.db, upload.id);
  } catch (error) {
    if (error instanceof UploadTooLargeError) return { reason: "too-large" };
    options.report?.(`file ${upload.id} not readable`, error);
    return { reason: "failed" };
  }
  if (bytes === undefined) return { reason: "missing" };
  if (bytes.byteLength > maxBytes) return { reason: "too-large" };

  try {
    const text = await extractText({
      endpoint: options.endpoint,
      bytes,
      filename: upload.name,
      mimeType: mediaType,
      language: options.language,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    });
    return text.length > 0 ? { text } : { reason: "empty" };
  } catch (error) {
    // A verdict is no failure: the file keeps its state "no text" and the next
    // run does not upload it again.
    if (error instanceof ExtractionRefusedError) return { reason: error.reason };
    options.report?.(`extraction for ${upload.id} failed`, error);
    return { reason: "failed" };
  }
}
