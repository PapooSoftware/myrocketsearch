// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Building the search query, facets, sorting and paging.
 *
 * Two things are not negotiable here:
 * 1. The filter on the allowed rooms stands in every call in the `filter`
 *    context and is always the intersection of allowed and requested rooms.
 *    What the browser sends can only shrink the set.
 * 2. The sorting always ends on `id`. Without this last key, `search_after` can
 *    deliver documents twice or not at all when timestamps are equal — and that
 *    is exactly what happens with messages arriving every second.
 *
 * The ranking itself is the query from phase 0 (eval/support.ts): `msg.exact`
 * with weight 4 carries the precision, `msg` with 1 the recall. That is why the
 * exact hits for "invoicing" stand in front; the honest total next to them comes
 * from the `exact` aggregation in the same request. Without a star,
 * every word of three or more characters also counts as a word prefix: it
 * weighs 0.5 and widens the selection without carrying the ranking.
 */

import { createHash } from "node:crypto";
import type { DirectRoomLabel, UserContext } from "../auth/user.ts";
import { ERROR_CODES, HttpError } from "../http/errors.ts";
import { personLabel, USERNAMES_ONLY, type DisplayNames } from "../users/names.ts";
import { codeWordValue, hasCodeChars } from "./code.ts";
import { buildSnippet, containsTerm, FILE_SNIPPET_LENGTH, SNIPPET_LENGTH } from "./highlight.ts";
import { normaliseDateValue, parseQuery, type ParsedQuery } from "./parse.ts";
import type { QueryWarning } from "./warnings.ts";
import { GERMAN_VALUES } from "./germanAliases.ts";
import { dayEndExclusive, dayStart } from "./time.ts";

export type SortMode = "relevance" | "newest" | "oldest";
export type ThreadMode = "include" | "exclude" | "only";

export const SORT_MODES: readonly SortMode[] = ["relevance", "newest", "oldest"];
export const THREAD_MODES: readonly ThreadMode[] = ["include", "exclude", "only"];

/**
 * Typo tolerance: 0 means off, 1 and 2 are the permitted edits per word, "AUTO"
 * leaves the count to the word length — OpenSearch then allows no edit up to two
 * characters, one up to five and two above that.
 */
export type TypoTolerance = 0 | 1 | 2 | "AUTO";

/** Permitted values of the `search.typoTolerance` setting; spelling does not matter. */
const TYPO_VALUES: Readonly<Record<string, TypoTolerance>> = { AUTO: "AUTO", OFF: 0, "1": 1, "2": 2 };

/**
 * The stored value as a query parameter. An unknown value switches fuzziness off
 * and reports itself as `known: false`; the service writes the warning at start,
 * the search keeps running (not an error).
 */
export function resolveTypoTolerance(value: string | undefined): { fuzziness: TypoTolerance; known: boolean } {
  if (value === undefined) return { fuzziness: 0, known: true };
  const written = value.trim().toUpperCase();
  if (written.length === 0) return { fuzziness: 0, known: true };
  // hasOwn instead of indexing: the table is an object, and "constructor" must
  // not be a value that passes as truth.
  if (!Object.hasOwn(TYPO_VALUES, written)) return { fuzziness: 0, known: false };
  return { fuzziness: TYPO_VALUES[written] as TypoTolerance, known: true };
}

/** The tolerance a configuration searches with; without a value it stays off. */
function typoOf(config: SearchConfig): TypoTolerance {
  return resolveTypoTolerance(config.typoTolerance).fuzziness;
}

export interface SearchRequest {
  q?: string;
  /** Room IDs from the browser; always intersected with the allowed ones. */
  rooms?: string[];
  /** Usernames or display names. A name is resolved to the usernames before the search. */
  authors?: string[];
  after?: string;
  before?: string;
  /**
   * Time zone of the day boundaries, a name like `Europe/Berlin`. If it is
   * missing or `Intl` does not know it, the days count in UTC.
   */
  timeZone?: string;
  has?: string[];
  threads?: ThreadMode;
  sort?: SortMode;
  cursor?: string;
  size?: number;
}

export interface Facet {
  key: string;
  name?: string;
  count: number;
}

/**
 * A room row in the result: a hit in the topic or in the description of a room.
 * It is deliberately NOT a `SearchHit`: it has no author and no timestamp, and a
 * click opens the channel instead of a message.
 */
export interface RoomHit {
  rid: string;
  roomName?: string;
  roomType?: string;
  /** HTML with escaped text and `<mark>` at the matches. */
  snippet: string;
  /** What the snippet comes from; the topic stands before the description. */
  field: "topic" | "description";
}

export interface SearchHit {
  id: string;
  rid: string;
  roomName?: string;
  roomType?: string;
  author: { id?: string; username?: string; name?: string };
  ts?: string;
  editedAt?: string;
  tmid?: string;
  /** HTML with escaped text and `<mark>` at the matches. */
  snippet: string;
  hasFile: boolean;
  /** Attachment names and titles as far as the index knows them (one string). */
  attachmentNames?: string;
  /**
   * Identifier of the uploaded file. The interface builds the image address from
   * it; it is missing on hits from an index before the reindex.
   */
  fileId?: string;
  /** Extensions of the attached files, lower case — `png`, `pdf`, … */
  fileTypes?: string[];
  /**
   * File name when the match sits in the CONTENT of the file: the interface shows
   * it as a heading above the snippet.
   */
  contentFile?: string;
  isThreadReply: boolean;
  score?: number;
}

export interface SearchResponse {
  total: number;
  /** Hits with the exact word sequence; only set when the query contains text. */
  exactTotal?: number;
  hits: SearchHit[];
  /**
   * Rooms whose topic or description contains the search words. Present only when
   * there are such rooms; the hit list stays untouched by it.
   */
  roomHits?: RoomHit[];
  /**
   * Number of rooms `roomHits` points at, without the cap of the list. From the
   * same aggregation; missing when the query does not count.
   */
  roomHitsTotal?: number;
  facets: { rooms: Facet[]; authors: Facet[] };
  nextCursor?: string;
  /** First filter whose removal brings hits (fallback for older callers). */
  relaxed?: { filter: string; total: number };
  /** Hit counts per set filter without exactly that filter. */
  relaxedOptions?: Array<{ filter: string; total: number }>;
  /** Hit count without any set filter. */
  relaxedTotal?: number;
  warnings: QueryWarning[];
  tookMs: number;
}

export interface SearchConfig {
  pageSize: number;
  recencyWeight: number;
  recencyHalfLifeDays: number;
  /**
   * Default sort when the request names none. The application's default is
   * "newest" (decided in the live test); the administration can change it.
   */
  defaultSort?: SortMode;
  /**
   * Raw value of the `search.typoTolerance` setting. Without it fuzziness stays
   * off; the service sets the value from the setting, whose default is AUTO (see
   * `resolveTypoTolerance`).
   */
  typoTolerance?: string;
  /**
   * Weight of the nearness bonus. Without it 0: no bonus, no extra query. The
   * service sets the value from `search.nearnessWeight`.
   */
  nearnessWeight?: number;
}

/** Only the one method the search needs — tests can imitate it. */
export interface SearchClient {
  search(params: { index: string; body: Record<string, unknown> }): Promise<{ body: unknown }>;
}

export interface SearchDeps {
  client: SearchClient;
  alias: string;
  config: SearchConfig;
  /** Reports a failure to the log; the caller gets only a general message. */
  report?: (message: string, error: unknown) => void;
  /**
   * How people are named. Without it the display name — that is the state before
   * the setting and the default for tools without wiring.
   */
  names?: DisplayNames;
}

export interface FilterSpec {
  /** Allowed rooms of the requesting person. Always set. */
  allowedRoomIds: string[];
  /** Additionally requested rooms; they are intersected, never adopted. */
  requestedRoomIds?: string[];
  /** Room names from `in:` and its German alias (`GERMAN_ALIASES.room`). */
  roomNames?: string[];
  /**
   * Room ids of the person's direct rooms that the typed `in:<name>` names
   * (release 1.1.0, point 9). A direct room has no name of its own, so the name
   * has to be translated into the id it stands for.
   */
  roomIds?: string[];
  authors?: string[];
  /**
   * Mentioned people (`mentions:`/`erwaehnt:`). Already resolved: for
   * `mentions:me` the own username already stands in the list.
   */
  mentions?: string[];
  /**
   * Only pinned messages (`is:pinned`). The field has been in the index since the
   * first mapping and is filled per message.
   */
  pinned?: boolean;
  /** Only edited messages: `exists` on `edited_at`. */
  edited?: boolean;
  /**
   * Negated filters: the query builder turns them into `must_not` clauses, not
   * filters to relax. `-in:alpha` removes the hits of that room, not half the
   * query — that is why the negation stands next to the exclusion (`-wort`) and
   * not in `filterClauses`.
   */
  excludeRoomNames?: string[];
  /**
   * Room ids of the person's direct rooms that `-in:<name>` names — the same
   * translation as with the positive filter.
   */
  excludeRoomIds?: string[];
  /** `-autor:`/`-from:`/`-user:`/`-u:`: resolved names. */
  excludeAuthors?: string[];
  /** `-mentions:`/`-erwaehnt:`. */
  excludeMentions?: string[];
  /** `-has:file`. */
  excludeFile?: boolean;
  /** `-has:link`. */
  excludeLink?: boolean;
  /** `-is:pinned`. */
  excludePinned?: boolean;
  /** `-is:thread`. */
  excludeThreads?: boolean;
  /** `-is:edited`. */
  excludeEdited?: boolean;
  /** Day of the start (`YYYY-MM-DD`), read in `timeZone`. */
  after?: string;
  /** Day of the end (`YYYY-MM-DD`), read inclusively in `timeZone`. */
  before?: string;
  /** Time zone of the day boundaries; without it UTC applies. */
  timeZone?: string;
  hasFile?: boolean;
  /** Only messages with a link in the text (`has:link`). */
  hasLink?: boolean;
  /** Only images (`has:bild`): the extensions from `IMAGE_TYPES`. */
  hasImage?: boolean;
  /** Only videos (`has:video`). */
  hasVideo?: boolean;
  /** Extensions from `filetype:`/`dateityp:`, lower case and without the dot. */
  fileTypes?: string[];
  threads: ThreadMode;
  /**
   * People whose messages this person may not see. Part of the access control,
   * not a filter: the exclusion does not fall when relaxing.
   */
  blockedUserIds?: string[];
}

interface BodyInput {
  parsed: ParsedQuery;
  filters: FilterSpec;
  sort: SortMode;
  size: number;
  searchAfter?: unknown[];
  config: SearchConfig;
  /**
   * Nearness of the requesting person. Only `performSearch`/`startExport` fill
   * it; `buildSearchBody` alone does not know the person.
   */
  nearness?: Nearness;
  /**
   * Count the total number of hits. The export needs it only on the first page;
   * an exact count over the whole corpus per page would be expensive.
   */
  countTotal?: boolean;
}

export const MAX_PAGE_SIZE = 100;
const FACET_SIZE = 20;

/**
 * Extensions `has:bild` means — and those `has:video` means.
 *
 * A fixed list, not a rule: `svg` is an image although it is text, and `mkv` a
 * video although the extension says nothing about it. What is missing can be
 * searched individually with `filetype:`.
 */
export const IMAGE_TYPES: readonly string[] = ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp"];
export const VIDEO_TYPES: readonly string[] = ["mp4", "mov", "webm", "avi", "mkv"];
/**
 * Values per `terms` clause. OpenSearch takes more (default limit
 * `index.max_terms_count` 65536); it is chunked anyway so the query stays small
 * with a very large block list and a lowered limit in operation goes unnoticed.
 */
const TERMS_CHUNK = 1_000;

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size));
  return out;
}

