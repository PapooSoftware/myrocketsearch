// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Suggestions for the typed word beginning (K-007).
 *
 * Two queries, no new index field: the candidates come from `msg.prefix` (edge
 * n-grams, built exactly for typing), the hit count per candidate from a second
 * query with a filter aggregation per word.
 *
 * Counting uses the same query part as the search, and indeed for the WHOLE
 * input: with "invoice octo" the suggestion is "october", the click is
 * "invoice october" — so the number belongs to this search, not to "october"
 * alone. Operators of the search line (`in:`, `from:`, `after:`, `before:`,
 * `has:`, `is:thread`, each with its German alias from `germanAliases.ts`) and
 * exclusions (`-wort`) apply as well; otherwise the
 * suggestion would show a number that the click does not deliver.
 *
 * A separate field with whole words would be the cleaner basis, but demands a
 * new index and a reindexing of the entire collection. With 512 MB heap and two
 * full indices on the test system that is a risk without need; the limit of this
 * choice (candidates from a sample) stands in the report.
 *
 * The rooms are always the intersection of permitted and requested rooms. What
 * the browser sends can only shrink the set.
 */

import type { UserContext } from "../auth/user.ts";
import { GERMAN_VALUES } from "./germanAliases.ts";
import { ERROR_CODES, HttpError } from "../http/errors.ts";
import { parseQuery } from "./parse.ts";
import {
  allowedRoomIntersection,
  authorValues,
  directRoomIdsOf,
  exclusionQuery,
  filterClauses,
  mentionValues,
  negatedFilterQuery,
  resolveTypoTolerance,
  stricterAfter,
  stricterBefore,
  textQuery,
  type FilterSpec,
  type SearchClient,
  type SearchConfig,
  type ThreadMode,
} from "./query.ts";

/** Shorter than that nobody types sensibly; and `msg.prefix` begins at three characters. */
export const MIN_SUGGEST_LENGTH = 3;
export const MAX_SUGGESTIONS = 5;
/** How many messages the candidate query evaluates. */
export const SUGGEST_SAMPLE = 40;
/** Counting more candidates only costs time; five suffice for the list. */
const MAX_CANDIDATES = 10;
/** Anything longer is no word any more; a beginning beyond this could never find a candidate. */
const MAX_WORD_LENGTH = 40;
/** Upper limit even without a route check: a caller must not send anything huge here. */
export const MAX_PREFIX_LENGTH = MAX_WORD_LENGTH;
const WORD_SPLIT = /[^\p{L}\p{N}]+/u;

export interface SuggestTerm {
  word: string;
  total: number;
}

export interface SuggestResponse {
  terms: SuggestTerm[];
  /**
   * Hit count of the typed input itself (search semantics incl. word parts) for
   * the first line of the menu. `undefined` when the input is shorter than the
   * minimum length and was not asked for at all.
   */
  typed?: number;
  tookMs: number;
}

export interface SuggestRequest {
  q?: string;
  rooms?: string[];
  authors?: string[];
  after?: string;
  before?: string;
  /** Time zone of the day boundaries (K-042); without it UTC applies. */
  timeZone?: string;
  has?: string[];
  threads?: ThreadMode;
  /** Number of suggestions; its own field, not the search's page size. */
  limit?: number;
}

export interface SuggestDeps {
  client: SearchClient;
  alias: string;
  /**
   * Search configuration: the hit count on the typed word must count with the
   * same typo tolerance as the search (K-046) — otherwise a 0 would stand next
   * to "Rechung" while the click hits.
   */
  config?: SearchConfig;
  report?: (message: string, error: unknown) => void;
}

export interface SuggestOptions {
  user: UserContext;
  request: SuggestRequest;
}

/**
 * The beginning to complete: the last word. Leading marks of the syntax
 * (quotation marks, minus, parenthesis) and the star of the word beginning do
 * not belong to the word; otherwise the word search would find nothing and the
 * list would stay silent.
 */
