// SPDX-License-Identifier: AGPL-3.0-only

/**
 * State of the search page: read from the carrier of the document, written into
 * the carrier. One source, so that a reload and forward/back restore it.
 *
 * Until 1.1.1 the address bar was that carrier. It no longer is (DSFA review,
 * 2.0.0): an address is written into the access log of every server on the
 * way — the Rocket.Chat proxy holds each `GET …?q=…` in plain text. The state
 * therefore travels in `history.state`, which the browser keeps per history
 * entry and which no request ever carries:
 *
 * - the API reads the filters from a POST body (src/search/routes.ts),
 * - the page keeps its state in `history.state` (the functions below),
 * - the address keeps only what names no content: `view`, `embed`, `back`.
 *
 * An old link with `?q=…` still opens that search once; `legacySearch` reads it
 * and the caller strips it from the address.
 *
 * Pure functions without DOM access — checked in test/web/app.test.ts.
 */

import type { ClientConfig, RoomHit, SearchHit, SearchResponse } from "./api.ts";
import { CONTENT_KEYS, STATE_KEY } from "../history-state.ts";
import { createTranslator, type Translator } from "./i18n.ts";
import { SYNTAX_FILTER, SYNTAX_MARKS } from "./syntaxMarks.ts";

export { CONTENT_KEYS, STATE_KEY };

export interface UIState {
  q: string;
  rooms: string[];
  authors: string[];
  /**
   * The values from `authors` that were entered as free text (K-018):
   * they carry the marker on the chip and must survive the address state.
   * Always a subset of `authors`.
   */
  authorsFree: string[];
  after: string;
  before: string;
  hasFile: boolean;
  threads: "include" | "exclude" | "only";
  sort: "relevance" | "newest" | "oldest";
  view: "search" | "admin";
  embed: string;
  /**
   * Where the arrow in the administration leads (K-077). `search` is the path
   * within the search; `admin` stands when the loader shows the administration in
   * the content area of an administration page — there the arrow leads back
   * to that page. The value describes the frame, not the search: it is
   * never written back into the address.
   */
  back: "search" | "admin";
}