function terms(values: string[]): Record<string, unknown> {
  return { terms: { rid: values } };
}

/**
 * Intersection of allowed and requested rooms. Without requested rooms all
 * allowed ones. Stable order (sorted) so the same call yields the same query
 * fingerprint.
 */
export function allowedRoomIntersection(allowed: Set<string>, requested?: string[]): string[] {
  if (requested === undefined || requested.length === 0) return [...allowed].sort();
  return requested.filter((rid) => allowed.has(rid)).sort();
}

/** The later of the two lower bounds; ISO dates compare as text. */
export function stricterAfter(one?: string, other?: string): string | undefined {
  if (one === undefined) return other;
  if (other === undefined) return one;
  return one >= other ? one : other;
}

/** The earlier of the two upper bounds. */
export function stricterBefore(one?: string, other?: string): string | undefined {
  if (one === undefined) return other;
  if (other === undefined) return one;
  return one <= other ? one : other;
}

function authorFilter(authors: string[]): Record<string, unknown> | undefined {
  if (authors.length === 0) return undefined;
  // u_username is a keyword; the text field exists for spellings like "Mira".
  // An old link or a free input names the display name: it matches via u_name,
  // but only as a whole value. An analysed comparison would be wrong: every
  // person may set u_name freely, and match_phrase would then pull foreign
  // people into the filter (measured: authors=Kevin 17 → 1436 hits).
  return {
    bool: {
      should: authors.map((author) => ({
        bool: {
          should: [
            { term: { u_username: author } },
            { match_phrase: { "u_username.text": { query: author } } },
            { term: { u_name: author } },
          ],
          minimum_should_match: 1,
        },
      })),
      minimum_should_match: 1,
    },
  };
}

const RESOLVE_CACHE_MS = 60_000;
const RESOLVE_LIMIT = 100;
const resolvedNames = new Map<string, { usernames: string[]; expires: number }>();

/**
 * The people of a filter: the named values and, with `from:me`
 * (`parsed.authorSelf`), the requesting person itself.
 *
 * The parser notes only the intent "from me"; who that is stands alone in the
 * user context. That is why it is resolved here, where the filter is built —
 * and in the same place for hit list, suggestions and counters, so the three do
 * not drift apart. Exported because `mentions:me` needs the same resolution.
 */
export function authorValues(
  parsed: ParsedQuery,
  requested: string[] | undefined,
  user: Pick<UserContext, "username">,
): string[] {
  const authors = [...(requested ?? []), ...parsed.authors];
  // Without exception: an empty username yields a clause without hits and not
  // silently no restriction.
  if (parsed.authorSelf === true) authors.push(user.username);
  return [...new Set(authors)];
}

/**
 * The mentioned people of a filter: the named names and, with `mentions:me`
 * (`parsed.mentionSelf`), the requesting person itself.
 *
 * The same split as in `authorValues` and for the same reason: the parser notes
 * only the intent "I am meant", who that is stands alone in the user context.
 * The values are written in lower case — Rocket.Chat creates usernames in lower
 * case, and `mention_usernames` is a keyword, so it would not compare `Mira`
 * with `mira` otherwise. A resolution via the display name is deliberately
 * absent here: the index carries only usernames, and those do not change (the
 * display name does).
 */
export function mentionValues(
  parsed: ParsedQuery,
  user: Pick<UserContext, "username">,
): string[] {
  const values = parsed.mentions.map((value) => value.trim().toLowerCase());
  // As with `authorValues`: no length filter on the own person. An empty username
  // yields a clause without hits and not silently no restriction — otherwise
  // `mentions:me` returns the unfiltered set.
  if (parsed.mentionSelf === true) values.push(user.username.toLowerCase());
  return [...new Set(values)];
}

/**
 * Usernames for the named author values. The filter alone cannot match a display
 * name completely: `u_name` stands per message in the index (from
 * message.u.name), older messages carry an old name or none (measured on the
 * corpus: 479 of 7076 messages of one person without u_name). That is why the
 * name is resolved to the usernames once per search; after that the search
 * filters on the person, not on the messages carrying the name.
 */
async function resolveAuthorNames(
  deps: SearchDeps,
  user: UserContext,
  allowedRoomIds: string[],
  authors: string[],
): Promise<string[]> {
  const key = `${user.userId}\u0000${[...authors].sort().join("\u0000")}`;
  const cached = resolvedNames.get(key);
  if (cached !== undefined && cached.expires > Date.now()) return cached.usernames;
  const body = {
    size: 0,
    query: {
      bool: {
        must: [{ terms: { u_name: authors } }],
        filter: [{ terms: { rid: allowedRoomIds } }],
      },
    },
    aggs: { usernames: { terms: { field: "u_username", size: RESOLVE_LIMIT } } },
  };
  let usernames: string[] = [];
  try {
    const response = await deps.client.search({ index: deps.alias, body });
    const buckets = (response.body as { aggregations?: { usernames?: { buckets?: unknown } } } | undefined)
      ?.aggregations?.usernames?.buckets;
    if (Array.isArray(buckets)) {
      usernames = buckets.flatMap((entry) => {
        const value = (entry as { key?: unknown }).key;
        return typeof value === "string" && !authors.includes(value) ? [value] : [];
      });
    }
  } catch (error) {
    // A failure here must not prevent the search: it stays at the filter on the
    // named value.
    deps.report?.("resolving names failed", error);
    return [];
  }
  if (resolvedNames.size > 1000) resolvedNames.clear();
  resolvedNames.set(key, { usernames, expires: Date.now() + RESOLVE_CACHE_MS });
  return usernames;
}

/** Filter clauses in the order in which they are dropped when relaxing. */
export function filterClauses(filters: FilterSpec): Array<{ name: string; clause: Record<string, unknown> }> {
  const clauses: Array<{ name: string; clause: Record<string, unknown> }> = [];
  if (!filters.allowedRoomIds) throw new Error("allowedRoomIds is missing");
  const blocked = filters.blockedUserIds ?? [];
  if (blocked.length === 0) {
    clauses.push({ name: "allowed", clause: terms(filters.allowedRoomIds) });
  } else {
    // Allow and block in ONE clause: `allowed` is the clause that never falls
    // when relaxing. If the exclusion stood next to it, a caller could remove it
    // and bring the blocked messages back.
    clauses.push({
      name: "allowed",
      clause: {
        bool: {
          filter: [
            terms(filters.allowedRoomIds),
            // Several exclusion clauses are AND-combined and thus equivalent to
            // one large one.
            { bool: { must_not: chunks([...blocked].sort(), TERMS_CHUNK).map((ids) => ({ terms: { u_id: ids } })) } },
          ],
        },
      },
    });
  }
  if (filters.requestedRoomIds !== undefined && filters.requestedRoomIds.length > 0) {
    clauses.push({ name: "rooms", clause: terms(filters.requestedRoomIds) });
  }
  if ((filters.roomNames ?? []).length > 0 || (filters.roomIds ?? []).length > 0) {
    // One clause, not two: a name can denote a channel and a direct room of the
    // same person at once ("in:sam"), and an AND of name and id would intersect
    // the two into nothing. The `should` is the union, as `in:` promises.
    const should: Record<string, unknown>[] = [];
    if ((filters.roomNames ?? []).length > 0) {
      should.push({ terms: { room_name: filters.roomNames } });
    }
    if ((filters.roomIds ?? []).length > 0) {
      should.push(terms([...(filters.roomIds ?? [])].sort()));
    }
    clauses.push({
      name: "in",
      clause: should.length === 1 ? (should[0] as Record<string, unknown>) : { bool: { should, minimum_should_match: 1 } },
    });
  }
  const authors = authorFilter(filters.authors ?? []);
  if (authors) clauses.push({ name: "authors", clause: authors });
  // Two separate clauses, not one: "without from" and "without to" are two
  // different actions, and only this way can the relaxation offer them
  // individually. Two range filters are AND-combined, so nothing changes in
  // substance.
  if (filters.after !== undefined) {
    // The day is the person's day. Without a zone it stays at UTC.
    clauses.push({ name: "after", clause: { range: { ts: { gte: dayStart(filters.after, filters.timeZone) } } } });
  }
  if (filters.before !== undefined) {
    // "before 31.10." includes 31.10.: the end is the start of the following day.
    clauses.push({ name: "before", clause: { range: { ts: { lt: dayEndExclusive(filters.before, filters.timeZone) } } } });
  }
  if (filters.hasFile === true) clauses.push({ name: "has", clause: { term: { has_file: true } } });
  // File type. Own names because the checks combine with each other
  // (`has:bild filetype:png` is narrow, `filetype:png,jpg` is wide): the
  // relaxation counts per clause name.
  if (filters.hasImage === true) clauses.push({ name: "image", clause: { terms: { file_type: [...IMAGE_TYPES] } } });
  if (filters.hasVideo === true) clauses.push({ name: "video", clause: { terms: { file_type: [...VIDEO_TYPES] } } });
  if (filters.fileTypes !== undefined && filters.fileTypes.length > 0) {
    clauses.push({ name: "filetype", clause: { terms: { file_type: filters.fileTypes } } });
  }
  // Link in the text. An own name, not "has": both filters can be set at the same
  // time, and the relaxation ("without this filter") counts per clause name — two
  // clauses with the same name would overwrite each other.
  if (filters.hasLink === true) clauses.push({ name: "link", clause: { term: { has_link: true } } });
  // Mentioned. `terms` on a keyword field: the list is an OR union ("one of the
  // named people"), as with the author filter.
  if (filters.mentions !== undefined && filters.mentions.length > 0) {
    clauses.push({ name: "mentions", clause: { terms: { mention_usernames: filters.mentions } } });
  }
  // Pinned: a term on a boolean field, no analysis needed.
  if (filters.pinned === true) clauses.push({ name: "pinned", clause: { term: { pinned: true } } });
  // Edited: the field is in the mapping and is filled per message.
  if (filters.edited === true) clauses.push({ name: "edited", clause: { exists: { field: "edited_at" } } });
  if (filters.threads === "only") clauses.push({ name: "threads", clause: { term: { is_thread_reply: true } } });
  if (filters.threads === "exclude") clauses.push({ name: "threads", clause: { term: { is_thread_reply: false } } });
  return clauses;
}

/** Splits the text at the OR marker; without OR it is one group. */
export function alternatives(text: string): string[] {
  const groups = text
    .split(/\s+OR\s+/)
    .map((group) => group.trim())
    .filter((group) => group.length > 0);
  return groups.length > 0 ? groups : [];
}

/** Words of a group, split into plain words and word prefixes (star). */
function splitPrefixes(group: string): { words: string[]; prefixes: string[] } {
  const words: string[] = [];
  const prefixes: string[] = [];
  for (const token of group.split(/\s+/).filter(Boolean)) {
    if (token.endsWith("*") && token.length > 1) prefixes.push(token.slice(0, -1));
    else words.push(token);
  }
  return { words, prefixes };
}

/**
 * The search word as a code string: lower case, without the star, without a
 * trailing punctuation mark (the rule stands in `code.ts` because the indexer
 * needs it for the word list as well).
 */
function codeWordOf(word: string): string | undefined {
  return codeWordValue(word);
}

/**
 * A code word as a clause: message text OR file content.
 *
 * Both fields carry the same string because the extracted file text arises only
 * after the message. As a `should` group with `minimum_should_match: 1` the whole
 * is a must: a message without code characters still appears in the hit when its
 * file contains the character.
 */
function codeClause(value: string): Record<string, unknown> {
  return {
    bool: {
      should: [{ term: { code_tokens: value } }, { term: { file_code_tokens: value } }],
      minimum_should_match: 1,
    },
  };
}

