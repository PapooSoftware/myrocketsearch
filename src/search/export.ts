// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Export of the hit list.
 *
 * A second reading direction on the same query: `prepareSearch` and
 * `buildExportBody` come from src/search/query.ts, so that filters, sorting and
 * access control are not interpreted twice. All that stands here is what makes a
 * row out of a hit and how the rows get into a file.
 *
 * Three rules determine the structure:
 *
 * 1. **Page by page.** Fetched in pages of 500 rows with `search_after`; the
 *    file grows while it is being sent. Never the full content in memory — the
 *    limit of 5,000 rows keeps the file small as well, but it is the limit of
 *    the file, not that of the memory.
 * 2. **Rights per row.** The query already carries the access control; every
 *    row is still checked against the permitted rooms and the blocklist before
 *    it is written. A row that does not get through there does not come into
 *    being.
 * 3. **The limit announces itself.** Above 5,000 hits nothing is cut off
 *    silently: the file carries a note, and the response names the number of
 *    hits in a header line of its own.
 */

import type { UserContext } from "../auth/user.ts";
import { personLabel, USERNAMES_ONLY } from "../users/names.ts";
import { GERMAN_EXPORT } from "./exportTexts.de.ts";
import { escapeHtml } from "./highlight.ts";
import {
  buildExportBody,
  nearnessOf,
  prepareSearch,
  roomNameOf,
  searchRunner,
  totalOf,
  type RawBody,
  type RawHit,
  type SearchDeps,
  type SearchRequest,
} from "./query.ts";

/** The formats the endpoint knows; `csv` is the default. */
export const EXPORT_FORMATS = ["csv", "md", "json"] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];
export type ExportLanguage = "de" | "en";

/** Maximum number of rows per file. Above that: a note in the file, no silent end. */
export const EXPORT_MAX_ROWS = 5_000;
/**
 * Rows per fetch from the index. 500 keeps a response small and the number of
 * fetches low; lower would be more network traffic, higher more memory per
 * page.
 */
const EXPORT_PAGE_SIZE = 500;
/**
 * Cap on the number of fetches. Ten pages carry the limit; the rest is air for
 * rows that the rights check discards. Without this cap the end of the loop
 * would hang on the assumption that the query delivers as many rows as it
 * reports — a bound that hangs on an assumption about the index is none.
 */
const EXPORT_MAX_PAGES = 20;
/** Length of the text per row; longer is not readable as evidence. */
export const EXPORT_TEXT_LIMIT = 1_000;

export interface ExportOptions {
  user: UserContext;
  request: SearchRequest;
  format: ExportFormat;
  /** Language of the header and the note; without it English (the base language). */
  language?: ExportLanguage;
}

export interface ExportStream {
  /** Hits in total — not the number of rows in the file. */
  total: number;
  /** Rows that stand in the file (after the check per row). */
  readonly written: number;
  /** True when the hit count lies above the limit. */
  readonly truncated: boolean;
  contentType: string;
  filename: string;
  chunks: AsyncIterable<string>;
}

export interface ExportRow {
  /** Instant in the zone of the request, as the list shows it. */
  ts?: string;
  /** The same instant as ISO 8601 in UTC; the machine-readable format. */
  iso?: string;
  room?: string;
  person?: string;
  text: string;
  id: string;
  link: string;
}

const CONTENT_TYPES: Record<ExportFormat, string> = {
  csv: "text/csv; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  json: "application/json; charset=utf-8",
};

const EXTENSIONS: Record<ExportFormat, string> = { csv: "csv", md: "md", json: "json" };

/** Column headers per language; the order is that of the row. */
const COLUMNS: Record<ExportLanguage, readonly string[]> = {
  de: GERMAN_EXPORT.columns,
  en: ["Time", "Room", "Person", "Text", "ID", "Link"],
};

function noteOf(language: ExportLanguage, total: number, written: number): string {
  if (language === "de") {
    return GERMAN_EXPORT.note.split("{total}").join(String(total)).split("{written}").join(String(written));
  }
  return `${total} hits in total, ${written} were written (limit per export).`;
}