export function prefixOf(input: string | undefined): string {
  const trimmed = (input ?? "").trim();
  if (trimmed === "") return "";
  const tokens = trimmed.split(/\s+/);
  const last = tokens[tokens.length - 1] ?? "";
  return last
    .replace(/^["'(\-+]+/, "")
    .replace(/[*"']+$/, "")
    .slice(0, MAX_PREFIX_LENGTH)
    .toLowerCase();
}

/** Words of the message texts that begin with `prefix` — lowercase, deduplicated, in order. */
export function extractWords(texts: readonly string[], prefix: string): string[] {
  const needle = prefix.toLowerCase();
  const seen = new Set<string>();
  const words: string[] = [];
  for (const text of texts) {
    for (const raw of text.split(WORD_SPLIT)) {
      const word = raw.toLowerCase();
      if (word.length < needle.length || word.length > MAX_WORD_LENGTH) continue;
      if (!word.startsWith(needle) || seen.has(word)) continue;
      seen.add(word);
      words.push(word);
    }
  }
  return words;
}

/** Candidates by frequency in the sample: frequent words first, ties stay stable. */
function rankCandidates(texts: readonly string[], prefix: string): string[] {
  const found = extractWords(texts, prefix);
  if (found.length === 0) return [];
  const counts = new Map<string, number>(found.map((word) => [word, 0]));
  for (const text of texts) {
    for (const raw of text.split(WORD_SPLIT)) {
      const word = raw.toLowerCase();
      const current = counts.get(word);
      if (current !== undefined) counts.set(word, current + 1);
    }
  }
  return found.sort((left, right) => (counts.get(right) ?? 0) - (counts.get(left) ?? 0));
}

interface RawBody {
  hits?: { hits?: unknown };
  aggregations?: Record<string, unknown>;
}

function docCount(body: RawBody | undefined, name: string): number {
  const bucket = (body?.aggregations?.[name] as { doc_count?: unknown } | undefined)?.doc_count;
  return typeof bucket === "number" ? bucket : 0;
}

export async function suggestTerms(deps: SuggestDeps, options: SuggestOptions): Promise<SuggestResponse> {
  const started = performance.now();
  const done = (terms: SuggestTerm[], typed?: number): SuggestResponse => ({
    terms,
    ...(typed !== undefined ? { typed } : {}),
    tookMs: Math.round((performance.now() - started) * 10) / 10,
  });
  const request = options.request;
  // The person's time zone also for `heute`/`gestern`/`vorgestern` (K-072):
  // otherwise the suggestion would count a different window than the hit list.
  const parsed = parseQuery(request.q ?? "", { timeZone: request.timeZone });
  const words = parsed.text.trim().split(/\s+/).filter((word) => word.length > 0);
  const prefix = words.length > 0 ? prefixOf(words[words.length - 1]) : "";
  if (prefix.length < MIN_SUGGEST_LENGTH) return done([]);
  const head = words.slice(0, -1).join(" ");

  const requestedRooms = request.rooms !== undefined && request.rooms.length > 0 ? request.rooms : undefined;
  const allowedRoomIds = allowedRoomIntersection(options.user.allowedRoomIds, requestedRooms);
  if (allowedRoomIds.length === 0) return done([]);
  const allowedAll = [...options.user.allowedRoomIds].sort();

  const authors = authorValues(parsed, request.authors, options.user);
  // K-059: mentioned persons, resolved as in the search.
  const mentions = mentionValues(parsed, options.user);
  const after = stricterAfter(request.after, parsed.after);
  const before = stricterBefore(request.before, parsed.before);
  const hasFile =
    (request.has ?? []).some((value) => value === "file" || (GERMAN_VALUES.file as readonly string[]).includes(value)) ||
    parsed.has.includes("file");
  // K-059: address in the text. Without this filter a suggestion would count
  // messages that the click on the suggestion excludes.
  const hasLink = (request.has ?? []).some((value) => value === "link") || parsed.has.includes("link");
  // K-071: images, videos and extensions. The same derivation as in the search,
  // otherwise the suggestion would count messages that the click excludes.
  const hasImage = (request.has ?? []).some((value) => value === "image" || value === "bild") || parsed.has.includes("image");
  const hasVideo = (request.has ?? []).some((value) => value === "video") || parsed.has.includes("video");
  // Like the search: an `is:thread` in the line means "only threads" when the
  // address prescribes nothing else.
  const threads: ThreadMode = request.threads ?? (parsed.isThread === true ? "only" : "include");

  // Negated filters (K-072) as in the search: otherwise a suggestion would count
  // documents that the click excludes, and the counter would stand higher than
  // the hit list.
  const negatedHas = parsed.negatedHas ?? [];
  // A direct room has no name in the index: the same translation as in the
  // search, otherwise a suggestion would count messages the click does not show.
  const permitted = new Set(allowedRoomIds);
  const roomIds = directRoomIdsOf(parsed.rooms, options.user.directRoomLabels).filter((id) => permitted.has(id));
  const excludeRoomIds = directRoomIdsOf(parsed.negatedRooms ?? [], options.user.directRoomLabels).filter((id) =>
    options.user.allowedRoomIds.has(id),
  );
  const excludeAuthors = [
    ...new Set([
      ...(parsed.negatedAuthors ?? []),
      ...(parsed.negatedAuthorSelf === true ? [options.user.username] : []),
    ]),
  ];
  const excludeMentions = [
    ...new Set([
      ...(parsed.negatedMentions ?? []).map((value) => value.trim().toLowerCase()),
      ...(parsed.negatedMentionSelf === true ? [options.user.username.toLowerCase()] : []),
    ]),
  ];

  const filters: FilterSpec = {
    // The access protection always stands: all permitted rooms.
    allowedRoomIds: allowedAll,
    threads,
    // Blocked persons also drop out of the suggestions and their numbers
    // (K-016 L7): otherwise a suggestion would betray their messages.
    ...(options.user.blockedUserIds !== undefined && options.user.blockedUserIds.size > 0
      ? { blockedUserIds: [...options.user.blockedUserIds] }
      : {}),
    // The chosen rooms beside it; they may only shrink the set.
    ...(requestedRooms !== undefined && allowedRoomIds.length < allowedAll.length
      ? { requestedRoomIds: allowedRoomIds }
      : {}),
    ...(parsed.rooms.length > 0 ? { roomNames: parsed.rooms.map((name) => name.toLowerCase()) } : {}),
    ...(roomIds.length > 0 ? { roomIds } : {}),
    ...(authors.length > 0 ? { authors } : {}),
    ...(mentions.length > 0 ? { mentions } : {}),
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
    ...(excludeRoomIds.length > 0 ? { excludeRoomIds } : {}),
    ...(excludeAuthors.length > 0 ? { excludeAuthors } : {}),
    ...(excludeMentions.length > 0 ? { excludeMentions } : {}),
    ...(negatedHas.includes("file") ? { excludeFile: true } : {}),
    ...(negatedHas.includes("link") ? { excludeLink: true } : {}),
    ...(parsed.negatedPinned === true ? { excludePinned: true } : {}),
    ...(parsed.negatedThread === true ? { excludeThreads: true } : {}),
    ...(parsed.negatedEdited === true ? { excludeEdited: true } : {}),
  };
  const clauses = filterClauses(filters).map((entry) => entry.clause);
  // Exclusions apply as in the search; without them the suggestion would count
  // documents that the click excludes.
  const excludes = [...exclusionQuery(parsed.excludes), ...negatedFilterQuery(filters)];
  // The same tolerance as the search (K-046); without configuration it stays off
  // (resolveTypoTolerance(undefined) is 0).
  const typo = resolveTypoTolerance(deps.config?.typoTolerance).fuzziness;

  const search = async (body: Record<string, unknown>): Promise<RawBody> => {
    try {
      const response = await deps.client.search({ index: deps.alias, body });
      return (response.body ?? {}) as RawBody;
    } catch (error) {
      deps.report?.("suggestions failed", error);
      throw new HttpError(503, "The suggestions are not reachable right now.", ERROR_CODES.serviceUnavailable);
    }
  };

  const headQuery = textQuery({ ...parseQuery(head.replace(/\s+OR$/i, "")), phrases: parsed.phrases }, typo);
  const must: Record<string, unknown>[] = [{ match: { "msg.prefix": prefix } }];
  if (headQuery !== undefined) must.push(headQuery);
  const sample = await search({
    size: SUGGEST_SAMPLE,
    track_total_hits: false,
    _source: ["msg"],
    query: { bool: { must, filter: clauses, ...(excludes.length > 0 ? { must_not: excludes } : {}) } },
  });
  const rawHits = Array.isArray(sample.hits?.hits) ? (sample.hits?.hits as Array<{ _source?: { msg?: unknown } }>) : [];
  const texts = rawHits.flatMap((hit) => (typeof hit._source?.msg === "string" ? [hit._source.msg] : []));
  const candidates = rankCandidates(texts, prefix).slice(0, MAX_CANDIDATES);

  const aggs: Record<string, unknown> = {};
  // The typed input keeps its hit count as the first line: it is counted like a
  // click on "Search" (search semantics with word parts).
  const typedQuery = textQuery(parsed, typo);
  const typedBool: Record<string, unknown> = { filter: clauses };
  if (typedQuery !== undefined) typedBool.must = [typedQuery];
  if (excludes.length > 0) typedBool.must_not = excludes;
  aggs.typed = { filter: { bool: typedBool } };

  // The head (everything before the typed word) applies with its search
  // semantics; closed phrases of the input apply as well, otherwise the
  // suggestion would count documents that the click does not find because of the
  // phrase. Built once, not per candidate: with fuzziness every copy costs three
  // clauses per word (K-046, security review).
  const headContext =
    head !== "" ? textQuery({ ...parseQuery(head), phrases: parsed.phrases }, typo) : undefined;

  candidates.forEach((word, index) => {
    // The term itself counts as a WHOLE word (requirement): a term on the
    // untokenized field hits only documents with exactly this token. Before, the
    // search semantics counted along and gave the same number for invoice,
    // invoicing and invoiced.
    const must: Record<string, unknown>[] = [{ term: { "msg.exact": word } }];
    if (headContext !== undefined) must.push(headContext);
    const bool: Record<string, unknown> = { filter: clauses, must };
    if (excludes.length > 0) bool.must_not = excludes;
    aggs[`w${index}`] = { filter: { bool } };
  });
  const counted = await search({
    size: 0,
    track_total_hits: false,
    query: { bool: { filter: clauses } },
    aggs,
  });
  const typed = docCount(counted, "typed");
  if (candidates.length === 0) return done([], typed);
  const sorted = candidates
    .map((word, index) => ({ word, index, total: docCount(counted, `w${index}`) }))
    // A word that the click would exclude is no helpful suggestion.
    .filter((entry) => entry.total > 0)
    // Ties are decided by the frequency in the sample (order of rankCandidates),
    // not the alphabet: otherwise, with an equal hit count, the rarer word would
    // stand in front.
    .sort((left, right) => right.total - left.total || left.index - right.index)
    .map(({ word, total }) => ({ word, total }));
  const limit = Math.min(MAX_SUGGESTIONS, Math.max(1, request.limit ?? MAX_SUGGESTIONS));
  return done(sorted.slice(0, limit), typed);
}