/** The same for a phrase: `match_phrase` per field, one is enough. */
function codePhraseClause(phrase: string, boost: number): Record<string, unknown> {
  return {
    bool: {
      should: [
        { match_phrase: { code_tokens: { query: phrase, boost } } },
        { match_phrase: { file_code_tokens: { query: phrase, boost } } },
      ],
      minimum_should_match: 1,
    },
  };
}

/**
 * Words of a group as must parts: the code word as a `term` on the field that
 * keeps the characters, the remaining words as a word group.
 *
 * The code word loses its place in the word group here. If it stood there as
 * well, the analyzer would split it again (`<?php` → `php`), and an input of
 * nothing but characters (`?>`) would have no tokens left there at all — a
 * `match` clause without tokens matches nothing, and the search would be empty.
 */
function groupParts(words: string[], prefixes: string[], typo?: TypoTolerance): Record<string, unknown>[] {
  const parts: Record<string, unknown>[] = [];
  const plain: string[] = [];
  const code: Record<string, unknown>[] = [];
  for (const word of words) {
    const value = codeWordOf(word);
    if (value === undefined) plain.push(word);
    else code.push(codeClause(value));
  }
  if (plain.length > 0) parts.push(wordGroupQuery(plain.join(" "), typo));
  for (const prefix of prefixes) {
    const value = codeWordOf(prefix);
    parts.push(value === undefined ? prefixQuery(prefix) : codeClause(value));
  }
  parts.push(...code);
  return parts;
}

/** The query from phase 0: exact with weight 4, analyzer with 1, attachments with 0.5. */
function wordGroupQuery(text: string, typo?: TypoTolerance): Record<string, unknown> {
  const should: Record<string, unknown>[] = [
    { match: { "msg.exact": { query: text, operator: "and", boost: 4 } } },
    { match: { msg: { query: text, operator: "and", boost: 1 } } },
    { match: { att_text: { query: text, operator: "and", boost: 0.5 } } },
    { match: { file_names: { query: text, operator: "and", boost: 0.5 } } },
        // Content of uploaded files: searchable, but below the message text — a
        // hit in the running text weighs more than one in an attachment.
    { match: { file_text: { query: text, operator: "and", boost: 0.5 } } },
  ];
  // Only the free text becomes fuzzy; `msg.exact` and `msg.prefix` do not, and
  // room and people filters get no fuzziness — a fuzzy room name would pull
  // foreign rooms into the hit list and the facet.
  const fuzzy = typo !== undefined && typo !== 0 ? fuzzyGroupClause(text, typo) : undefined;
  if (fuzzy !== undefined) should.push(fuzzy);
  // Without a star: every word of three or more characters also counts as a
  // word prefix. As a further alternative next to the word search, so exact hits
  // stay in front and the word group stays an AND query.
  const words = text.split(/\s+/).filter((word) => word.length > 0);
  if (words.length <= PARTIAL_MAX_WORDS && words.some((word) => word.length >= PARTIAL_MIN_CHARS)) {
    should.push(partialGroupQuery(words, "msg", "msg.prefix"));
    should.push(partialGroupQuery(words, "file_text", "file_text.prefix"));
  }
  return { bool: { should, minimum_should_match: 1 } };
}

/**
 * Words below get no fuzziness: at three characters almost every word would hit
 * half the corpus, and the hit would no longer be a typo.
 */
const FUZZY_MIN_WORD = 4;
/**
 * The first characters always count. With two fixed characters, "rescue" stays
 * apart from "resume" although the two lie only a few edits apart.
 */
const FUZZY_PREFIX_LENGTH = 2;
/** Weights: fuzzy counts, but does not carry the ranking (exact: 4 and 1). */
const FUZZY_WEIGHT = 0.3;
const FUZZY_WEIGHT_ATTACHMENT = 0.15;
/**
 * Up to this word count the search is fuzzy. Above it the input is a sentence and
 * not a keyword search, and fuzziness cost three clauses per word (measured at 20
 * words: p50 6.6 → 50.7 ms, both without hits). The exact query then applies
 * unchanged.
 */
const FUZZY_MAX_WORDS = 8;

/**
 * Weights of the word prefix search with a star (`wort*`). A star is an explicit
 * request: it carries the ranking.
 */
const PREFIX_WEIGHT = 2;
const PREFIX_WEIGHT_FILE = 0.5;

/**
 * Weight of the automatic partial word without a star. Below the word (1) and far
 * below the exact field (4): an exact hit must never be overtaken.
 */
const PARTIAL_WEIGHT = 0.5;

/**
 * From three characters a word automatically counts as a partial word. Below that
 * the word prefix would hit almost every word, and the hit would no longer be a
 * hit.
 */
const PARTIAL_MIN_CHARS = 3;

/**
 * Up to this word count the words get the partial word alternative. Above it the
 * input is a paragraph and not a keyword search, and the query would grow by two
 * clauses per field for every word (measured at 60 words: p50 14.8 → 25.4 ms). As
 * with fuzziness, only the word search then applies.
 */
const PARTIAL_MAX_WORDS = 8;

/**
 * A word of the free text as "occurs" — exact or, from four characters, fuzzy.
 * Exact weighs more than fuzzy here.
 */
function wordAlternative(word: string, typo: TypoTolerance): Record<string, unknown> {
  const should: Record<string, unknown>[] = [
    { match: { msg: { query: word, boost: 1 } } },
    { match: { att_text: { query: word, boost: 0.5 } } },
    { match: { file_names: { query: word, boost: 0.5 } } },
    { match: { file_text: { query: word, boost: 0.5 } } },
  ];
  if (word.length >= FUZZY_MIN_WORD) {
    should.push(
      { match: { msg: { query: word, fuzziness: typo, prefix_length: FUZZY_PREFIX_LENGTH, boost: FUZZY_WEIGHT } } },
      {
        match: {
          att_text: { query: word, fuzziness: typo, prefix_length: FUZZY_PREFIX_LENGTH, boost: FUZZY_WEIGHT_ATTACHMENT },
        },
      },
      {
        match: {
          file_names: { query: word, fuzziness: typo, prefix_length: FUZZY_PREFIX_LENGTH, boost: FUZZY_WEIGHT_ATTACHMENT },
        },
      },
    );
  }
  return { bool: { should, minimum_should_match: 1 } };
}

/**
 * The fuzzy branch of a word block: every word must occur, exact or fuzzy.
 *
 * One clause per word, all joined as `must`. If the fuzzy clauses stood
 * individually in the group's `should` list, ONE word would suffice, and a
 * multi-word search would become an OR search (measured at "Urlaubsplanung
 * Vertretung": 1 hit without, 2 with fuzziness).
 */
function fuzzyGroupClause(text: string, typo: TypoTolerance): Record<string, unknown> | undefined {
  const words = text.split(/\s+/).filter((word) => word.length > 0);
  if (words.length > FUZZY_MAX_WORDS) return undefined;
  return { bool: { must: words.map((word) => wordAlternative(word, typo)) } };
}

function prefixQuery(prefix: string, message = PREFIX_WEIGHT, file = PREFIX_WEIGHT_FILE): Record<string, unknown> {
  return {
    bool: {
      should: [
        { match: { "msg.prefix": { query: prefix, operator: "and", boost: message } } },
        // In the file content too: otherwise "bicycle*" would find less than
        // "bicycle", and the search would contradict itself.
        { match: { "file_text.prefix": { query: prefix, operator: "and", boost: file } } },
      ],
      minimum_should_match: 1,
    },
  };
}

/**
 * Every word as word OR word prefix, in ONE field.
 *
 * The word search next to it requires all words in the same field; this clause
 * does the same and additionally allows the word prefix per word. That is why it
 * stands as a further alternative in the same `should` list: "Zinklam Bericht"
 * does not become an OR search, because here too every word must occur.
 *
 * The word branch contributes 0 and the word prefix a fixed 0.5
 * (`constant_score`, without word frequency). With ordinary scoring the word hit
 * counted twice, and the recency bonus lost its effect — measured: with
 * "Grenzprobe" test/search/query.integration.test.ts flipped (base distance 0.02
 * against bonus 0.2).
 */
function partialGroupQuery(words: string[], field: string, prefixField: string): Record<string, unknown> {
  const clauses = words.map((word) => ({
    bool: {
      should: [
        // The word branch contributes nothing: the word itself already counts in
        // the word search next to it, a second time would weigh it twice.
        // `operator: "and"` as in the word search: a hyphenated word yields two
        // tokens, and both belong to the word.
        { match: { [field]: { query: word, operator: "and", boost: 0 } } },
        // Below three characters it stays at the word: the word prefix would hit
        // almost every word of the corpus there.
        ...(word.length < PARTIAL_MIN_CHARS
          ? []
          : // constant_score: the word prefix weighs a fixed 0.5, independent of
            // how often it stands in the text. With ordinary scoring the word
            // frequency counted twice, and the recency bonus would lose its effect
            // (measured: "Grenzprobe" flipped in
            // test/search/query.integration.test.ts).
            [
              {
                constant_score: {
                  filter: { match: { [prefixField]: { query: word, operator: "and" } } },
                  boost: PARTIAL_WEIGHT,
                },
              },
            ]),
      ],
      minimum_should_match: 1,
    },
  }));
  return { bool: { must: clauses } };
}

/** Does the search line contain a code string (in the text or as a phrase)? */
function hasCodeWord(parsed: ParsedQuery): boolean {
  if (parsed.phrases.some((phrase) => hasCodeChars(phrase))) return true;
  return alternatives(parsed.text).some((group) => {
    const { words, prefixes } = splitPrefixes(group);
    return [...words, ...prefixes].some((word) => codeWordOf(word) !== undefined);
  });
}

/** The text part of the query; `undefined` when the search only filters. */
export function textQuery(parsed: ParsedQuery, typo?: TypoTolerance): Record<string, unknown> | undefined {
  const must: Record<string, unknown>[] = [];
  for (const phrase of parsed.phrases) {
    // A phrase with code characters belongs in the field that does not split it:
    // `"<?php"` would stand in the exact message field as `"php"` and would hit
    // exactly the hits that prompted the fix.
    if (hasCodeChars(phrase)) must.push(codePhraseClause(phrase, 6));
    // Phrase in the exact subfield, weighted high: it is the most precise statement.
    else must.push({ match_phrase: { "msg.exact": { query: phrase, boost: 6 } } });
  }

  const groups = alternatives(parsed.text);
  const groupClauses: Record<string, unknown>[] = [];
  for (const group of groups) {
    const { words, prefixes } = splitPrefixes(group);
    const parts = groupParts(words, prefixes, typo);
    if (parts.length === 1) groupClauses.push(parts[0] as Record<string, unknown>);
    else if (parts.length > 1) groupClauses.push({ bool: { must: parts } });
  }
  if (groupClauses.length === 1) must.push(groupClauses[0] as Record<string, unknown>);
  else if (groupClauses.length > 1) must.push({ bool: { should: groupClauses, minimum_should_match: 1 } });

  // dateiname:/filename:: only the file name, every word as AND. Stands as its
  // own condition next to the free text rather than as its alternative — the
  // filter should narrow, not widen the selection.
  if (parsed.fileNames !== undefined && parsed.fileNames.length > 0) {
    must.push({ match: { file_names: { query: parsed.fileNames.join(" "), operator: "and", boost: 1 } } });
  }

  return must.length === 0 ? undefined : { bool: { must } };
}

/**
 * The exclusion clauses (`must_not`) for words from `-wort`. Public because the
 * suggestions would otherwise count documents the search excludes.
 *
 * The exclusion also checks the prefix fields: since the word prefix counts from
 * three characters without a star, `Kryo` would otherwise hit messages that
 * `-Kryo` could not exclude again — the input would then say something other
 * than the hit list. An exclusion only shrinks the set; it cannot add hits.
 */