function stringOf(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) return value;
  return undefined;
}

/**
 * Cuts to the limit and sets an ellipsis character. The character counts,
 * otherwise the cell would be one character longer than promised.
 */
export function clampText(text: string): string {
  if (text.length <= EXPORT_TEXT_LIMIT) return text;
  return `${text.slice(0, EXPORT_TEXT_LIMIT - 1)}…`;
}

/**
 * Link to the message in the chat — the same form as `permalink` in
 * web/app/state.ts. The service does not know the installation's address (it
 * does not read `Site_Url` and may not believe the host of a request), which is
 * why the path stands here; the installation adds its address when opening.
 */
function permalinkOf(id: string, rid: string, roomName: string | undefined, roomType: string | undefined): string {
  const prefix = roomType === "p" ? "group" : roomType === "d" ? "direct" : "channel";
  // A direct room is opened by its identifier, never by the name: the name is
  // the counterpart's display name, not an address. Links to direct rooms work
  // in this form (measured).
  const target = roomType === "d" ? rid : roomName ?? rid;
  return `/${prefix}/${encodeURIComponent(target)}?msg=${encodeURIComponent(id)}`;
}

/**
 * The instant the way the list shows it: in the browser's time zone.
 * Without a name, `Intl` computes in UTC.
 *
 * The list groups and labels in this zone (`web/app/state.ts`), and
 * `after`/`before` are interpreted in it as well. A file in UTC would be off: a
 * message at 00:30 local time would carry the date of the previous day — in an
 * evidence document for "in the range Y" an error that nobody sees.
 */
function localStamp(iso: string | undefined, timeZone: string | undefined): string | undefined {
  if (iso === undefined) return undefined;
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timeZone ?? "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(at);
    const pick = (name: string): string => parts.find((part) => part.type === name)?.value ?? "";
    return `${pick("year")}-${pick("month")}-${pick("day")} ${pick("hour")}:${pick("minute")}:${pick("second")}`;
  } catch {
    // Unknown zone: the raw value is still a usable instant.
    return iso;
  }
}

/**
 * A row from a hit document, or `undefined` if it may not come into being. The
 * check here is the second barrier: the query carries the access control, but a
 * row in a file is harder to take back than a row in a list.
 */
function rowOf(
  hit: RawHit,
  allowed: Set<string>,
  blocked: Set<string>,
  useRealName: boolean,
  timeZone: string | undefined,
  roomNameOf: (rid: string, roomType: string | undefined, indexed: string | undefined) => string | undefined,
): ExportRow | undefined {
  const source = hit._source ?? {};
  const rid = stringOf(source.rid);
  if (rid === undefined || !allowed.has(rid)) return undefined;
  const userId = stringOf(source.u_id);
  if (userId !== undefined && blocked.has(userId)) return undefined;
  // Without an identifier there is no reference to the message; a row with an
  // empty link would be evidence that points at nothing.
  const id = stringOf(source.id) ?? stringOf(hit._id);
  if (id === undefined) return undefined;
  const roomType = stringOf(source.room_type);
  const roomName = roomNameOf(rid, roomType, stringOf(source.room_name));
  const iso = source.ts instanceof Date ? source.ts.toISOString() : stringOf(source.ts);
  const person = personLabel(useRealName, stringOf(source.u_name), stringOf(source.u_username));
  const row: ExportRow = {
    // The same text sources as the hit snippet: a hit in the content of a file
    // has no message text.
    text: clampText(
      stringOf(source.msg) ??
        stringOf(source.file_text_preview) ??
        stringOf(source.att_text) ??
        stringOf(source.file_names) ??
        "",
    ),
    id,
    link: permalinkOf(id, rid, roomName, roomType),
  };
  if (iso !== undefined) row.iso = iso;
  const ts = localStamp(iso, timeZone);
  if (ts !== undefined) row.ts = ts;
  if (roomName !== undefined) row.room = roomName;
  else row.room = rid;
  if (person !== undefined) row.person = person;
  return row;
}

