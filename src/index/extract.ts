// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Calling the extractor (K-043).
 *
 * The extractor is a service of its own (Xberg, formerly Kreuzberg) with the
 * server mode `POST /extract`: multipart with the field `files`, the answer is a
 * list of results with `content`. It only ever sees the bytes of the file — the
 * Rocket.Chat credentials stay with us, because we read the file from the
 * database ourselves.
 *
 * Two things are not negotiable here:
 * 1. The error text names status and cause, never the answer body: otherwise
 *    file content ends up in the log.
 * 2. Every call has a time limit. A hanging extractor must not stall the whole
 *    indexing.
 */

/** Name of the multipart field; that is what the server mode of the extractor expects. */
export const EXTRACT_FIELD = "files";
/** Time limit per file (K-043: 60 s). */
export const EXTRACT_TIMEOUT_MS = 60_000;
/**
 * Time limit in the event stream. Shorter than in the backfill, because the
 * extraction runs before the write here: a hanging extractor must not stall the
 * indexer for minutes (a backlog beyond the oplog window would otherwise force a
 * full rebuild).
 */
export const EXTRACT_LIVE_TIMEOUT_MS = 20_000;
/** Size limit per file (K-043: 20 MB); beyond it only name and description. */
export const EXTRACT_MAX_BYTES = 20 * 1024 * 1024;
/**
 * Upper bound for the text taken over from a file.
 *
 * A PDF with a text layer easily yields several megabytes of text; in the index
 * it serves retrieval, not reading, and a snippet is 240 characters long. The
 * cap keeps the index small and the memory of the indexer in bounds, even when
 * the extractor returns more than expected.
 */
export const EXTRACT_MAX_TEXT_CHARS = 1_000_000;

export interface ExtractOptions {
  /** Address of the extractor without a path, e.g. `http://xberg:8000`. */
  endpoint: string;
  bytes: Uint8Array;
  filename: string;
  mimeType: string;
  /** OCR language as the extractor spells it; empty means: no preset. */
  language: string;
  timeoutMs?: number;
  maxBytes?: number;
  /** Tests only: own fetch. */
  fetch?: typeof fetch;
}

export function extractUrl(endpoint: string): string {
  return `${endpoint.replace(/\/+$/, "")}/extract`;
}

function isTimeout(error: unknown): boolean {
  const name = (error as { name?: string })?.name;
  // Only our own abort signals: a message with "timeout" in its text can also be
  // a DNS or TLS error, and then the cause in the log would be wrong.
  return name === "TimeoutError" || name === "AbortError";
}

/**
 * Fetches the text of a file from the extractor. Returns `""` when the extractor
 * recognizes no text; throws on a technical failure.
 */
export async function extractText(options: ExtractOptions): Promise<string> {
  const maxBytes = options.maxBytes ?? EXTRACT_MAX_BYTES;
  if (options.bytes.byteLength > maxBytes) {
    throw new Error(
      `The file is larger than ${(maxBytes / (1024 * 1024)).toFixed(0)} MB and is not extracted.`,
    );
  }

  const form = new FormData();
  form.set(EXTRACT_FIELD, new Blob([options.bytes], { type: options.mimeType }), options.filename);
  const language = options.language.trim();
  if (language.length > 0) form.set("config", JSON.stringify({ ocr: { language } }));

  const call = options.fetch ?? fetch;
  let response: Response;
  try {
    response = await call(extractUrl(options.endpoint), {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(options.timeoutMs ?? EXTRACT_TIMEOUT_MS),
    });
  } catch (error) {
    if (isTimeout(error)) throw new Error("The extractor exceeded its time limit.");
    throw new Error(`The extractor is not reachable (${(error as Error).message}).`);
  }
  if (!response.ok) throw new Error(`The extractor answered with status ${response.status}.`);
  // An answer body far beyond the text limit points at a wrong recipient (or a
  // compromised extractor); pulling it fully into memory first would be the
  // actual damage.
  const announced = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(announced) && announced > EXTRACT_MAX_TEXT_CHARS * 20) {
    throw new Error("The extractor answer is too large.");
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error("The extractor answer is not readable.");
  }
  const first = firstResult(body);
  const content = first?.content;
  if (typeof content !== "string") throw new Error("The extractor answer is not readable.");
  const text = content.trim();
  return text.length > EXTRACT_MAX_TEXT_CHARS ? text.slice(0, EXTRACT_MAX_TEXT_CHARS) : text;
}

/**
 * First result from the answer. Both shapes are in circulation: version 1.x
 * answers `{ results: [...], summary: {...} }`, version 4.x with a bare list.
 * Both are read, so an image change does not force a code change.
 */
function firstResult(body: unknown): { content?: unknown } | undefined {
  if (Array.isArray(body)) return body[0] as { content?: unknown } | undefined;
  const results = (body as { results?: unknown } | null)?.results;
  return Array.isArray(results) ? (results[0] as { content?: unknown } | undefined) : undefined;
}