export function exclusionQuery(excludes: string[]): Record<string, unknown>[] {
  return excludes.flatMap((exclude): Record<string, unknown>[] => {
    // A code word checks the SAME field as the positive search. Via the analysed
    // field, `-<?php` would otherwise remove every message with the bare word
    // `php`, and the list would say something other than the input (the same rule
    // as for the word prefixes).
    const code = codeWordOf(exclude);
    if (code !== undefined) return [codeClause(code)];
    return [
      { match_phrase: { "msg.exact": { query: exclude } } },
      { match: { msg: { query: exclude, operator: "and" } } },
      // The file content too: "invoice -advertising" should not show a file whose
      // content is only about advertising.
      { match: { file_text: { query: exclude, operator: "and" } } },
      { match: { "msg.prefix": { query: exclude, operator: "and" } } },
      { match: { "file_text.prefix": { query: exclude, operator: "and" } } },
    ];
  });
}

/**
 * The exclusion clauses from negated filters: `-in:alpha` removes the hits of
 * that room, `-has:file` the ones with an attachment, `-is:pinned` the pinned
 * ones.
 *
 * Deliberately `must_not` and not `filterClauses`: a negation is an exclusion
 * like `-wort`, not a filter the relaxation can drop individually. It checks the
 * same field as the positive counterpart (`room_name`, `u_username`,
 * `mention_usernames`, `has_file`, `has_link`, `pinned`, `is_thread_reply`,
 * `edited_at`) — otherwise the input would say something other than the list.
 */
export function negatedFilterQuery(filters: FilterSpec): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  if (filters.excludeRoomNames !== undefined && filters.excludeRoomNames.length > 0) {
    out.push({ terms: { room_name: filters.excludeRoomNames } });
  }
  if (filters.excludeRoomIds !== undefined && filters.excludeRoomIds.length > 0) {
    out.push(terms([...filters.excludeRoomIds].sort()));
  }
  const authors = authorFilter(filters.excludeAuthors ?? []);
  if (authors !== undefined) out.push(authors);
  if (filters.excludeMentions !== undefined && filters.excludeMentions.length > 0) {
    out.push({ terms: { mention_usernames: filters.excludeMentions } });
  }
  if (filters.excludeFile === true) out.push({ term: { has_file: true } });
  if (filters.excludeLink === true) out.push({ term: { has_link: true } });
  if (filters.excludePinned === true) out.push({ term: { pinned: true } });
  if (filters.excludeThreads === true) out.push({ term: { is_thread_reply: true } });
  if (filters.excludeEdited === true) out.push({ exists: { field: "edited_at" } });
  return out;
}

function sortClauses(sort: SortMode): Record<string, unknown>[] {
  switch (sort) {
    case "newest":
      return [{ ts: { order: "desc" } }, { id: { order: "asc" } }];
    case "oldest":
      return [{ ts: { order: "asc" } }, { id: { order: "asc" } }];
    case "relevance":
      // `id` as the last key: search_after needs a unique order.
      return [{ _score: { order: "desc" } }, { ts: { order: "desc" } }, { id: { order: "asc" } }];
  }
}

/**
 * Nearness: hits from rooms the person wrote in recently, and own contributions,
 * get a small bonus.
 *
 * The bonus stands as `constant_score` in a `should` clause and not as a filter
 * function in the `function_score`: a filter function whose filter does not apply
 * returns the default value 1 in OpenSearch 3.10 and thereby lifts exactly the
 * FAR hits (measured on the node on 04.12.2026). A `should` clause contributes 0
 * when it does not match; `minimum_should_match: 0` leaves the selection
 * untouched — the bonus only shifts points.
 */
const NEARNESS_DAYS = 90;
/** Own messages count a little less than the room itself. */
const NEARNESS_OWN_SHARE = 0.5;
/**
 * Upper bound of the near rooms per person. Someone writing in more than 200
 * rooms is a special case; the clause must not grow with every further room.
 */
const NEARNESS_MAX_ROOMS = 200;
/** Period in which the near rooms are reused per person. */
const NEARNESS_CACHE_MS = 10 * 60_000;
/** Remember briefly after a failure: otherwise every search pays for the broken query. */
const NEARNESS_FAILURE_MS = 60_000;
const NEARNESS_CACHE_ENTRIES = 1_000;

export interface Nearness {
  userId: string;
  /** Rooms with an own message in the last 90 days. */
  roomIds: string[];
}

const nearnessCache = new Map<string, { roomIds: string[]; expiresAt: number }>();

function rememberNearness(key: string, roomIds: string[], now: number, ttl = NEARNESS_CACHE_MS): void {
  // A Map keeps the insertion order: the oldest entry falls first.
  if (nearnessCache.size >= NEARNESS_CACHE_ENTRIES && !nearnessCache.has(key)) {
    const oldest = nearnessCache.keys().next().value;
    if (oldest !== undefined) nearnessCache.delete(oldest);
  }
  nearnessCache.set(key, { roomIds, expiresAt: now + ttl });
}

function nearRoomIdsOf(body: unknown): string[] {
  const aggregations = (body as { aggregations?: { rooms?: { buckets?: unknown } } }).aggregations;
  const buckets = aggregations?.rooms?.buckets;
  if (!Array.isArray(buckets)) return [];
  return buckets.flatMap((bucket: { key?: unknown }) =>
    typeof bucket.key === "string" && bucket.key.length > 0 ? [bucket.key] : [],
  );
}

async function nearRoomIds(deps: SearchDeps, userId: string): Promise<string[]> {
  // Key with the alias: two indexes in the same process (tests) must not share
  // the same nearness.
  const key = `${deps.alias}\u0000${userId}`;
  const now = Date.now();
  const cached = nearnessCache.get(key);
  if (cached !== undefined && cached.expiresAt > now) return cached.roomIds;
  let roomIds: string[];
  try {
    const response = await deps.client.search({
      index: deps.alias,
      body: {
        size: 0,
        track_total_hits: false,
        query: {
          bool: {
            filter: [{ term: { u_id: userId } }, { range: { ts: { gte: `now-${NEARNESS_DAYS}d` } } }],
          },
        },
        aggs: { rooms: { terms: { field: "rid", size: NEARNESS_MAX_ROOMS } } },
      },
    });
    roomIds = nearRoomIdsOf(response.body);
  } catch (error) {
    // A refinement of the ranking must not make the search fail: without the list
    // the bonus stays off, the hits come anyway. Remembered briefly so that not
    // every search pays for the same broken query.
    deps.report?.("nearness query failed", error);
    rememberNearness(key, [], now, NEARNESS_FAILURE_MS);
    return [];
  }
  rememberNearness(key, roomIds, now);
  return roomIds;
}

/**
 * The nearness for a request; `undefined` means "no bonus".
 *
 * Only with the sorting by relevance: with newest/oldest the order is a promise,
 * and a bonus could only break it. Without a weight the extra query is dropped as
 * well.
 */
export async function nearnessOf(deps: SearchDeps, user: UserContext, sort: SortMode): Promise<Nearness | undefined> {
  if ((deps.config.nearnessWeight ?? 0) <= 0 || sort !== "relevance") return undefined;
  return { userId: user.userId, roomIds: await nearRoomIds(deps, user.userId) };
}

function recencyWrapper(query: Record<string, unknown>, config: SearchConfig): Record<string, unknown> {
  if (config.recencyWeight <= 0) return query;
  return {
    function_score: {
      query,
      functions: [
        {
          gauss: {
            ts: { origin: "now", scale: `${config.recencyHalfLifeDays}d`, decay: 0.5 },
          },
          weight: config.recencyWeight,
        },
      ],
      // sum instead of multiply: the bonus lies in [0; weight] and can only flip
      // a ranking where the base points lie close together.
      score_mode: "sum",
      boost_mode: "sum",
    },
  };
}

/**
 * Appends the nearness bonus as `should` clauses to the hit query.
 *
 * Appended, not assigned: a later selection clause in `should` must not vanish
 * silently. `minimum_should_match` is set only when the query does not already
 * carry it. Without the 0 the selection would still stay intact today — the
 * `filter` is always set, and OpenSearch then evaluates `should` as pure point
 * contributions by default —, but the promise should not hang on that
 * assumption.
 */
function addNearness(
  bool: Record<string, unknown>,
  config: SearchConfig,
  sort: SortMode,
  nearness: Nearness | undefined,
): void {
  const weight = config.nearnessWeight ?? 0;
  // With newest/oldest the order is a promise; no point bonus may interfere
  // there.
  if (weight <= 0 || sort !== "relevance" || nearness === undefined) return;
  const should = Array.isArray(bool.should) ? (bool.should as Array<Record<string, unknown>>) : [];
  if (nearness.roomIds.length > 0) {
    should.push({ constant_score: { filter: { terms: { rid: nearness.roomIds } }, boost: weight } });
  }
  should.push({
    constant_score: { filter: { term: { u_id: nearness.userId } }, boost: weight * NEARNESS_OWN_SHARE },
  });
  bool.should = should;
  if (bool.minimum_should_match === undefined) bool.minimum_should_match = 0;
}

/**
 * The request to OpenSearch's highlighter.
 *
 * The German analyzer splits a compound and puts the base word and the word parts
 * on the SAME position; a `match` clause with `operator: and` therefore suffices
 * as soon as one part occurs. A snippet that searches the whole word as a string
 * finds no match in such a hit and shows the start of the message instead. The
 * highlighter works with the same analysis as the query and names the place for
 * real.
 *
 * Only fields a clause hits: `msg`, `att_text` and `file_names`. The file content
 * stays with its own snippet: a highlighter on `file_text` fails on large files
 * (measured 03.12.2026: 1 M characters → 400, the whole search fails — the
 * extraction caps exactly there), and for the preview field `file_text_preview`
 * no clause matches, so nothing would come back anyway.
 *
 * `encoder: "html"` escapes the text and leaves only the own tags standing — the
 * same promise as `buildSnippet` (only `<mark>`). The best fragment per field is
 * delivered; if it is missing, `snippetOf` builds the snippet as before.
 */
function highlightRequest(): Record<string, unknown> {
  const field = (): Record<string, unknown> => ({
    type: "unified",
    fragment_size: SNIPPET_LENGTH,
    number_of_fragments: 1,
  });
  return {
    encoder: "html",
    pre_tags: ["<mark>"],
    post_tags: ["</mark>"],
    fields: { msg: field(), att_text: field(), file_names: field() },
  };
}

export function buildSearchBody(input: BodyInput): Record<string, unknown> {
  const { parsed, filters, sort, size, config } = input;
  const clauses = filterClauses(filters);
  const filter = clauses.map((entry) => entry.clause);
  const text = textQuery(parsed, typoOf(config));
  const mustNot = [...exclusionQuery(parsed.excludes), ...negatedFilterQuery(filters)];

  const bool: Record<string, unknown> = { filter };
  if (text !== undefined) bool.must = [text];
  if (mustNot.length > 0) bool.must_not = mustNot;

  addNearness(bool, config, sort, input.nearness);
  const query = recencyWrapper({ bool }, config);
  const body: Record<string, unknown> = {
    size,
    track_total_hits: true,
    query,
    sort: sortClauses(sort),
    // The full file content stays in the index: it is up to 1 M characters large
    // and would bloat every hit response by megabytes. For snippet and heading the
    // start is enough (file_text_preview). The hit row does not need room topic
    // and description — they stand in the room row that comes from the
    // aggregation. The code fields are derived from the same text and are never
    // read out of the response.
    _source: { excludes: ["file_text", "room_topic", "room_description", "code_tokens", "file_code_tokens"] },
  };
  if (input.searchAfter !== undefined) body.search_after = input.searchAfter;
  // Only a text search has a match to name.
  if (text !== undefined) body.highlight = highlightRequest();
  body.aggs = aggregations(parsed, filters);
  return body;
}