/* ------------------------------------------------------------ the files */

/**
 * A formula at the start of a cell.
 *
 * Tab and line break are an injection themselves (the usual list of the
 * spreadsheet programs). With `=`, `+`, `-` and `@` the first position after
 * whitespace counts as well: whether a calculation takes it away before the
 * formula is not promised.
 *
 * The price, openly said: an indented list item ("  - item") or an indented
 * mention ("  @name") likewise gets an apostrophe in front of the cell. A text
 * that only begins with whitespace and has no formula character after it
 * (" hello") stays untouched. The apostrophe is one character in the file, an
 * executed formula would be damage.
 */
const FORMULA_START = /^(?:[\t\r\n]|\s*[=+\-@])/;

/**
 * A cell for a spreadsheet (RFC 4180 plus the formula brake).
 *
 * Always in quotes, inner quotes doubled — that makes comma, line break and
 * semicolon in the text no problem. If the cell looks like a formula, an
 * apostrophe comes in front of it: otherwise Excel executes the text
 * (`=cmd|' /C calc'!A0`).
 */
export function csvCell(value: string): string {
  const guarded = FORMULA_START.test(value) ? `'${value}` : value;
  return `"${guarded.replace(/"/g, '""')}"`;
}

function csvLine(values: readonly string[]): string {
  return `${values.map(csvCell).join(",")}\r\n`;
}

/**
 * A cell for a Markdown table: escaped like the hit snippet (HTML), plus the
 * pipe that would otherwise end the column, and line breaks that would tear a
 * row apart.
 *
 * The square brackets come on top of that. `escapeHtml` leaves them standing,
 * and `[Text](address)` or `![Text](address)` would be a link with a freely
 * chosen label text in every Markdown viewer — in a file that is passed on as
 * evidence, an invitation. Escaped, the text stays readable.
 */
export function mdCell(value: string): string {
  return escapeHtml(value)
    .replace(/\r?\n/g, " ")
    .replace(/\|/g, "\\|")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]");
}

function mdLine(row: ExportRow): string {
  return `| ${[row.ts ?? "", row.room ?? "", row.person ?? "", row.text, row.id, row.link].map(mdCell).join(" | ")} |\n`;
}

/** JSON is the machine-readable form: there the time stands as ISO in UTC. */
function jsonLine(row: ExportRow, withComma: boolean): string {
  const { iso, ...rest } = row;
  return `${withComma ? "," : ""}${JSON.stringify({ ...rest, ts: iso ?? row.ts ?? "" })}`;
}

/* ------------------------------------------------------------------ flow */

/**
 * Starts the export and returns the file as a stream.
 *
 * The FIRST page is still fetched before the response: an outage of the index
 * has to be a 503 and not half a file under a file name.
 */