function listParam(value: string | null): string[] {
  return (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/** The display modes that the loader sets (web/loader/index.ts: DisplayMode). */
const EMBED_MODES: readonly string[] = ["home", "overlay", "standalone"];

/**
 * Only the known display modes count. The value comes from the address and
 * lands as an attribute on the root element; everything else is discarded instead
 * of being passed on and written into the address again on the next state
 * change.
 */
export function embedMode(value: string | null): string {
  return value !== null && EMBED_MODES.includes(value) ? value : "";
}

/**
 * Marker of the free input on the author value (K-018).
 *
 * Deliberately in the value and not as its own address parameter: in the main area of
 * the home page the address runs through the allowlist of the loader
 * (`ADDRESS_KEYS` in web/loader/index.ts); a new key would be lost
 * there, the marker would not. Usernames of Rocket.Chat never begin with
 * "~", so the marker is unambiguous.
 */
export const FREE_AUTHOR_MARK = "~";

export function parseState(search: string): UIState {
  const params = new URLSearchParams(search);
  const threads = params.get("threads");
  const sort = params.get("sort");
  const marked = listParam(params.get("authors"));
  const authors = marked
    .map((value) => (value.startsWith(FREE_AUTHOR_MARK) ? value.slice(FREE_AUTHOR_MARK.length) : value))
    // A marker without text ("authors=~") would be an empty filter: the address
    // then shows a chip, but the search filters nothing.
    .filter((value) => value.length > 0);
  const authorsFree = marked
    .filter((value) => value.startsWith(FREE_AUTHOR_MARK))
    .map((value) => value.slice(FREE_AUTHOR_MARK.length))
    .filter((value) => value.length > 0);
  return {
    q: params.get("q") ?? "",
    rooms: listParam(params.get("rooms")),
    authors,
    authorsFree,
    after: params.get("after") ?? "",
    before: params.get("before") ?? "",
    hasFile: params.get("has") === "file",
    threads: threads === "exclude" || threads === "only" ? threads : "include",
    sort: sort === "relevance" || sort === "oldest" ? sort : "newest",
    view: params.get("view") === "admin" ? "admin" : "search",
    embed: embedMode(params.get("embed")),
    back: params.get("back") === "admin" ? "admin" : "search",
  };
}

export function serializeState(state: UIState, sortDefault: UIState["sort"] = "newest"): string {
  const params = new URLSearchParams();
  if (state.q.length > 0) params.set("q", state.q);
  if (state.rooms.length > 0) params.set("rooms", state.rooms.join(","));
  if (state.authors.length > 0) {
    const free = new Set(state.authorsFree);
    params.set("authors", state.authors.map((value) => (free.has(value) ? `${FREE_AUTHOR_MARK}${value}` : value)).join(","));
  }
  if (state.after) params.set("after", state.after);
  if (state.before) params.set("before", state.before);
  if (state.hasFile) params.set("has", "file");
  if (state.threads !== "include") params.set("threads", state.threads);
  // Only the deviation from the default stands in the address. If the
  // administration sets another default, the explicit choice
  // "newest" must be written along — otherwise the default counts again after
  // the reload and the choice is lost.
  if (state.sort !== sortDefault) params.set("sort", state.sort);
  if (state.view === "admin") params.set("view", "admin");
  if (state.embed) params.set("embed", state.embed);
  // The way back belongs only to the frame: it stands in its own address, so that
  // a reload of the frame does not lose it; `addressSearch` takes it
  // out again before the state goes to the page (K-077).
  if (state.back === "admin") params.set("back", "admin");
  return params.toString();
}

/** The effective default sorting: the admin default, otherwise newest. */
export function defaultSortOf(config: ClientConfig | undefined): UIState["sort"] {
  const preferred = config?.filters.defaultSort;
  return preferred === "relevance" || preferred === "oldest" ? preferred : "newest";
}

/**
 * Append the next page to the displayed list — but only when it
 * belongs to it. The page cursor carries the fingerprint of the request (K-012);
 * after a filter change or a new search the late response no longer
 * fits, and its hits must not get onto the new list.
 */
export function appendPage(
  previous: SearchResponse | undefined,
  cursor: string,
  page: SearchResponse,
): SearchResponse | undefined {
  if (previous === undefined || previous.nextCursor !== cursor) return previous;
  return { ...previous, hits: [...previous.hits, ...page.hits], nextCursor: page.nextCursor };
}

/**
 * The search state as the address of the Rocket.Chat page carries it. `embed`
 * does not belong there (it describes only the frame). `view` on the other hand does:
 * the "administration" view in the frame must survive a reload of the page,
 * and the loader leads the address in both directions (orchestrator,
 * 02.12.2026).
 */
export function addressSearch(state: UIState, sortDefault: UIState["sort"] = "newest"): string {
  const params = new URLSearchParams(serializeState(state, sortDefault));
  params.delete("embed");
  // `back` describes the frame, not the search: in the address of the
  // Rocket.Chat page it would have nothing to look for (K-077).
  params.delete("back");
  return params.toString();
}

export function hasAnyFilter(state: UIState): boolean {
  return (
    state.rooms.length > 0 ||
    state.authors.length > 0 ||
    state.after !== "" ||
    state.before !== "" ||
    state.hasFile ||
    state.threads !== "include"
  );
}

export function hasSyntaxFilter(q: string): boolean {
  return SYNTAX_FILTER.test(q);
}

/**
 * Marks in the search bar that a filter chip takes along when removed (K-058).
 *
 * `in:`, `is:pinned`, `on:` and their German forms stand in the search bar
 * and not in the address; without this list the
 * hint "without this filter" would show a button that changes nothing. `on:` sets both
 * day boundaries, which is why both period chips take it along: they say "period",
 * and the period is gone afterwards. `autor:` stays the task of the field — a
 * display name with spaces cannot be cut out cleanly.
 */
export function withoutSyntaxFilter(q: string, filter: string): string {
  const mark = SYNTAX_MARKS[filter];
  if (mark === undefined) return q;
  return q.replace(mark, " ").replace(/\s+/g, " ").trim();
}

export function daysAgo(days: number, now = new Date()): string {
  // Compute calendar days, not 24-hour steps: on a day with
  // a time change a day would otherwise be 25 or 23 hours long (K-042). The
  // local constructor takes the overflow into month and year along.
  const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days);
  return todayIso(date);
}

/**
 * The day of a timestamp in the time zone of the browser (`YYYY-MM-DD`).
 *
 * The date filter of a search means this day: today is the day of the person,
 * not the day in UTC (K-042). That is why the helpers here compute over the
 * local getters and never over `toISOString()`.
 */
export function todayIso(now = new Date()): string {
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}

export function formatDate(iso: string | undefined, language: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString(language === "en" ? "en-GB" : "de-DE", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Time alone, as the hit row shows it. */
/**
 * Date and time of a message for a hit row (cards K-093, K-094).
 *
 * The day header above the list names the day, but a single row must be
 * readable on its own — while scrolling, after loading more and in the shared
 * snippet. Therefore: today only the time (the header stands directly above),
 * yesterday as a word, otherwise day, month and year.
 *
 * Since K-094 the year is always there as soon as a day is named: "20.10.
 * 21:50" left open which year the hit comes from. "Yesterday" stays a word only
 * within the same year — on 1 January yesterday is the previous year.
 */
export function formatStamp(iso: string | undefined, language: string, now = new Date()): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const time = formatTime(iso, language);
  const startOf = (value: Date): number =>
    new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const days = Math.round((startOf(now) - startOf(date)) / 86_400_000);
  const en = language === "en";
  const t = createTranslator(language);
  const sameYear = date.getFullYear() === now.getFullYear();
  if (days === 0) return time;
  if (days === 1 && sameYear) return `${t("filters.yesterday")} ${time}`;
  const locale = en ? "en-GB" : "de-DE";
  // The locale delivers "13.11.2026" (de) or "13/11/2026" (en).
  const day = date.toLocaleDateString(locale, { day: "2-digit", month: "2-digit", year: "numeric" });
  return `${day} ${time}`;
}

export function formatTime(iso: string | undefined, language: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString(language === "en" ? "en-GB" : "de-DE", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * Day heading: today, yesterday, otherwise the date. The comparison is in
 * local time, so that the heading fits the displayed timestamp.
 */
export function dayLabel(iso: string | undefined, language: string, now = new Date()): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const startOf = (value: Date): number =>
    new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const days = Math.round((startOf(now) - startOf(date)) / 86_400_000);
  const locale = language === "en" ? "en-GB" : "de-DE";
  const t = createTranslator(language);
  if (days === 0) return t("filters.periodToday");
  if (days === 1) return t("filters.yesterday");
  return date.toLocaleDateString(locale, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
}

/**
 * Timestamp in words ("2 hours ago"), as the list of the saved
 * searches names it. Without a valid timestamp the text stays empty.
 */
export function relativeTime(iso: string | undefined, language: string, now = Date.now()): string {
  if (!iso) return "";
  const stamp = Date.parse(iso);
  if (Number.isNaN(stamp)) return "";
  const seconds = Math.max(0, Math.round((now - stamp) / 1000));
  const locale = language === "en" ? "en-GB" : "de-DE";
  const unit = (value: number, name: Intl.RelativeTimeFormatUnit): string =>
    new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(-value, name);
  if (seconds < 60) return unit(seconds, "second");
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return unit(minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (hours < 24) return unit(hours, "hour");
  const days = Math.round(hours / 24);
  if (days < 30) return unit(days, "day");
  return unit(Math.round(days / 30), "month");
}

/** Hour range of a period, so that the hit list groups by days. */
export function dayKey(iso: string | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/**
 * The address of a room: `/<type>/<name>`, named as in Rocket.Chat 8.9.
 * `p` is a private room, `d` a direct message, everything else a channel.
 *
 * A direct room is opened by its identifier: its name is the counterpart's
 * display name, and a display name is no address. Links in this form work
 * (measured against the test system).
 */
export function roomLink(room: Pick<RoomHit, "rid" | "roomName" | "roomType">): string {
  const prefix = room.roomType === "p" ? "group" : room.roomType === "d" ? "direct" : "channel";
  const target = room.roomType === "d" ? room.rid : room.roomName ?? room.rid;
  return `/${prefix}/${encodeURIComponent(target)}`;
}

/** Permalink in the format of Rocket.Chat 8.9 (`/<type>/<name>?msg=<id>`). */
export function permalink(hit: Pick<SearchHit, "id" | "rid" | "roomName" | "roomType">): string {
  return `${roomLink(hit)}?msg=${encodeURIComponent(hit.id)}`;
}

/**
 * Selection from a list (suggestion or facet): the value replaces the
 * author selection, and a free entry of the same name loses its
 * marker — the value now stands for a selection, not for typed
 * text.
 */
export function pickAuthor(state: UIState, value: string): Partial<UIState> {
  return {
    authors: [value],
    // Invariant: authorsFree is always a subset of authors.
    authorsFree: state.authorsFree.filter((entry) => entry === value),
  };
}

/** Filter state for the interface (without display options). */
export function toParams(state: UIState, sortDefault: UIState["sort"] = "newest") {
  return {
    q: state.q,
    ...(state.rooms.length > 0 ? { rooms: state.rooms } : {}),
    ...(state.authors.length > 0 ? { authors: state.authors } : {}),
    ...(state.after ? { after: state.after } : {}),
    ...(state.before ? { before: state.before } : {}),
    ...(state.hasFile ? { has: ["file"] } : {}),
    ...(state.threads !== "include" ? { threads: state.threads } : {}),
    // An explicitly chosen sorting the client sends along (it has
    // priority); the default sorting not, so that `order:`/`sort:`/`sortierung:`
    // can take effect in the search bar (K-072). The same rule as `serializeState`.
    ...(state.sort !== sortDefault ? { sort: state.sort } : {}),
  };
}

/** An entry of the list "Recently searched". */
export interface RecentEntry {
  q: string;
  /** Time of the search in milliseconds. */
  at: number;
}

/**
 * Deadline of the list "Recently searched". Search terms can contain names; on
 * shared browsers the list should not remain without limit.
 */
export const RECENT_TTL_DAYS = 30;

/** Removes entries that are older than the deadline (and those without a time). */
export function pruneRecent(entries: RecentEntry[], now: number): RecentEntry[] {
  const oldest = now - RECENT_TTL_DAYS * 86_400_000;
  return entries.filter((entry) => entry.at > oldest && entry.at <= now + 86_400_000);
}

/** Month name of the period on the chip, e.g. "Sep – Nov 2026". */
export function periodLabel(
  after: string,
  before: string,
  language: string,
  t: Translator,
  now = new Date(),
): string {
  // Today's day alone is a period, but not a month range (K-042):
  // "today" instead of "from Dec 2026".
  if (before === "" && after !== "" && after === todayIso(now)) return t("filters.periodToday");
  const locale = language === "en" ? "en-GB" : "de-DE";
  const parts = (iso: string): { month: string; year: string } | undefined => {
    const date = new Date(`${iso}T00:00:00Z`);
    if (Number.isNaN(date.getTime())) return undefined;
    // The period after the short form ("Sept.") falls away: the template writes
    // "Sep – Nov 2026".
    const month = date.toLocaleDateString(locale, { month: "short", timeZone: "UTC" }).replace(/\.$/, "");
    return { month, year: String(date.getUTCFullYear()) };
  };
  const from = after ? parts(after) : undefined;
  const to = before ? parts(before) : undefined;
  const single = (value: { month: string; year: string }): string => `${value.month} ${value.year}`;
  if (from && to) {
    // Name the same year only once, like the template.
    return from.year === to.year
      ? `${from.month} – ${to.month} ${to.year}`
      : `${single(from)} – ${single(to)}`;
  }
  if (from) return t("filters.periodFrom", { date: single(from) });
  if (to) return t("filters.periodUntil", { date: single(to) });
  return "";
}