/**
 * Fields an export row needs; nothing more comes along.
 *
 * The text column has the same sources as the snippet of the hit list: message
 * text, start of the file content, description of the attachment, file name.
 * Without the three additional fields a row would stay empty whose hit sits in
 * the content of a file — exactly the case one exports a record for. The full
 * file content stays out: it is up to 1 M characters large.
 */
export const EXPORT_SOURCE_FIELDS: readonly string[] = [
  "id",
  "rid",
  "room_name",
  "room_type",
  "u_id",
  "u_username",
  "u_name",
  "ts",
  "msg",
  "file_text_preview",
  "att_text",
  "file_names",
];

/**
 * The body for the export.
 *
 * The same query as `buildSearchBody` — filter, search line, exclusion, weighting,
 * sorting —, but without facets, without room rows, without highlighting and with
 * a narrow field list: the file needs columns, not snippets. The order stays the
 * same as in the list; that is why it comes from `sortClauses` and not from a
 * rule of its own.
 */
export function buildExportBody(input: BodyInput): Record<string, unknown> {
  const { parsed, filters, sort, size, config } = input;
  const clauses = filterClauses(filters);
  const text = textQuery(parsed, typoOf(config));
  const mustNot = [...exclusionQuery(parsed.excludes), ...negatedFilterQuery(filters)];

  const bool: Record<string, unknown> = { filter: clauses.map((entry) => entry.clause) };
  if (text !== undefined) bool.must = [text];
  if (mustNot.length > 0) bool.must_not = mustNot;

  addNearness(bool, config, sort, input.nearness);
  const body: Record<string, unknown> = {
    size,
    track_total_hits: input.countTotal ?? true,
    query: recencyWrapper({ bool }, config),
    sort: sortClauses(sort),
    _source: { includes: [...EXPORT_SOURCE_FIELDS] },
  };
  if (input.searchAfter !== undefined) body.search_after = input.searchAfter;
  return body;
}

function aggregations(parsed: ParsedQuery, filters: FilterSpec): Record<string, unknown> {
  const aggs: Record<string, unknown> = {
    rooms: {
      terms: { field: "rid", size: FACET_SIZE },
      aggs: { label: { top_hits: { size: 1, _source: { includes: ["room_name", "room_type"] } } } },
    },
    authors: {
      terms: { field: "u_username", size: FACET_SIZE },
      aggs: { label: { top_hits: { size: 1, _source: { includes: ["u_name"] } } } },
    },
  };
  const groups = alternatives(parsed.text);
  if (groups.length === 1) {
    const { words } = splitPrefixes(groups[0] as string);
    // The same split as in the search: next to a list of nothing but code words
    // the number of hits for `php` would otherwise stand — a number that does not
    // belong to the shown set.
    const plain: string[] = [];
    const code: Record<string, unknown>[] = [];
    for (const word of words) {
      const value = codeWordOf(word);
      if (value === undefined) plain.push(word);
      else code.push(codeClause(value));
    }
    const clauses: Record<string, unknown>[] = [];
    if (plain.length > 0) clauses.push({ match: { "msg.exact": { query: plain.join(" "), operator: "and" } } });
    clauses.push(...code);
    if (clauses.length === 1) aggs.exact = { filter: clauses[0] };
    else if (clauses.length > 1) aggs.exact = { filter: { bool: { must: clauses } } };
  }
  const roomHits = roomHitsAggregation(parsed, filters);
  if (roomHits !== undefined) aggs.room_hits = roomHits;
  return aggs;
}

/* ------------------------------------------------------ Room rows */

/**
 * How many room rows a search brings at most. The list stands above the hit
 * list; more than a handful pushes the messages away.
 */
const ROOM_HITS_SIZE = 5;

/** Fields the room row needs; nothing more comes from the hit document. */
const ROOM_HIT_FIELDS = ["rid", "room_name", "room_type", "room_topic", "room_description"];

/**
 * The text of the search over ONE room field.
 *
 * An own query instead of a shared `multi_match` because topic and description
 * are evaluated separately: the topic carries the row before the description, not
 * on equal terms next to it. The word groups keep the rule of the message search
 * (every word must occur, `OR` separates groups, `wort*` is a word prefix); the
 * search here is not fuzzy — a typo in the topic should not pull a foreign room
 * in.
 */
function roomFieldQuery(parsed: ParsedQuery, field: "room_topic" | "room_description"): Record<string, unknown> | undefined {
  const must: Record<string, unknown>[] = [];
  for (const phrase of parsed.phrases) {
    must.push({ match_phrase: { [field]: { query: phrase } } });
  }
  const groupClauses: Record<string, unknown>[] = [];
  for (const group of alternatives(parsed.text)) {
    const { words, prefixes } = splitPrefixes(group);
    const parts: Record<string, unknown>[] = [];
    if (words.length > 0) parts.push({ match: { [field]: { query: words.join(" "), operator: "and" } } });
    // `match_phrase_prefix` is the counterpart of `wort*`: the term must stand at
    // the word prefix, the continuation stays open.
    for (const prefix of prefixes) parts.push({ match_phrase_prefix: { [field]: { query: prefix } } });
    if (parts.length === 1) groupClauses.push(parts[0] as Record<string, unknown>);
    else if (parts.length > 1) groupClauses.push({ bool: { must: parts } });
  }
  if (groupClauses.length === 1) must.push(groupClauses[0] as Record<string, unknown>);
  else if (groupClauses.length > 1) must.push({ bool: { should: groupClauses, minimum_should_match: 1 } });
  return must.length === 0 ? undefined : { bool: { must } };
}

/**
 * The exclusion (`-wort`) for the room rows.
 *
 * It must check the SAME field as the positive search: otherwise the room row
 * shows a room whose topic the input explicitly removes ("invoice check
 * -advertising" against the topic "… advertising"). The exclusion of the message
 * search is no good for that — it checks message texts, and a room should not
 * disappear because one of its messages contains the word.
 */
function roomExclusionQuery(excludes: string[]): Record<string, unknown>[] {
  return excludes.flatMap((exclude) => {
    const term = exclude.endsWith("*") ? exclude.slice(0, -1) : exclude;
    if (term.length === 0) return [];
    const clauses: Record<string, unknown>[] = [
      { match: { room_topic: { query: term, operator: "and" } } },
      { match: { room_description: { query: term, operator: "and" } } },
    ];
    // As with the messages the exclusion also counts the word prefix
    // (`msg.prefix`): otherwise the input would not remove a room whose topic
    // carries the word only as a word part. Below three characters it stays at the
    // word — the same threshold as `de_prefix` (edge_ngram from three characters).
    // A star in `-wort*` changes nothing here; it is a word prefix anyway.
    if (term.length >= PARTIAL_MIN_CHARS) {
      clauses.push(
        { match_phrase_prefix: { room_topic: { query: term } } },
        { match_phrase_prefix: { room_description: { query: term } } },
      );
    }
    return clauses;
  });
}

/**
 * The aggregation for room rows — in the SAME call as the hits.
 *
 * Why `global`: aggregations count on the hit set. If the searched word stands
 * ONLY in the topic, the hit set is empty, and an ordinary aggregation would see
 * nothing — exactly the case this exists for. `global` lifts the binding to the
 * hit query; that is why every branch carries the access control itself, from the
 * same `filterClauses` source as the search: allowed rooms, set filters, block
 * list and `-wort`.
 *
 * Why topic and description separately: they are two fields with their own
 * weight. A hit in the topic should show the room, not its messages; that is why
 * `room_topic` stands in no hit query but only here.
 *
 * One `terms` bucket per room: all messages of a room carry the same topic,
 * without this grouping the largest room would fill the list with itself. The
 * order within a branch is the room's hit count — there is no relevance measure
 * of its own here, and a larger room is the more useful row for the same topic
 * word.
 */
function roomHitsAggregation(parsed: ParsedQuery, filters: FilterSpec): Record<string, unknown> | undefined {
  // A code string does not belong in topic and description: both carry only the
  // German analyzer, and `<?php` would fall apart into `php` there again. A room
  // with "PHP" in the topic would otherwise appear as a room row while no message
  // matches.
  if (hasCodeWord(parsed)) return undefined;
  const topic = roomFieldQuery(parsed, "room_topic");
  const description = roomFieldQuery(parsed, "room_description");
  // Without search text (a pure filter search) there is no topic to hit.
  if (topic === undefined || description === undefined) return undefined;
  const clauses = filterClauses(filters).map((entry) => entry.clause);
  const mustNot = roomExclusionQuery(parsed.excludes);
  // `-in:alpha` also removes the room row of this room: otherwise a room would
  // stand above the list whose messages the input explicitly excludes. Only the
  // room name — a message negation (`-has:file`) says nothing about the topic of a
  // room and must not delete a room row.
  if (filters.excludeRoomNames !== undefined && filters.excludeRoomNames.length > 0) {
    mustNot.push({ terms: { room_name: filters.excludeRoomNames } });
  }
  // A direct room is removed by its id — it carries no name in the index.
  if (filters.excludeRoomIds !== undefined && filters.excludeRoomIds.length > 0) {
    mustNot.push(terms([...filters.excludeRoomIds].sort()));
  }
  // Rights, filters and `-wort` apply to every branch individually: the
  // aggregation stands `global` and does not see the hit set of the search.
  const scoped = (must: Record<string, unknown>[]): Record<string, unknown> => ({
    bool: {
      filter: clauses,
      must,
      ...(mustNot.length > 0 ? { must_not: mustNot } : {}),
    },
  });
  const branch = (text: Record<string, unknown>): Record<string, unknown> => ({
    filter: scoped([text]),
    aggs: {
      rooms: {
        terms: { field: "rid", size: ROOM_HITS_SIZE },
        aggs: { label: { top_hits: { size: 1, _source: { includes: ROOM_HIT_FIELDS } } } },
      },
    },
  });
  return {
    global: {},
    aggs: {
      topic: branch(topic),
      description: branch(description),
      // The total number of matching rooms. A room that hits in both fields is
      // ONE room: that is why the union counts, not the sum of the two branches.
      // Same call, no second query. The default accuracy is enough (exact up to
      // 3000 rooms; above that an estimate that can lie too low — that is what the
      // cap in performSearch is for).
      total: {
        filter: scoped([{ bool: { should: [topic, description], minimum_should_match: 1 } }]),
        aggs: { rooms: { cardinality: { field: "rid" } } },
      },
    },
  };
}

/* ------------------------------------------------------------------ Cursor */

interface CursorPayload {
  v: 1;
  f: string;
  s: unknown[];
  /**
   * The sort this page was created with. Without it an open page would get a 400
   * after a change of the default sort: the fingerprint would contain the new
   * sort, but the pointer stems from the old one.
   */
  r?: SortMode;
}

