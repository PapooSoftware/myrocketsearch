// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Counter "what is new" per saved search.
 *
 * The question is: how many messages match the saved filter and are younger
 * than the moment the person last looked at the search? The service compares,
 * it does not store hits — which is why the counter is read-only, and a
 * permission withdrawal lowers it by itself.
 *
 * One bundled request (`_msearch`) carries all entries of one call: the search
 * page assembles its list once, five individual requests would be five round
 * trips for a marginal note. At most `MAX_COUNT_ENTRIES` entries per call; the
 * limit stands here and not at the caller.
 *
 * The filter is built from the same building blocks as the search
 * (`filterClauses`, `textQuery`, `negatedFilterQuery`), so that the number
 * matches the hit list: allowed rooms, block list, rooms and people from the
 * search line, period, attachments, threads, negated filters.
 *
 * Two deliberate deviations: display names of people are NOT resolved to
 * usernames (that would cost one request per name). That also holds for
 * `-author:<display name>`, which is why the counter can stand higher there than
 * the list. And a relative day (`after:yesterday`, `today`, or the day before
 * yesterday) is resolved in UTC, because the saved search (`SavedScope`)
 * carries no time zone; the list of the same click computes in the person's
 * zone. Absolute dates and month/year boundaries are not affected by this.
 */

import type { UserContext } from "../auth/user.ts";
import { parseQuery, type ParsedQuery } from "../search/parse.ts";
import {
  allowedRoomIntersection,
  authorValues,
  directRoomIdsOf,
  exclusionQuery,
  filterClauses,
  mentionValues,
  negatedFilterQuery,
  stricterAfter,
  stricterBefore,
  textQuery,
  type FilterSpec,
} from "../search/query.ts";
import type { SavedScope } from "./store.ts";

/** At most this many entries per call. */
export const MAX_COUNT_ENTRIES = 5;

/** Only the one method the counter needs — tests can emulate it. */
export interface CountClient {
  msearch(params: { body: Record<string, unknown>[] }): Promise<{ body: unknown }>;
}

export interface SavedCountQuery {
  id: string;
  scope: SavedScope;
  /** Time of the last look; everything after it is "new". */
  lastSeen: string;
}

export interface SavedCount {
  count: number;
  /**
   * The window of the search ends before today (`before:2026-11-01` or the
   * period filter). Nothing can be added there — the interface then shows a
   * note instead of a permanent zero. An end in the future is open and is
   * counted.
   */
  fixedPeriod: boolean;
}

/** The rights of the requesting person; only they decide what is counted. */
type CountingUser = Pick<UserContext, "allowedRoomIds" | "username"> &
  Partial<Pick<UserContext, "blockedUserIds" | "directRoomLabels">>;

function totalOf(total: unknown): number {
  if (typeof total === "number") return total;
  const value = (total as { value?: unknown } | undefined)?.value;
  return typeof value === "number" ? value : 0;
}

/**
 * The filter of one entry, intersected with the person's rights. `undefined` if
 * no room remains after the intersection: then nothing can be counted, and the
 * request would only be load.
 */
