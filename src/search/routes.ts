// SPDX-License-Identifier: AGPL-3.0-only

/**
 * HTTP routes of the search.
 *
 * The route is a thin layer: read parameters, check the login, search.
 * The whole domain logic sits in src/search/query.ts, so that it stays
 * checkable without HTTP.
 *
 * `rooms` are room ids (that is how the UI sends them and how they stand in
 * the address line), the syntax `in:`/`room:` names room names. Both are
 * deliberately separate: a renaming must not suddenly point a shared link at
 * a different room.
 *
 * Errors carry their status themselves (HttpError): 401 without a valid login,
 * 400 for nonsensical parameters, 503 when OpenSearch is missing. A 500 here
 * always means: a programming error, not a wrong input.
 */

import type { FastifyInstance } from "fastify";
import { Readable } from "node:stream";
import type { AuthService } from "../auth/user.ts";
import type { StateStore } from "../config/store.ts";
import { ERROR_CODES, HttpError } from "../http/errors.ts";
import { perKeyLimiter } from "../http/limiter.ts";
import { bodyOf, bodyOnly, FILTER_BODY_LIMIT } from "../http/params.ts";
import { getContext, type MessageSource } from "./context.ts";
import { EXPORT_FORMATS, EXPORT_MAX_ROWS, startExport, type ExportFormat, type ExportLanguage } from "./export.ts";
import { HAS_VALUES, MAX_FILTER_VALUE_LENGTH, parseQuery } from "./parse.ts";
import { resolveTimeZone } from "./time.ts";
import {
  highlightTerms,
  MAX_PAGE_SIZE,
  performSearch,
  requireDate,
  SORT_MODES,
  THREAD_MODES,
  type SearchClient,
  type SearchConfig,
  type SearchDeps,
  type SearchRequest,
  type SortMode,
  type ThreadMode,
} from "./query.ts";
import { collectPublicStatus } from "./status.ts";
import type { DisplayNames } from "../users/names.ts";
import { MAX_SUGGESTIONS, suggestTerms, type SuggestRequest } from "./suggest.ts";

export interface SearchRoutesOptions {
  basePath: string;
  auth: AuthService;
  client: SearchClient;
  alias: string;
  config: SearchConfig;
  /** For the context endpoint; without a source it answers 503. */
  messages?: MessageSource;
  /** For the footer status (lag of the change stream); without it 503. */
  state?: StateStore;
  /** Reports outages into the log; the answer stays general. */
  report?: (message: string, error: unknown) => void;
  /** How people are named; without it the display name. */
  names?: DisplayNames;
}

/** Length limit of the search query: beyond it OpenSearch rejects anyway (too_many_clauses). */
const MAX_QUERY_LENGTH = 512;
/** Limit for filter lists; every room id and every name becomes a clause. */
const MAX_FILTER_VALUES = 50;

function toList(value: unknown, name: string): string[] | undefined {
  if (value === undefined) return undefined;
  const raw = Array.isArray(value) ? value : [value];
  const items = raw
    .flatMap((entry) => (typeof entry === "string" ? entry.split(",") : []))
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (items.length > MAX_FILTER_VALUES) {
    throw new HttpError(400, `${name} may contain at most ${MAX_FILTER_VALUES} entries.`, ERROR_CODES.invalidField);
  }
  if (items.some((entry) => entry.length > MAX_FILTER_VALUE_LENGTH)) {
    throw new HttpError(400, `An entry in ${name} may have at most ${MAX_FILTER_VALUE_LENGTH} characters.`, ERROR_CODES.invalidField);
  }
  return items.length > 0 ? items : undefined;
}

function toInteger(value: unknown, name: string): number | undefined {
  if (value === undefined || value === "") return undefined;
  const text = Array.isArray(value) ? value[0] : value;
  if (typeof text !== "string" || !/^\d+$/.test(text)) {
    throw new HttpError(400, `${name} must be a whole number.`, ERROR_CODES.invalidField);
  }
  const parsed = Number(text);
  if (parsed < 1 || parsed > MAX_PAGE_SIZE) {
    throw new HttpError(400, `${name} must be between 1 and ${MAX_PAGE_SIZE}.`, ERROR_CODES.invalidField);
  }
  return parsed;
}

