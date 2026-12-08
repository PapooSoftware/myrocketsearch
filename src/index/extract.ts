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

/**
 * Verdicts of the extractor that are final: the same file fails the same way on
 * every run (unsupported type, no transcription configured, security limit,
 * invalid input, unreadable bytes). A message carrying such a file is marked as
 * processed, otherwise every run would upload the file again.
 */
export type ExtractRefusal =
  | "unsupported-format"
  | "no-transcription"
  | "security-limit"
  | "invalid"
  | "unreadable";

/**
 * The final verdicts by their code in the extractor's `errors[]` (xberg 1.x).
 * Everything else — transport problems, time limits, 5xx, unknown codes — stays a
 * technical failure and is retried: a code we do not know is no reason to give up
 * a file's content.
 */
export const REFUSAL_BY_CODE: Readonly<Record<number, ExtractRefusal>> = {
  1001: "unreadable", // parsing
  // ocr: text recognition gave up on the image, e.g. a photo that needs more
  // image memory than the extractor's security limits allow (1.1.1). The same
  // bytes fail the same way on every run.
  1002: "unreadable",
  1003: "invalid", // validation
  1010: "unsupported-format",
  1013: "no-transcription",
  1016: "security-limit",
};

/** A file the extractor refuses. The verdict, not the answer body, reaches the caller. */
export class ExtractionRefusedError extends Error {
  readonly reason: ExtractRefusal;
  readonly code: number;

  constructor(code: number, reason: ExtractRefusal) {
    super(`The extractor cannot read the file (${reason}, code ${code}).`);
    this.name = "ExtractionRefusedError";
    this.code = code;
    this.reason = reason;
  }
}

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
  if (typeof content !== "string") {
    const codes = errorCodesOf(body);
    for (const code of codes) {
      const reason = REFUSAL_BY_CODE[code];
      if (reason !== undefined) throw new ExtractionRefusedError(code, reason);
    }
    // A code we do not know is retried: it says the file was refused, not why.
    if (codes.length > 0) throw new Error(`The extractor refused the file (code ${codes[0]}); the run retries it.`);
    throw new Error("The extractor answer is not readable.");
  }
  const text = content.trim();
  return text.length > EXTRACT_MAX_TEXT_CHARS ? text.slice(0, EXTRACT_MAX_TEXT_CHARS) : text;
}

/**
 * Codes from the `errors[]` of a 1.x answer. Only the code is read: the message
 * of the extractor can quote file content and must not reach the log.
 */
function errorCodesOf(body: unknown): number[] {
  if (Array.isArray(body)) return [];
  const errors = (body as { errors?: unknown } | null)?.errors;
  if (!Array.isArray(errors)) return [];
  return errors
    .map((entry) => (entry as { code?: unknown } | null)?.code)
    .filter((code): code is number => typeof code === "number");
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