function filtersFor(scope: SavedScope, parsed: ParsedQuery, user: CountingUser): FilterSpec | undefined {
  const requested = scope.rooms.length > 0 ? scope.rooms : undefined;
  const allowedRoomIds = allowedRoomIntersection(user.allowedRoomIds, requested);
  if (allowedRoomIds.length === 0) return undefined;

  // As in performSearch: people are a union, periods take the stricter bound.
  // The people part stays unresolved (see the header); `from:me`, however, is
  // the own person and is resolved as in the search (K-058).
  const authors = authorValues(parsed, scope.authors, user);
  // K-059: mentioned people as in the search; without them the counter would
  // include messages the hit list does not show.
  const mentions = mentionValues(parsed, user);
  const after = stricterAfter(scope.after.length > 0 ? scope.after : undefined, parsed.after);
  const before = stricterBefore(scope.before.length > 0 ? scope.before : undefined, parsed.before);
  const hasFile = scope.hasFile || parsed.has.includes("file");
  const hasLink = parsed.has.includes("link");
  // Negated filters and `is:edited` as in the search (K-072): otherwise the
  // counter would include replies and stand higher than the hit list.
  const negatedHas = parsed.negatedHas ?? [];
  // A direct room has no name in the index: the same translation as in the
  // search, otherwise the counter would stand lower than the list it belongs to.
  const permitted = new Set(allowedRoomIds);
  const roomIds = directRoomIdsOf(parsed.rooms, user.directRoomLabels).filter((id) => permitted.has(id));
  const excludeRoomIds = directRoomIdsOf(parsed.negatedRooms ?? [], user.directRoomLabels).filter((id) =>
    user.allowedRoomIds.has(id),
  );
  const excludeAuthors = [
    ...new Set([
      ...(parsed.negatedAuthors ?? []),
      ...(parsed.negatedAuthorSelf === true ? [user.username] : []),
    ]),
  ];
  const excludeMentions = [
    ...new Set([
      ...(parsed.negatedMentions ?? []).map((value) => value.trim().toLowerCase()),
      ...(parsed.negatedMentionSelf === true ? [user.username.toLowerCase()] : []),
    ]),
  ];
  // K-071: as in the search, otherwise the counter would include messages the
  // hit list does not show.
  const hasImage = parsed.has.includes("image");
  const hasVideo = parsed.has.includes("video");

  return {
    allowedRoomIds,
    // `is:thread` stands in the search line, not in the saved filter; the search
    // reads it (performSearch) and the counter must read it the same way,
    // otherwise it counts replies and stands higher than the hit list.
    threads: scope.threads === "include" && parsed.isThread === true ? "only" : scope.threads,
    ...(user.blockedUserIds !== undefined && user.blockedUserIds.size > 0
      ? { blockedUserIds: [...user.blockedUserIds] }
      : {}),
    ...(parsed.rooms.length > 0 ? { roomNames: parsed.rooms.map((name) => name.toLowerCase()) } : {}),
    ...(roomIds.length > 0 ? { roomIds } : {}),
    ...(authors.length > 0 ? { authors } : {}),
    ...(mentions.length > 0 ? { mentions } : {}),
    ...(after !== undefined ? { after } : {}),
    ...(before !== undefined ? { before } : {}),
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
}

/** The body of a count request: the same filter as the search plus the time bound. */
function countBody(parsed: ParsedQuery, filters: FilterSpec, since: string): Record<string, unknown> {
  const filter: Record<string, unknown>[] = filterClauses(filters).map((entry) => entry.clause);
  filter.push({ range: { ts: { gt: since } } });
  const bool: Record<string, unknown> = { filter };
  const text = textQuery(parsed);
  if (text !== undefined) bool.must = [text];
  const mustNot = [...exclusionQuery(parsed.excludes), ...negatedFilterQuery(filters)];
  if (mustNot.length > 0) bool.must_not = mustNot;
  // `track_total_hits` must be set explicitly: without it OpenSearch caps the
  // total at 10,000, and the counter would stand still.
  return { size: 0, track_total_hits: true, query: { bool } };
}

/**
 * The day "today" falls on. `before:`/`until:` carry a date without a time of
 * day; a window is only fixed once its end lies before this day.
 */
function todayKey(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/**
 * Counts the hits after `lastSeen` per entry.
 *
 * An entry with a fixed time window is not asked: the window is fixed, nothing
 * can be added. An end in the future, by contrast, is open — hits are added
 * until then, and they are counted. The same applies if no room remains after
 * the rights intersection.
 *
 * Throws if the multi search fails or NO partial answer is usable; a single
 * broken sub-request leaves the other numbers standing, and the caller decides
 * whether the list gets by without numbers.
 */
export async function countNewForSaved(
  deps: { client: CountClient; alias: string; now?: () => Date },
  user: CountingUser,
  items: SavedCountQuery[],
): Promise<Map<string, SavedCount>> {
  const counts = new Map<string, SavedCount>();
  const body: Record<string, unknown>[] = [];
  const queried: string[] = [];
  const today = todayKey(deps.now?.() ?? new Date());
  let failed = 0;

  for (const item of items.slice(0, MAX_COUNT_ENTRIES)) {
    const parsed = parseQuery(item.scope.q);
    const before = stricterBefore(item.scope.before.length > 0 ? item.scope.before : undefined, parsed.before);
    if (before !== undefined && before < today) {
      counts.set(item.id, { count: 0, fixedPeriod: true });
      continue;
    }
    const filters = filtersFor(item.scope, parsed, user);
    counts.set(item.id, { count: 0, fixedPeriod: false });
    if (filters === undefined) continue;
    body.push({ index: deps.alias }, countBody(parsed, filters, item.lastSeen));
    queried.push(item.id);
  }

  if (queried.length === 0) return counts;

  const answer = await deps.client.msearch({ body });
  const responses = (answer.body as { responses?: unknown } | undefined)?.responses;
  if (!Array.isArray(responses) || responses.length < queried.length) {
    throw new Error("The multi search returned an incomplete answer.");
  }

  queried.forEach((id, index) => {
    const entry = responses[index] as { error?: unknown; hits?: { total?: unknown } } | undefined;
    if (entry === undefined || entry.error !== undefined) {
      // A single broken sub-request must not take the other four numbers with
      // it; the entry then stays without a dot.
      failed += 1;
      return;
    }
    counts.set(id, { count: totalOf(entry.hits?.total), fixedPeriod: false });
  });
  if (failed === queried.length) throw new Error("The multi search failed completely.");
  return counts;
}