function toStringValue(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return undefined;
}

/**
 * The filters that search and export share — at ONE place.
 *
 * Two readers, one list: a new filter that is only added to one of the two
 * parsers lets the export answer 400 while the search knows it. `cursor` and
 * `size` belong to the page display and therefore do not stand here.
 */
export const FILTER_PARAMS = [
  "q",
  "rooms",
  "authors",
  "after",
  "before",
  "timeZone",
  "has",
  "threads",
  "sort",
] as const;

/** Reads the query parameters; throws 400 for values that yield no search. */
export function parseSearchRequest(query: Record<string, unknown>): SearchRequest {
  const known = new Set<string>([...FILTER_PARAMS, "cursor", "size"]);
  const unknown = Object.keys(query).filter((key) => !known.has(key));
  if (unknown.length > 0) {
    // A typo like ?author= would otherwise be ignored silently and the result
    // would look filtered although it is unfiltered.
    throw new HttpError(400, `Unknown parameters: ${unknown.join(", ")}.`, ERROR_CODES.invalidRequest);
  }

  const sortRaw = toStringValue(query.sort);
  if (sortRaw !== undefined && !(SORT_MODES as readonly string[]).includes(sortRaw)) {
    throw new HttpError(400, `sort must be one of ${SORT_MODES.join(", ")}.`, ERROR_CODES.invalidField);
  }
  const threadsRaw = toStringValue(query.threads);
  if (threadsRaw !== undefined && !(THREAD_MODES as readonly string[]).includes(threadsRaw)) {
    throw new HttpError(400, `threads must be one of ${THREAD_MODES.join(", ")}.`, ERROR_CODES.invalidField);
  }
  const after = toStringValue(query.after);
  const before = toStringValue(query.before);

  const request: SearchRequest = {};
  const q = toStringValue(query.q);
  if (q !== undefined) {
    if (q.length > MAX_QUERY_LENGTH) {
      throw new HttpError(400, `q may have at most ${MAX_QUERY_LENGTH} characters.`, ERROR_CODES.invalidField);
    }
    request.q = q;
  }
  const rooms = toList(query.rooms, "rooms");
  if (rooms !== undefined) request.rooms = rooms;
  const authors = toList(query.authors, "authors");
  if (authors !== undefined) request.authors = authors;
  const has = toList(query.has, "has");
  if (has !== undefined) {
    const unknownHas = has.filter((value) => !HAS_VALUES.has(value));
    if (unknownHas.length > 0) {
      throw new HttpError(400, `has knows only ${[...HAS_VALUES].map((value) => `"${value}"`).join(", ")}; unknown: ${unknownHas.join(", ")}.`, ERROR_CODES.invalidField);
    }
    request.has = has;
  }
  if (after !== undefined) request.after = requireDate(after, "after");
  if (before !== undefined) request.before = requireDate(before, "before");
  // The zone name comes from the browser. A zone that `Intl` does not know is
  // not an error, but the fallback to UTC — the name itself therefore appears
  // in no message.
  const timeZone = resolveTimeZone(toStringValue(query.timeZone));
  if (timeZone !== undefined) request.timeZone = timeZone;
  if (sortRaw !== undefined) request.sort = sortRaw as SortMode;
  if (threadsRaw !== undefined) request.threads = threadsRaw as ThreadMode;
  const cursor = toStringValue(query.cursor);
  if (cursor !== undefined) request.cursor = cursor;
  const size = toInteger(query.size, "size");
  if (size !== undefined) request.size = size;
  return request;
}

