// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Which media type an upload is offered to the extractor with.
 *
 * Rocket.Chat stores the type the uploading client claimed, and clients claim
 * all sorts of things: `application/force-download` for a plain .txt,
 * `application/x-php` for a .php file, an empty string when the browser did not
 * know better. The extractor decides from that type alone which reader it takes,
 * so an unsupported type is refused (xberg 1010) although the content is plain
 * text. Measured against xberg 1.3.2 (the shipped image): `text/plain` is
 * accepted for every text-like file, while `application/x-php`,
 * `application/sql`, `text/css`, `text/x-log`, `text/javascript` and
 * `application/typescript` are refused.
 *
 * Therefore the extension decides for text, not the claimed type. Audio and video
 * are not sent at all: without transcription configured they can only produce a
 * refusal (xberg 1013), and skipping them before the upload saves the read from
 * GridFS.
 */

/** Types that say nothing about the content. */
const UNKNOWN_TYPES = new Set([
  "",
  "application/force-download",
  "application/octet-stream",
  "application/download",
  "application/x-download",
  "binary/octet-stream",
]);

/**
 * Replacement for an unknown type with a non-text extension: the extractor then
 * sniffs the content (a DOCX stored without a type is still read).
 */
const SNIFFED_TYPE = "application/octet-stream";

/** Type every text-like file is accepted as. */
const TEXT_TYPE = "text/plain";

/**
 * Extensions whose content is text, with the type the extractor accepts for
 * them. Almost everything goes as text/plain: that is the one type the shipped
 * extractor accepts for all of them, while the usual code types
 * (application/x-php, application/sql, text/css, text/x-log, text/javascript,
 * application/typescript) are refused. The format readers it also accepts
 * (text/csv, application/json, application/xml, application/yaml,
 * message/rfc822, text/markdown) are deliberately NOT used: they bring limits of
 * their own — a CSV beyond 100,000 table cells and deeply nested JSON are
 * refused — and only `content` reaches the index anyway, so the reader buys
 * nothing for search but adds a way to lose the file's text.
 *
 * HTML is the exception: read as markup, the tags are stripped and the index does
 * not match the word "div".
 *
 * `svg` counts as text: an image reader would find no writing in a vector
 * graphic, the markup itself is searchable. `ts` is TypeScript, not an MPEG
 * transport stream.
 */
const TEXT_EXTENSIONS: Readonly<Record<string, string>> = {
  txt: TEXT_TYPE,
  text: TEXT_TYPE,
  log: TEXT_TYPE,
  tsv: TEXT_TYPE,
  csv: TEXT_TYPE,
  md: TEXT_TYPE,
  markdown: TEXT_TYPE,
  rst: TEXT_TYPE,
  adoc: TEXT_TYPE,
  json: TEXT_TYPE,
  jsonl: TEXT_TYPE,
  ndjson: TEXT_TYPE,
  xml: TEXT_TYPE,
  yml: TEXT_TYPE,
  yaml: TEXT_TYPE,
  toml: TEXT_TYPE,
  ini: TEXT_TYPE,
  cfg: TEXT_TYPE,
  conf: TEXT_TYPE,
  properties: TEXT_TYPE,
  js: TEXT_TYPE,
  mjs: TEXT_TYPE,
  cjs: TEXT_TYPE,
  jsx: TEXT_TYPE,
  ts: TEXT_TYPE,
  tsx: TEXT_TYPE,
  css: TEXT_TYPE,
  scss: TEXT_TYPE,
  less: TEXT_TYPE,
  php: TEXT_TYPE,
  sql: TEXT_TYPE,
  sh: TEXT_TYPE,
  bash: TEXT_TYPE,
  py: TEXT_TYPE,
  rb: TEXT_TYPE,
  pl: TEXT_TYPE,
  go: TEXT_TYPE,
  java: TEXT_TYPE,
  kt: TEXT_TYPE,
  c: TEXT_TYPE,
  h: TEXT_TYPE,
  cpp: TEXT_TYPE,
  hpp: TEXT_TYPE,
  cs: TEXT_TYPE,
  rs: TEXT_TYPE,
  swift: TEXT_TYPE,
  scala: TEXT_TYPE,
  lua: TEXT_TYPE,
  r: TEXT_TYPE,
  diff: TEXT_TYPE,
  patch: TEXT_TYPE,
  svg: TEXT_TYPE,
  eml: TEXT_TYPE,
  mbox: TEXT_TYPE,
  vcf: TEXT_TYPE,
  ics: TEXT_TYPE,
  html: "text/html",
  htm: "text/html",
  xhtml: "text/html",
};

/** Extensions that carry audio or video; not extracted, no transcription configured. */
const AUDIO_VIDEO_EXTENSIONS = new Set([
  "mp3",
  "mp2",
  "ogg",
  "oga",
  "opus",
  "wav",
  "flac",
  "m4a",
  "aac",
  "wma",
  "amr",
  "aiff",
  "aif",
  "alac",
  "mid",
  "midi",
  "mp4",
  "m4v",
  "mkv",
  "webm",
  "ogv",
  "avi",
  "mov",
  "wmv",
  "flv",
  "mpg",
  "mpeg",
  "3gp",
  "3g2",
  "vob",
]);

/** Lowercase extension of a file name; empty without one. */
function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot < 0 || dot === name.length - 1) return "";
  return name.slice(dot + 1).toLowerCase();
}

/** Type without parameters (`text/plain; charset=utf-8`) and lowercase. */
function normalizeType(value: string): string {
  return (value.split(";")[0] ?? "").trim().toLowerCase();
}

/** Type for a text extension; `undefined` when the extension is not in the table. */
function textTypeOf(extension: string): string | undefined {
  // Own member only: the extension comes from the file name, and "constructor"
  // or "__proto__" would otherwise resolve to Object.prototype.
  return Object.prototype.hasOwnProperty.call(TEXT_EXTENSIONS, extension)
    ? TEXT_EXTENSIONS[extension]
    : undefined;
}

/**
 * Media type for the extraction, or `undefined` when the file must not be sent
 * (audio, video — there is no transcription).
 */
export function mediaTypeForExtraction(name: string, storedType: string): string | undefined {
  const extension = extensionOf(name);
  const textType = textTypeOf(extension);
  if (textType !== undefined) return textType;
  const type = normalizeType(storedType);
  if (type.length > 0 && (type.startsWith("audio/") || type.startsWith("video/"))) return undefined;
  if (AUDIO_VIDEO_EXTENSIONS.has(extension)) return undefined;
  if (UNKNOWN_TYPES.has(type)) return SNIFFED_TYPE;
  return type;
}