/** Fingerprint of the request without the cursor: a cursor belongs to exactly one search. */
export function queryFingerprint(input: {
  parsed: ParsedQuery;
  filters: FilterSpec;
  sort: SortMode;
  size: number;
  /** Resolved typo tolerance; 0 or absent changes nothing. */
  typo?: TypoTolerance;
}): string {
  const material = JSON.stringify({
    text: input.parsed.text,
    // The allowed rooms belong to the fingerprint: otherwise a foreign person
    // continues a page position that stems from a different set of rights.
    allowedRoomIds: [...input.filters.allowedRoomIds].sort(),
    // Likewise the block list: if it changes, the old page position is from a
    // different set of rights. Only when there is one: otherwise every open
    // pointer without blocks would get a new fingerprint on deploy and the first
    // "more hits" request a 400.
    ...(input.filters.blockedUserIds !== undefined && input.filters.blockedUserIds.length > 0
      ? { blockedUserIds: [...input.filters.blockedUserIds].sort() }
      : {}),
    phrases: input.parsed.phrases,
    excludes: input.parsed.excludes,
    // `dateiname:` words do not stand in `text`: without them two different file
    // name searches would have the same fingerprint, and a cursor from one would
    // continue in the other.
    ...(input.parsed.fileNames !== undefined && input.parsed.fileNames.length > 0
      ? { fileNames: input.parsed.fileNames }
      : {}),
    roomNames: input.filters.roomNames ?? [],
    requestedRoomIds: [...(input.filters.requestedRoomIds ?? [])].sort(),
    // The ids the room names stand for in a direct room: they change when the
    // room is created or renamed, so an old page position belongs to another
    // search.
    ...((input.filters.roomIds ?? []).length > 0 ? { roomIds: [...(input.filters.roomIds ?? [])].sort() } : {}),
    authors: [...(input.filters.authors ?? [])].sort(),
    // Only when set (like `pinned`): otherwise every open page would get a new
    // fingerprint on deploy and the first "more hits" request a 400.
    ...((input.filters.mentions ?? []).length > 0 ? { mentions: [...(input.filters.mentions ?? [])].sort() } : {}),
    after: input.filters.after ?? null,
    before: input.filters.before ?? null,
    // The zone only when it has an effect: an open page without a period should
    // not suddenly get a new fingerprint on deploy.
    ...((input.filters.after ?? input.filters.before) !== undefined && input.filters.timeZone !== undefined
      ? { timeZone: input.filters.timeZone }
      : {}),
    hasFile: input.filters.hasFile ?? false,
    // Only when set, for the same reason as with `pinned` and `mentions`.
    ...(input.filters.hasLink === true ? { hasLink: true } : {}),
    ...(input.filters.hasImage === true ? { hasImage: true } : {}),
    ...(input.filters.hasVideo === true ? { hasVideo: true } : {}),
    ...((input.filters.fileTypes ?? []).length > 0 ? { fileTypes: [...(input.filters.fileTypes ?? [])].sort() } : {}),
    // Only when set: otherwise every open page would get a new fingerprint on
    // deploy (as with `typo` and the zone).
    ...(input.filters.pinned === true ? { pinned: true } : {}),
    ...(input.filters.edited === true ? { edited: true } : {}),
    // Negated filters belong to it: a page created with `-in:alpha` belongs to a
    // different search than one without.
    ...(input.filters.excludeRoomNames !== undefined && input.filters.excludeRoomNames.length > 0
      ? { excludeRoomNames: [...input.filters.excludeRoomNames].sort() }
      : {}),
    ...((input.filters.excludeRoomIds ?? []).length > 0
      ? { excludeRoomIds: [...(input.filters.excludeRoomIds ?? [])].sort() }
      : {}),
    ...(input.filters.excludeAuthors !== undefined && input.filters.excludeAuthors.length > 0
      ? { excludeAuthors: [...input.filters.excludeAuthors].sort() }
      : {}),
    ...(input.filters.excludeMentions !== undefined && input.filters.excludeMentions.length > 0
      ? { excludeMentions: [...input.filters.excludeMentions].sort() }
      : {}),
    ...(input.filters.excludeFile === true ? { excludeFile: true } : {}),
    ...(input.filters.excludeLink === true ? { excludeLink: true } : {}),
    ...(input.filters.excludePinned === true ? { excludePinned: true } : {}),
    ...(input.filters.excludeThreads === true ? { excludeThreads: true } : {}),
    ...(input.filters.excludeEdited === true ? { excludeEdited: true } : {}),
    threads: input.filters.threads,
    sort: input.sort,
    size: input.size,
    // Only when it has an effect: otherwise every open page of an installation
    // with the tolerance switched off would get a new fingerprint on deploy.
    ...(input.typo !== undefined && input.typo !== 0 ? { typo: input.typo } : {}),
  });
  return createHash("sha256").update(material).digest("hex").slice(0, 16);
}

export function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

/**
 * Sort from a page pointer, without checking it yet.
 *
 * The check stays with `decodeCursor`: here only the sort the page had is read, so
 * the continuation takes it over. An unusable pointer returns `undefined` and
 * later falls on the same error as before.
 */
export function cursorSort(cursor: string): SortMode | undefined {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Partial<CursorPayload>;
    return parsed.r !== undefined && SORT_MODES.includes(parsed.r) ? parsed.r : undefined;
  } catch {
    return undefined;
  }
}

export function decodeCursor(cursor: string, fingerprint: string): unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new HttpError(400, "cursor is not a valid page pointer.", ERROR_CODES.invalidRequest);
  }
  const payload = parsed as Partial<CursorPayload>;
  if (payload.v !== 1 || !Array.isArray(payload.s) || typeof payload.f !== "string") {
    throw new HttpError(400, "cursor is not a valid page pointer.", ERROR_CODES.invalidRequest);
  }
  // Scalars only: the value goes unchanged into search_after, and an object there
  // is not a page position but an error in the call.
  if (!payload.s.every((value) => typeof value === "string" || typeof value === "number")) {
    throw new HttpError(400, "cursor is not a valid page pointer.", ERROR_CODES.invalidRequest);
  }
  if (payload.f !== fingerprint) {
    throw new HttpError(400, "cursor belongs to another search; start again without cursor.", ERROR_CODES.invalidRequest);
  }
  return payload.s;
}

/* --------------------------------------------------------------- Result */

export interface RawHit {
  _id?: unknown;
  _score?: unknown;
  _source?: Record<string, unknown>;
  /** Snippets of the highlighter per field; accessory, the search does not depend on it. */
  highlight?: unknown;
  sort?: unknown[];
}

export interface RawBody {
  took?: unknown;
  hits?: { total?: unknown; hits?: unknown };
  aggregations?: Record<string, unknown>;
}