/** Limit of the suggestions per person and minute: every keystroke fires two queries. */
const SUGGEST_RATE_WINDOW_MS = 60_000;
const SUGGEST_RATE_MAX = 600;
/** Limit of the search per person and minute. */
const SEARCH_RATE_MAX = 120;
/**
 * Limit of the exports per person and minute.
 *
 * An export is not a single query: it fetches up to ten pages of 500 hits each
 * with the complete message text. Through the search counter alone it would
 * thus be a tenfold amplifier (120 searches of 100 rows against 120 exports of
 * 5,000). Six exports per minute are ample for a human and cover the work at a
 * measure close to a search. The export additionally counts as one search —
 * the card explicitly wants it not to count as 5,000.
 */
const EXPORT_RATE_MAX = 6;
/**
 * Parameters of the suggestions. `size` is not among them: that is the page
 * size of the search, and the same address carries both states. `limit` is the
 * number of suggestions.
 */
export function parseSuggestRequest(query: Record<string, unknown>): SuggestRequest {
  const known = new Set(["q", "rooms", "authors", "after", "before", "timeZone", "has", "threads", "limit"]);
  const unknown = Object.keys(query).filter((key) => !known.has(key));
  if (unknown.length > 0) {
    throw new HttpError(400, `Unknown parameters: ${unknown.join(", ")}.`, ERROR_CODES.invalidRequest);
  }
  const request: SuggestRequest = {};
  const q = toStringValue(query.q);
  if (q !== undefined) {
    if (q.length > MAX_QUERY_LENGTH) {
      throw new HttpError(400, `q may have at most ${MAX_QUERY_LENGTH} characters.`, ERROR_CODES.invalidField);
    }
    request.q = q;
  }
  const rooms = toList(query.rooms, "rooms");
  if (rooms !== undefined) request.rooms = rooms;
  const authors = toList(query.authors, "authors");
  if (authors !== undefined) request.authors = authors;
  const has = toList(query.has, "has");
  if (has !== undefined) {
    const unknownHas = has.filter((value) => !HAS_VALUES.has(value));
    if (unknownHas.length > 0) {
      throw new HttpError(400, `has knows only ${[...HAS_VALUES].map((value) => `"${value}"`).join(", ")}; unknown: ${unknownHas.join(", ")}.`, ERROR_CODES.invalidField);
    }
    request.has = has;
  }
  const after = toStringValue(query.after);
  if (after !== undefined) request.after = requireDate(after, "after");
  const before = toStringValue(query.before);
  if (before !== undefined) request.before = requireDate(before, "before");
  const suggestTimeZone = resolveTimeZone(toStringValue(query.timeZone));
  if (suggestTimeZone !== undefined) request.timeZone = suggestTimeZone;
  const threads = toStringValue(query.threads);
  if (threads !== undefined) {
    if (!(THREAD_MODES as readonly string[]).includes(threads)) {
      throw new HttpError(400, `threads must be one of ${THREAD_MODES.join(", ")}.`, ERROR_CODES.invalidField);
    }
    request.threads = threads as ThreadMode;
  }
  const limit = toStringValue(query.limit);
  if (limit !== undefined) {
    const parsed = Number(limit);
    if (!/^\d+$/.test(limit) || parsed < 1 || parsed > MAX_SUGGESTIONS) {
      throw new HttpError(400, `limit must be between 1 and ${MAX_SUGGESTIONS}.`, ERROR_CODES.invalidField);
    }
    request.limit = parsed;
  }
  return request;
}

function boundsOf(value: unknown, name: string, fallback: number): number {
  const parsed = toInteger(value, name);
  if (parsed === undefined || parsed > 20) {
    if (parsed !== undefined) throw new HttpError(400, `${name} must be between 1 and 20.`, ERROR_CODES.invalidField);
    return fallback;
  }
  return parsed;
}

/**
 * Parameters of the export: the same filters as the search, plus format and
 * language. `cursor` and `size` are deliberately missing — they belong to the
 * page display. To swallow them silently would mean delivering a different
 * file than requested; a page cursor in the export would be ineffective
 * anyway.
 */