export async function startExport(deps: SearchDeps, options: ExportOptions): Promise<ExportStream> {
  const language: ExportLanguage = options.language ?? "en";
  const prepared = await prepareSearch(deps, { user: options.user, request: options.request });
  const search = searchRunner(deps);
  // The same nearness as the list: otherwise the file shows a different order
  // than the page it comes from. Without permitted rooms this query falls away
  // too.
  const nearness = prepared.allowedRoomIds.length === 0
    ? undefined
    : await nearnessOf(deps, options.user, prepared.sort);
  // The total only needs the first page; the remaining pages would otherwise
  // each cost an exact count over the whole stock.
  const bodyOf = (size: number, searchAfter?: unknown[]): Record<string, unknown> =>
    buildExportBody({
      parsed: prepared.parsed,
      filters: prepared.filters,
      sort: prepared.sort,
      size,
      config: deps.config,
      countTotal: searchAfter === undefined,
      ...(searchAfter === undefined ? {} : { searchAfter }),
      ...(nearness !== undefined ? { nearness } : {}),
    });

  const first = prepared.allowedRoomIds.length === 0
    ? undefined
    : await search(bodyOf(EXPORT_PAGE_SIZE));
  const total = first === undefined ? 0 : totalOf(first.hits?.total);
  // `truncated` is the question "is something missing?" — it is answered only
  // when all rows are written (limit, page cap or discarded rows). The first
  // page is already fetched; it counts towards the cap.
  const state = { written: 0, pages: first === undefined ? 0 : 1, truncated: total > EXPORT_MAX_ROWS };

  async function* rows(): AsyncIterable<ExportRow> {
    const allowed = new Set(prepared.filters.allowedRoomIds);
    const blocked = new Set(prepared.filters.blockedUserIds ?? []);
    const useRealName = await (deps.names ?? USERNAMES_ONLY).useRealName();
    const roomName = roomNameOf(options.user, useRealName);
    let page: RawBody | undefined = first;
    while (page !== undefined && state.written < EXPORT_MAX_ROWS && state.pages < EXPORT_MAX_PAGES) {
      state.pages += 1;
      const hits = Array.isArray(page.hits?.hits) ? (page.hits?.hits as RawHit[]) : [];
      for (const hit of hits) {
        if (state.written >= EXPORT_MAX_ROWS) break;
        const row = rowOf(hit, allowed, blocked, useRealName, options.request.timeZone, roomName);
        if (row === undefined) continue;
        state.written += 1;
        yield row;
      }
      const last = hits[hits.length - 1]?.sort;
      if (hits.length < EXPORT_PAGE_SIZE || !Array.isArray(last) || state.written >= EXPORT_MAX_ROWS) return;
      page = await search(bodyOf(EXPORT_PAGE_SIZE, last));
    }
  }

  /** The rows with the final word: only after that is it certain whether something is missing. */
  async function* finalRows(): AsyncIterable<ExportRow> {
    try {
      yield* rows();
    } finally {
      state.truncated = state.written < total;
    }
  }

  async function* formatRows(): AsyncIterable<string> {
    if (options.format === "json") {
      yield `{"total":${total},"limit":${EXPORT_MAX_ROWS},"rows":[`;
      let first = true;
      for await (const row of finalRows()) {
        yield jsonLine(row, !first);
        first = false;
      }
      yield state.truncated
        ? `],"truncated":true,"note":${JSON.stringify(noteOf(language, total, state.written))}}`
        : `],"truncated":false}`;
      return;
    }
    if (options.format === "md") {
      yield `| ${COLUMNS[language].join(" | ")} |\n`;
      yield `| ${COLUMNS[language].map(() => "---").join(" | ")} |\n`;
      for await (const row of finalRows()) yield mdLine(row);
      if (state.truncated) {
        yield `\n${language === "de" ? GERMAN_EXPORT.noteHeadingMarkdown : "**Note:**"} ${noteOf(language, total, state.written)}\n`;
      }
      return;
    }
    // CSV: BOM first, so that Excel reads the umlauts as UTF-8.
    yield `\uFEFF${csvLine(COLUMNS[language])}`;
    for await (const row of finalRows()) {
      yield csvLine([row.ts ?? "", row.room ?? "", row.person ?? "", row.text, row.id, row.link]);
    }
    if (state.truncated) {
      yield `${language === "de" ? GERMAN_EXPORT.noteHeadingCsv : "# Note:"} ${noteOf(language, total, state.written)}\r\n`;
    }
  }

  return {
    total,
    get written() {
      return state.written;
    },
    get truncated() {
      return state.truncated;
    },
    contentType: CONTENT_TYPES[options.format],
    filename: `${language === "de" ? GERMAN_EXPORT.filePrefix : "hits"}-${stampOf(new Date())}.${EXTENSIONS[options.format]}`,
    chunks: formatRows(),
  };
}

/**
 * Timestamp in the file name: `YYYYMMDD-HHMM` in the service's time.
 *
 * Local time, not UTC: the name is read by the person who files the file away,
 * and a file "hits-20261203-2306" at 00:06 would look like it was from the
 * previous day.
 */
function stampOf(at: Date): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}`;
}