export function totalOf(total: unknown): number {
  if (typeof total === "number") return total;
  const value = (total as { value?: unknown } | undefined)?.value;
  return typeof value === "number" ? value : 0;
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Strings from a list field of the index; `undefined` when none is left. */
function stringsOrUndefined(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
  return out.length > 0 ? out : undefined;
}

function isoOrUndefined(value: unknown): string | undefined {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  return undefined;
}

/**
 * Snippet and heading of a hit.
 *
 * The snippet is built from the text the match really sits in: first the message
 * text, then the content of uploaded files, then the description of the
 * attachment, last the file name. If the hit sits in the content, the file name
 * comes along as heading; if it sits only in the name, the name is highlighted and
 * no snippet is shown.
 *
 * Per text a snippet of the highlighter has precedence: it knows the match even
 * when the hit came about through a word part of the analyzer. The order stays the
 * one of the own build.
 *
 * The file content always comes from the own build. The query hits `file_text`,
 * and a highlighter on it fails on large files: measured on 03.12.2026 the node
 * answers with 400 at 1 M characters and the whole search fails (the extraction
 * caps exactly there).
 */
function snippetOf(
  source: Record<string, unknown>,
  terms: string[],
  highlight: Record<string, string[]>,
): { snippet: string; contentFile?: string } {
  const msg = stringOrUndefined(source.msg);
  const fileNames = stringOrUndefined(source.file_names);

  const fromMessage = highlight.msg?.[0];
  if (fromMessage !== undefined) {
    // The node highlights only what it finds in `msg`. A code string, however,
    // stands in `code_tokens`/`file_code_tokens` — it then marks only the ordinary
    // word next to it, and the hit would look as if the string did not match. If
    // one of the local texts contains it, the local snippet is built.
    const codeTerms = terms.filter((term) => hasCodeChars(term));
    const localTexts = [msg, fileNames, stringOrUndefined(source.file_text), stringOrUndefined(source.att_text)].filter(
      (text): text is string => text !== undefined,
    );
    const localMarksCode = codeTerms.length > 0 && localTexts.some((text) => containsTerm(text, terms));
    if (!localMarksCode) return { snippet: fromMessage };
  }
  if (msg !== undefined && containsTerm(msg, terms)) return { snippet: buildSnippet(msg, terms) };

  const fileText = stringOrUndefined(source.file_text_preview) ?? stringOrUndefined(source.file_text);
  if (fileText !== undefined && containsTerm(fileText, terms)) {
    return {
      snippet: buildSnippet(fileText, terms, FILE_SNIPPET_LENGTH),
      ...(fileNames !== undefined ? { contentFile: fileNames } : {}),
    };
  }

  const fromAttachment = highlight.att_text?.[0];
  if (fromAttachment !== undefined) return { snippet: fromAttachment };
  const attText = stringOrUndefined(source.att_text);
  if (attText !== undefined && containsTerm(attText, terms)) return { snippet: buildSnippet(attText, terms) };

  const fromFileName = highlight.file_names?.[0];
  if (fromFileName !== undefined) return { snippet: fromFileName };
  if (fileNames !== undefined && containsTerm(fileNames, terms)) return { snippet: buildSnippet(fileNames, terms) };

  // No text carries a match (filter hit, highlight in the teaser): as before the
  // first text present.
  return { snippet: buildSnippet(msg ?? fileText ?? attText ?? fileNames ?? "", terms) };
}

/** The usable snippets from the highlight response; everything else drops out. */
function highlightFragmentsOf(raw: RawHit): Record<string, string[]> {
  const block = raw.highlight;
  if (block === null || typeof block !== "object" || Array.isArray(block)) return {};
  const out: Record<string, string[]> = {};
  for (const [field, value] of Object.entries(block as Record<string, unknown>)) {
    if (!Array.isArray(value)) continue;
    const fragments = value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
    if (fragments.length > 0) out[field] = fragments;
  }
  return out;
}

/**
 * The name a person sees for a room.
 *
 * A direct room has no name of its own: the index carries the concatenation of
 * the usernames ("mirasam") or, on some installations, nothing at all. The only
 * truthful name is the person's own view of the room, from their subscription —
 * and that is per viewer, so it is resolved here and never written into the
 * index, which serves every viewer with one document.
 *
 * For every other room type the indexed name stays.
 */
export function roomNameOf(
  user: UserContext,
  useRealName: boolean,
): (rid: string, roomType: string | undefined, indexed: string | undefined) => string | undefined {
  const labels = user.directRoomLabels;
  if (labels === undefined || labels.size === 0) {
    return (_rid, _roomType, indexed) => indexed;
  }
  return (rid, roomType, indexed) => {
    if (roomType !== "d") return indexed;
    const label = labels.get(rid);
    if (label === undefined) return indexed;
    return personLabel(useRealName, label.fname, label.name) ?? indexed;
  };
}

function mapHit(
  raw: RawHit,
  terms: string[],
  useRealName: boolean,
  roomName: (rid: string, roomType: string | undefined, indexed: string | undefined) => string | undefined,
): SearchHit {
  const source = raw._source ?? {};
  const { snippet, contentFile } = snippetOf(source, terms, highlightFragmentsOf(raw));
  const username = stringOrUndefined(source.u_username);
  const hit: SearchHit = {
    id: stringOrUndefined(source.id) ?? stringOrUndefined(raw._id) ?? "",
    rid: stringOrUndefined(source.rid) ?? "",
    author: {
      id: stringOrUndefined(source.u_id),
      username,
      name: personLabel(useRealName, stringOrUndefined(source.u_name), username),
    },
    snippet,
    hasFile: source.has_file === true,
    isThreadReply: source.is_thread_reply === true,
  };
  if (contentFile !== undefined) hit.contentFile = contentFile;
  const roomType = stringOrUndefined(source.room_type);
  if (roomType !== undefined) hit.roomType = roomType;
  const shownRoom = roomName(hit.rid, roomType, stringOrUndefined(source.room_name));
  if (shownRoom !== undefined) hit.roomName = shownRoom;
  const ts = isoOrUndefined(source.ts);
  if (ts !== undefined) hit.ts = ts;
  const editedAt = isoOrUndefined(source.edited_at);
  if (editedAt !== undefined) hit.editedAt = editedAt;
  const tmid = stringOrUndefined(source.tmid);
  if (tmid !== undefined) hit.tmid = tmid;
  // The index knows the attachment names as one string; the row in the hit list
  // shows them when they are there. The size is not indexed.
  const attachmentNames = stringOrUndefined(source.file_names);
  if (attachmentNames !== undefined) hit.attachmentNames = attachmentNames;
  // Identifier and type of the file for the image preview. Both are additive; an
  // old index without the fields does not deliver them, and the interface stays at
  // the file block.
  const fileId = stringOrUndefined(source.file_id);
  if (fileId !== undefined) hit.fileId = fileId;
  const fileTypes = stringsOrUndefined(source.file_type);
  if (fileTypes !== undefined) hit.fileTypes = fileTypes;
  if (typeof raw._score === "number") hit.score = raw._score;
  return hit;
}

function facetsOf(
  aggregations: Record<string, unknown> | undefined,
  useRealName: boolean,
  roomName: (rid: string, roomType: string | undefined, indexed: string | undefined) => string | undefined,
): { rooms: Facet[]; authors: Facet[] } {
  const read = (name: string, label: (first: RawHit | undefined, key: string) => string | undefined): Facet[] => {
    const bucket = (aggregations?.[name] as { buckets?: unknown } | undefined)?.buckets;
    if (!Array.isArray(bucket)) return [];
    return bucket.flatMap((entry: unknown) => {
      const bucketEntry = entry as { key?: unknown; doc_count?: unknown; label?: { hits?: { hits?: unknown } } };
      if (typeof bucketEntry.key !== "string" || typeof bucketEntry.doc_count !== "number") return [];
      const labelHits = bucketEntry.label?.hits?.hits;
      const first = Array.isArray(labelHits) ? (labelHits[0] as RawHit | undefined) : undefined;
      const shown = label(first, bucketEntry.key);
      const facet: Facet = { key: bucketEntry.key, count: bucketEntry.doc_count };
      if (shown !== undefined) facet.name = shown;
      return [facet];
    });
  };
  return {
    rooms: read("rooms", (first, key) =>
      roomName(key, stringOrUndefined(first?._source?.room_type), stringOrUndefined(first?._source?.room_name)),
    ),
    // The key of the people facet is the username; the name next to it follows the
    // same rule as the hit row.
    authors: read("authors", (first, key) => personLabel(useRealName, stringOrUndefined(first?._source?.u_name), key)),
  };
}

/**
 * Room rows from the aggregation.
 *
 * Topic first, then the description; a room stands only once, and the snippet
 * comes from the field that hit. A bucket without text in the evidence document
 * drops out — otherwise a row without a snippet would arise, and a hit document
 * from a foreign response would become a room row.
 */
function roomHitsOf(
  aggregations: Record<string, unknown> | undefined,
  terms: string[],
  roomName: (rid: string, roomType: string | undefined, indexed: string | undefined) => string | undefined,
): RoomHit[] {
  const group = aggregations?.room_hits as Record<string, unknown> | undefined;
  const out: RoomHit[] = [];
  const seen = new Set<string>();
  for (const field of ["topic", "description"] as const) {
    const buckets = (group?.[field] as { rooms?: { buckets?: unknown } } | undefined)?.rooms?.buckets;
    if (!Array.isArray(buckets)) continue;
    for (const entry of buckets) {
      const bucket = entry as { key?: unknown; label?: { hits?: { hits?: unknown } } };
      if (typeof bucket.key !== "string" || seen.has(bucket.key)) continue;
      const hits = bucket.label?.hits?.hits;
      const source = (Array.isArray(hits) ? (hits[0] as RawHit | undefined)?._source : undefined) ?? {};
      const text = stringOrUndefined(source[field === "topic" ? "room_topic" : "room_description"]);
      if (text === undefined) continue;
      seen.add(bucket.key);
      const roomHit: RoomHit = { rid: bucket.key, snippet: buildSnippet(text, terms), field };
      const roomType = stringOrUndefined(source.room_type);
      if (roomType !== undefined) roomHit.roomType = roomType;
      const shownRoom = roomName(bucket.key, roomType, stringOrUndefined(source.room_name));
      if (shownRoom !== undefined) roomHit.roomName = shownRoom;
      out.push(roomHit);
    }
  }
  // Up to ROOM_HITS_SIZE buckets per branch; the whole list is capped at
  // ROOM_HITS_SIZE anyway so the room rows do not overgrow the hit list.
  return out.slice(0, ROOM_HITS_SIZE);
}

/** Search words for the highlighting: words without markers, word prefixes, the words of the phrases and of the file name. */
/**
 * Number of rooms matching the search — without the cap of the row list. The same
 * aggregation delivers it: only it turns "5 rooms" into "5 of 12 rooms". If the
 * branch is missing (older query), the number stays open instead of claiming 0.
 */
function roomHitsTotalOf(aggregations: Record<string, unknown> | undefined): number | undefined {
  const group = aggregations?.room_hits as { total?: { rooms?: { value?: unknown } } } | undefined;
  const value = group?.total?.rooms?.value;
  return typeof value === "number" ? value : undefined;
}

/** Search words for the highlighting: words without markers, word prefixes and the words of the phrases. */
export function highlightTerms(parsed: ParsedQuery): string[] {
  const groups = alternatives(parsed.text);
  const words = groups.flatMap((group) => {
    const { words: plain, prefixes } = splitPrefixes(group);
    // Word prefixes belong to it: otherwise a hit through the prefix field would
    // stay without a mark although it is the one searched for.
    return [...plain, ...prefixes];
  });
  const phraseWords = parsed.phrases.flatMap((phrase) => phrase.split(/\s+/).filter(Boolean));
  // `dateiname:` words belong to it: otherwise a hit that sits only in the file
  // name would stay without a mark.
  const fileNameWords = parsed.fileNames ?? [];
  return [...new Set([...words, ...phraseWords, ...fileNameWords])];
}

/* ------------------------------------------------------------- Execution */

/**
 * The one call to the index that search and export share.
 *
 * The driver's message names hosts, ports and index names. That is a network map
 * for the next step and belongs in the log, not in the response.
 */
/**
 * Does the index report that it does not exist (yet)? OpenSearch answers an alias
 * without an index with `index_not_found_exception` and status 404.
 */
export function isIndexMissing(error: unknown): boolean {
  if ((error as { meta?: { statusCode?: number } }).meta?.statusCode !== 404) return false;
  const type = (error as { body?: { error?: { type?: unknown } } }).body?.error?.type;
  if (typeof type === "string" && type === "index_not_found_exception") return true;
  return /index_not_found_exception|no such index/i.test(String((error as Error)?.message ?? ""));
}

export function searchRunner(deps: SearchDeps): (body: Record<string, unknown>) => Promise<RawBody> {
  return async (body) => {
    try {
      const response = await deps.client.search({ index: deps.alias, body });
      return (response.body ?? {}) as RawBody;
    } catch (error) {
      deps.report?.("search failed", error);
      // Before the first build the index is missing. That is not a failure but a
      // state — and the text says so instead of "not reachable".
      if (isIndexMissing(error)) {
        throw new HttpError(
          503,
          "The search index is not ready yet: the first index is being built. Results appear once it is complete.",
          ERROR_CODES.indexBuilding,
        );
      }
      throw new HttpError(503, "The search is not reachable right now.", ERROR_CODES.serviceUnavailable);
    }
  };
}

export interface PerformOptions {
  user: UserContext;
  request: SearchRequest;
}

function emptyResponse(warnings: QueryWarning[]): SearchResponse {
  return { total: 0, hits: [], facets: { rooms: [], authors: [] }, warnings, tookMs: 0 };
}

/**
 * Relaxes the filters when the search with filters finds nothing.
 *
 * ONE query with a filter aggregation per set filter instead of up to three
 * follow-up queries: for "no hits" the interface needs a number per filter AND
 * the number without any filter. The access control stays in every aggregation —
 * only what the person set themselves is relaxed.
 *
 * The names are those of the clauses (`rooms`, `in`, `authors`, `mentions`,
 * `after`, `before`, `has`, `link`, `pinned`, `threads`); the interface
 * translates them into chip labels.
 */
async function relaxationOf(
  body: BodyInput,
  search: (body: Record<string, unknown>) => Promise<RawBody>,
): Promise<{ options: Array<{ filter: string; total: number }>; total: number }> {
  const clauses = filterClauses(body.filters);
  const allowed = clauses.find((entry) => entry.name === "allowed");
  const droppable = clauses.filter((entry) => entry.name !== "allowed");
  if (allowed === undefined || droppable.length === 0) return { options: [], total: 0 };

  const boolFor = (kept: typeof clauses): Record<string, unknown> => {
    const bool: Record<string, unknown> = { filter: kept.map((entry) => entry.clause) };
    const text = textQuery(body.parsed, typoOf(body.config));
    if (text !== undefined) bool.must = [text];
    const mustNot = [...exclusionQuery(body.parsed.excludes), ...negatedFilterQuery(body.filters)];
    if (mustNot.length > 0) bool.must_not = mustNot;
    return { bool };
  };

  const aggs: Record<string, unknown> = { withoutAll: { filter: boolFor([allowed]) } };
  const names: string[] = [];
  for (const entry of droppable) {
    // `after` and `before` sit in ONE range clause each; it carries the name of
    // the set value. Two clauses with the same name do not exist.
    const kept = [allowed, ...droppable.filter((other) => other !== entry)];
    aggs[`without_${entry.name}`] = { filter: boolFor(kept) };
    names.push(entry.name);
  }

  const response = await search({ size: 0, track_total_hits: false, query: { match_all: {} }, aggs });
  const aggregations = (response.aggregations ?? {}) as Record<string, { doc_count?: unknown }>;
  const countOf = (key: string): number => {
    const value = aggregations[key]?.doc_count;
    return typeof value === "number" ? value : 0;
  };
  return {
    options: names.map((name) => ({ filter: name, total: countOf(`without_${name}`) })),
    total: countOf("withoutAll"),
  };
}

/**
 * The direct rooms a typed room name denotes, as room ids.
 *
 * A direct room carries no name in the index, so `in:<name>` cannot reach it by
 * name. The translation happens here, from the person's own labels: an exact,
 * case-insensitive match on the counterpart's username or display name. A name
 * with a space is not reachable through `in:` at all — the parser takes no
 * quoted filter values (documented scope; the picker and the facet chip reach
 * such a room by its id).
 */
export function directRoomIdsOf(
  names: readonly string[],
  labels: ReadonlyMap<string, DirectRoomLabel> | undefined,
): string[] {
  if (labels === undefined || labels.size === 0) return [];
  const wanted = new Set(names.map((name) => name.trim().toLowerCase()).filter((name) => name.length > 0));
  if (wanted.size === 0) return [];
  const ids: string[] = [];
  for (const [rid, label] of labels) {
    if ([label.name, label.fname].some((value) => typeof value === "string" && wanted.has(value.toLowerCase()))) {
      ids.push(rid);
    }
  }
  return ids.sort();
}

/**
 * Everything search and export do together from one request: interpret the search
 * line, build the filters, determine the sort.
 *
 * The export must not have a second reading of the same parameters; otherwise the
 * file would show something other than the list above it. That is why the way from
 * request to filter stands here in one place and is read by both.
 */
export interface PreparedSearch {
  parsed: ParsedQuery;
  /** Collected warnings from the search line (unknown operators and the like). */
  warnings: QueryWarning[];
  filters: FilterSpec;
  sort: SortMode;
  /**
   * Allowed rooms, intersected with the request. Empty means: this request can
   * find nothing allowed and does not go to the index.
   */
  allowedRoomIds: string[];
}

export async function prepareSearch(deps: SearchDeps, options: PerformOptions): Promise<PreparedSearch> {
  const request = options.request;
  // The person's time zone also applies to `heute`/`gestern`/`vorgestern` in the
  // search line.
  const parsed = parseQuery(request.q ?? "", { timeZone: request.timeZone });
  const warnings = [...parsed.warnings];
  const configuredSort = deps.config.defaultSort;
  const defaultSort: SortMode = configuredSort !== undefined && SORT_MODES.includes(configuredSort) ? configuredSort : "newest";
  // An open page continues with the sort it began with. Without this step the
  // fingerprint after a change of the default sort would contain a different value
  // than the pointer, and the first "more hits" would answer 400. An explicitly
  // named sort stays authoritative, and a contradiction remains an error.
  const sort: SortMode =
    request.sort ??
    (request.cursor !== undefined ? cursorSort(request.cursor) : parsed.sort) ??
    defaultSort;

  const threads: ThreadMode = request.threads ?? (parsed.isThread === true ? "only" : "include");
  const hasFile = (request.has ?? []).some((value) => value === "file" || (GERMAN_VALUES.file as readonly string[]).includes(value)) ||
    parsed.has.includes("file");
  // Link in the text. Both sources (link and search line) apply; the filter falls
  // when relaxing like the attachment filter.
  const hasLink = (request.has ?? []).some((value) => value === "link") || parsed.has.includes("link");
  // Images and videos from the same list, plus the extensions from `filetype:`.
  // Both sources apply; when relaxing they fall individually.
  const hasImage = (request.has ?? []).some((value) => value === "image" || value === "bild") || parsed.has.includes("image");
  const hasVideo = (request.has ?? []).some((value) => value === "video") || parsed.has.includes("video");
  const requestedRooms = request.rooms !== undefined && request.rooms.length > 0 ? request.rooms : undefined;
  const allowedRoomIds = allowedRoomIntersection(options.user.allowedRoomIds, requestedRooms);
  const allowedAll = [...options.user.allowedRoomIds].sort();

  // Empty intersection: nothing allowed can be found. This request does not go to
  // OpenSearch — it cannot find anything there, and a call would only be load
  // without an answer. That is why the preparation step ends here, before person
  // names are resolved (that would be a call itself).
  if (allowedRoomIds.length === 0) {
    return {
      parsed,
      warnings,
      filters: { allowedRoomIds: allowedAll, threads },
      sort,
      allowedRoomIds: [],
    };
  }

  // Filters from the interface and operators from the search line both apply. For
  // people that is a union ("one of the named"), for periods the stricter bound —
  // otherwise one of two contradicting values would silently win.
  const authors = authorValues(parsed, request.authors, options.user);
  // Only NAMES are resolved, not the own person: `from:me` delivers a username,
  // and the resolution via `u_name` would pull in a person with the same name.
  const declared = [...new Set([...(request.authors ?? []), ...parsed.authors])];
  const resolvedAuthors = declared.length > 0 ? await resolveAuthorNames(deps, options.user, allowedRoomIds, declared) : [];
  const authorFilterValues = [...new Set([...authors, ...resolvedAuthors])];
  // Mentioned people. No name resolution — the index carries only usernames, a
  // display name would match nothing there and would pull in a person with the
  // same name (the same limit as with `from:me`).
  const mentioned = mentionValues(parsed, options.user);
  const after = stricterAfter(request.after, parsed.after);
  const before = stricterBefore(request.before, parsed.before);

  // Negated filters. The own person and display names are resolved as with the
  // positive filter, so `-autor:Mira` hits the same messages as `autor:Mira` —
  // only it excludes instead of restricting.
  const declaredNegated = [...new Set(parsed.negatedAuthors ?? [])];
  const resolvedNegated =
    declaredNegated.length > 0 ? await resolveAuthorNames(deps, options.user, allowedRoomIds, declaredNegated) : [];
  const excludeAuthors = [
    ...new Set([
      ...(parsed.negatedAuthors ?? []),
      ...(parsed.negatedAuthorSelf === true ? [options.user.username] : []),
      ...resolvedNegated,
    ]),
  ];
  const excludeMentions = [
    ...new Set([
      ...(parsed.negatedMentions ?? []).map((value) => value.trim().toLowerCase()),
      ...(parsed.negatedMentionSelf === true ? [options.user.username.toLowerCase()] : []),
    ]),
  ];
  const negatedHas = parsed.negatedHas ?? [];
  // A direct room has no name in the index: the typed name is translated into
  // the ids the person's own subscriptions carry. Only rooms inside the current
  // permission set count — a label must not widen anything.
  const permitted = new Set(allowedRoomIds);
  const directRoomIds = directRoomIdsOf(parsed.rooms, options.user.directRoomLabels).filter((id) => permitted.has(id));
  const excludedDirectRoomIds = directRoomIdsOf(parsed.negatedRooms ?? [], options.user.directRoomLabels).filter(
    (id) => options.user.allowedRoomIds.has(id),
  );

  const filters: FilterSpec = {
    // The access control always stands: all allowed rooms.
    allowedRoomIds: allowedAll,
    threads,
    // The block list belongs to the access control, not to the filters.
    ...(options.user.blockedUserIds !== undefined && options.user.blockedUserIds.size > 0
      ? { blockedUserIds: [...options.user.blockedUserIds] }
      : {}),
    // The person's selection stands next to it; only it may fall when relaxing. If
    // it is no restriction, the clause is dropped — otherwise every empty hit set
    // would cost an extra call without effect.
    ...(requestedRooms !== undefined && allowedRoomIds.length < allowedAll.length
      ? { requestedRoomIds: allowedRoomIds }
      : {}),
    ...(parsed.rooms.length > 0 ? { roomNames: parsed.rooms.map((name) => name.toLowerCase()) } : {}),
    ...(directRoomIds.length > 0 ? { roomIds: directRoomIds } : {}),
    ...(authorFilterValues.length > 0 ? { authors: authorFilterValues } : {}),
    ...(mentioned.length > 0 ? { mentions: mentioned } : {}),
    ...(after !== undefined ? { after } : {}),
    ...(before !== undefined ? { before } : {}),
    ...(request.timeZone !== undefined ? { timeZone: request.timeZone } : {}),
    ...(hasFile ? { hasFile: true } : {}),
    ...(hasLink ? { hasLink: true } : {}),
    ...(hasImage ? { hasImage: true } : {}),
    ...(hasVideo ? { hasVideo: true } : {}),
    ...(parsed.fileTypes.length > 0 ? { fileTypes: parsed.fileTypes } : {}),
    ...(parsed.pinned === true ? { pinned: true } : {}),
    ...(parsed.edited === true ? { edited: true } : {}),
    ...(parsed.negatedRooms !== undefined && parsed.negatedRooms.length > 0
      ? { excludeRoomNames: parsed.negatedRooms.map((name) => name.toLowerCase()) }
      : {}),
    ...(excludedDirectRoomIds.length > 0 ? { excludeRoomIds: excludedDirectRoomIds } : {}),
    ...(excludeAuthors.length > 0 ? { excludeAuthors } : {}),
    ...(excludeMentions.length > 0 ? { excludeMentions } : {}),
    ...(negatedHas.includes("file") ? { excludeFile: true } : {}),
    ...(negatedHas.includes("link") ? { excludeLink: true } : {}),
    ...(parsed.negatedPinned === true ? { excludePinned: true } : {}),
    ...(parsed.negatedThread === true ? { excludeThreads: true } : {}),
    ...(parsed.negatedEdited === true ? { excludeEdited: true } : {}),
  };

  return { parsed, warnings, filters, sort, allowedRoomIds };
}

export async function performSearch(deps: SearchDeps, options: PerformOptions): Promise<SearchResponse> {
  const started = performance.now();
  const { parsed, warnings, filters, sort, allowedRoomIds } = await prepareSearch(deps, options);
  const request = options.request;

  if (allowedRoomIds.length === 0) {
    const response = emptyResponse(warnings);
    response.tookMs = Math.round((performance.now() - started) * 10) / 10;
    return response;
  }

  const size = Math.min(MAX_PAGE_SIZE, Math.max(1, request.size ?? deps.config.pageSize));
  const typo = typoOf(deps.config);
  // The nearness hangs on the person, not on the text; it is determined once per
  // request (with its own cache) and only with the relevance sort.
  const nearness = await nearnessOf(deps, options.user, sort);

  const fingerprint = queryFingerprint({ parsed, filters, sort, size, typo });
  // Read once: the call checks the cursor and returns the sort values.
  const searchAfter = request.cursor !== undefined ? decodeCursor(request.cursor, fingerprint) : undefined;

  const bodyInput: BodyInput = {
    parsed,
    filters,
    sort,
    size,
    config: deps.config,
    ...(searchAfter !== undefined ? { searchAfter } : {}),
    ...(nearness !== undefined ? { nearness } : {}),
  };

  const search = searchRunner(deps);

  const result = await search(buildSearchBody(bodyInput));
  const rawHits = Array.isArray(result.hits?.hits) ? (result.hits?.hits as RawHit[]) : [];
  const total = totalOf(result.hits?.total);
  const terms = highlightTerms(parsed);
  // Once per request, cached in the reader: the setting decides how people are
  // named.
  const useRealName = await (deps.names ?? USERNAMES_ONLY).useRealName();
  const roomName = roomNameOf(options.user, useRealName);
  const facets = facetsOf(result.aggregations, useRealName, roomName);

  const exactTotal = (() => {
    const bucket = result.aggregations?.exact as { doc_count?: unknown } | undefined;
    return typeof bucket?.doc_count === "number" ? bucket.doc_count : undefined;
  })();

  // Room rows stand next to the hit list; they change neither its number nor the
  // facets.
  const roomHits = roomHitsOf(result.aggregations, terms, roomName);
  const roomsTotal = roomHitsTotalOf(result.aggregations);

  const response: SearchResponse = {
    total,
    hits: rawHits.map((hit) => mapHit(hit, terms, useRealName, roomName)),
    facets,
    warnings,
    tookMs: Math.round((performance.now() - started) * 10) / 10,
  };
  if (exactTotal !== undefined) response.exactTotal = exactTotal;
  if (roomHits.length > 0) {
    response.roomHits = roomHits;
    // `cardinality` is an estimate and can lie too low; the shown rows are proven,
    // so the number is at least as large as them.
    if (roomsTotal !== undefined) response.roomHitsTotal = Math.max(roomsTotal, roomHits.length);
  }

  // Zero message hits with a room row is a hit: the hint "without filters there
  // would be hits" would then be wrong.
  if (total === 0 && roomHits.length === 0) {
    const relaxation = await relaxationOf({ ...bodyInput, size: 0 }, search);
    if (relaxation.options.length > 0) {
      response.relaxedOptions = relaxation.options;
      response.relaxedTotal = relaxation.total;
      // Fallback for callers that know only the one hint: the first filter in the
      // order whose removal really brings hits.
      const first = relaxation.options.find((option) => option.total > 0);
      if (first !== undefined) response.relaxed = { filter: first.filter, total: first.total };
    }
  } else if (total > 0 && rawHits.length > 0) {
    const lastSort = rawHits[rawHits.length - 1]?.sort;
    if (Array.isArray(lastSort) && rawHits.length === size) {
      response.nextCursor = encodeCursor({ v: 1, f: fingerprint, s: lastSort, r: sort });
    }
  }

  response.tookMs = Math.round((performance.now() - started) * 10) / 10;
  return response;
}

/** Checks a date from a query parameter; throws 400 on a nonsensical value. */
export function requireDate(value: string, name: string): string {
  const normalised = normaliseDateValue(value);
  if (normalised === undefined) throw new HttpError(400, `${name} is not a valid date (expected YYYY-MM-DD).`, ERROR_CODES.invalidField);
  return normalised;
}