export function parseExportRequest(query: Record<string, unknown>): {
  format: ExportFormat;
  language: ExportLanguage;
  request: SearchRequest;
} {
  const known = new Set<string>([...FILTER_PARAMS, "format", "language"]);
  const unknown = Object.keys(query).filter((key) => !known.has(key));
  if (unknown.length > 0) {
    throw new HttpError(400, `Unknown parameters: ${unknown.join(", ")}.`, ERROR_CODES.invalidRequest);
  }
  const format = toStringValue(query.format) ?? "csv";
  if (!(EXPORT_FORMATS as readonly string[]).includes(format)) {
    throw new HttpError(400, `format must be one of ${EXPORT_FORMATS.join(", ")}.`, ERROR_CODES.invalidField);
  }
  const language = toStringValue(query.language) ?? "en";
  if (language !== "de" && language !== "en") {
    throw new HttpError(400, 'language must be "de" or "en".', ERROR_CODES.invalidField);
  }
  const rest: Record<string, unknown> = { ...query };
  delete rest.format;
  delete rest.language;
  return { format: format as ExportFormat, language, request: parseSearchRequest(rest) };
}

export function registerSearchRoutes(app: FastifyInstance, options: SearchRoutesOptions): void {
  const allowSuggest = perKeyLimiter(SUGGEST_RATE_MAX, SUGGEST_RATE_WINDOW_MS);
  // Own counter, not the same as for the suggestions: fast typing must not
  // lock out the search. 120 per minute are two per second — a human does not
  // get there with keystroke and click, a script does reach the limit. The
  // limit brakes abuse, it does not cap throughput.
  // It applies to the HTTP route: the agent calls performSearch directly and
  // has its own daily limit (agent.requestsPerDay).
  const allowSearch = perKeyLimiter(SEARCH_RATE_MAX, SUGGEST_RATE_WINDOW_MS);
  const allowExport = perKeyLimiter(EXPORT_RATE_MAX, SUGGEST_RATE_WINDOW_MS);

  /** Search and export read the same building blocks; the assembly stands here once. */
  const searchDeps = (): SearchDeps => ({
    client: options.client,
    alias: options.alias,
    config: options.config,
    ...(options.report ? { report: options.report } : {}),
    ...(options.names !== undefined ? { names: options.names } : {}),
  });

  app.post(`${options.basePath}/api/search`, { bodyLimit: FILTER_BODY_LIMIT }, async (request, reply) => {
    // The limit for rejected logins sits in AuthService and thus applies on
    // every route: request.ip names the connection.
    const user = await options.auth.resolveUser(request.headers, request.ip);
    // Every search costs facet and hit queries in OpenSearch; without a limit
    // a logged-in person is an unlimited amplifier.
    if (!allowSearch(user.userId)) {
      throw new HttpError(429, "Too many search requests; please wait a moment.", ERROR_CODES.rateLimited);
    }
    const searchRequest = parseSearchRequest(bodyOf(request.body));
    const response = await performSearch(searchDeps(), { user, request: searchRequest });
    // Personal as the export: the room of a hit is named with the counterpart of
    // the requesting person, so a shared cache must not reuse the answer.
    void reply.header("cache-control", "no-store");
    return response;
  });

  app.get(`${options.basePath}/api/search`, async () => {
    throw bodyOnly();
  });

  app.post(`${options.basePath}/api/search/export`, { bodyLimit: FILTER_BODY_LIMIT }, async (request, reply) => {
    const user = await options.auth.resolveUser(request.headers, request.ip);
    // An export is up to ten calls on the index, but for this limit ONE
    // request: otherwise it would be the most convenient way to get around it.
    if (!allowSearch(user.userId)) {
      throw new HttpError(429, "Too many search requests; please wait a moment.", ERROR_CODES.rateLimited);
    }
    // The own counter caps the work, not the requests: six exports are up to
    // sixty page calls (ten pages per export), at worst up to 6 x 20 = 120 with
    // the page cap.
    if (!allowExport(user.userId)) {
      throw new HttpError(429, "Too many exports; please wait a moment.", ERROR_CODES.rateLimited);
    }
    const { format, language, request: searchRequest } = parseExportRequest(bodyOf(request.body));
    // The first page lies ready on return (`startExport`): an outage of the
    // index thus becomes a 503 and not half a file.
    const exported = await startExport(searchDeps(), { user, request: searchRequest, format, language });
    void reply.header("content-type", exported.contentType);
    void reply.header("content-disposition", `attachment; filename="${exported.filename}"`);
    // A snapshot of the hits: a cache must not reuse it, and it is as personal
    // as the list.
    void reply.header("cache-control", "no-store");
    void reply.header("x-export-total", String(exported.total));
    void reply.header("x-export-limit", String(EXPORT_MAX_ROWS));
    return reply.send(Readable.from(exported.chunks));
  });

  app.get(`${options.basePath}/api/search/export`, async () => {
    throw bodyOnly();
  });

  app.post(`${options.basePath}/api/search/suggest`, { bodyLimit: FILTER_BODY_LIMIT }, async (request, reply) => {
    const user = await options.auth.resolveUser(request.headers, request.ip);
    // Every keystroke fires two queries; without a limit that is an amplifier
    // that every logged-in person can operate without limit.
    if (!allowSuggest(user.userId)) {
      throw new HttpError(429, "Too many suggestion requests; please wait a moment.", ERROR_CODES.rateLimited);
    }
    const suggestRequest = parseSuggestRequest(bodyOf(request.body));
    const response = await suggestTerms(
      {
        client: options.client,
        alias: options.alias,
        config: options.config,
        ...(options.report ? { report: options.report } : {}),
      },
      { user, request: suggestRequest },
    );
    // The numbers count what this person may see; the answer is personal.
    void reply.header("cache-control", "no-store");
    return response;
  });

  app.get(`${options.basePath}/api/search/suggest`, async () => {
    throw bodyOnly();
  });

  app.get(`${options.basePath}/api/status`, async (request) => {
    await options.auth.resolveUser(request.headers, request.ip);
    if (!options.state) throw new HttpError(503, "The status is not available in this role.", ERROR_CODES.roleUnavailable);
    return collectPublicStatus({
      client: options.client,
      alias: options.alias,
      state: options.state,
      ...(options.report ? { report: options.report } : {}),
    });
  });

  app.post(`${options.basePath}/api/context/:messageId`, { bodyLimit: FILTER_BODY_LIMIT }, async (request, reply) => {
    const user = await options.auth.resolveUser(request.headers, request.ip);
    const { messageId } = request.params as { messageId: string };
    if (messageId.length === 0) throw new HttpError(400, "messageId is invalid.", ERROR_CODES.invalidField);
    const query = bodyOf(request.body);
    if (!options.messages) throw new HttpError(503, "The context is not available in this role.", ERROR_CODES.roleUnavailable);
    // The search words come from the same search line as the hit list: the
    // browser should highlight the term in the context rows without
    // interpreting the search syntax a second time. Filters like "in:room" are
    // no search words and therefore do not appear in the highlighting.
    const asked = toStringValue(query.q)?.trim() ?? "";
    if (asked.length > MAX_QUERY_LENGTH) {
      throw new HttpError(400, `q may have at most ${MAX_QUERY_LENGTH} characters.`, ERROR_CODES.invalidField);
    }
    const terms = asked.length === 0 ? [] : highlightTerms(parseQuery(asked));
    const context = await getContext(options.messages, {
      user,
      messageId,
      before: boundsOf(query.before, "before", 2),
      after: boundsOf(query.after, "after", 2),
    });
    // The history of a room the person is a member of: personal like the list.
    void reply.header("cache-control", "no-store");
    return { ...context, terms };
  });

  app.get(`${options.basePath}/api/context/:messageId`, async () => {
    throw bodyOnly();
  });
}
