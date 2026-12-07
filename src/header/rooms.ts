// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Hit count per room for the header field menu.
 *
 * One query, no hits: the search delivers only the groups (`rid`) with their
 * count; the names come from the room source, which sets the same permission
 * boundary as every other room list. Limited to the first eight rooms — the
 * menu shows a short list, not an evaluation.
 *
 * What is counted is the **term** (`textQuery`), not the whole search line:
 * `in:`, `from:`, `to:` and `-exclusion` (evaluation 02.12.2026) stay out.
 * Whoever narrows their search thus sees next to it the count for the broader
 * term; it can be larger than the narrowed hit list. That is the promise of
 * the card ("hit hint for the term") and keeps the query at a single
 * aggregation.
 *
 * Without typo tolerance: this is about room names, and a fuzzy name would
 * pull in foreign rooms (error class from #39927). With tolerance switched on
 * the count can therefore lie below that of the search page.
 */

import type { UserContext } from "../auth/user.ts";
import { ERROR_CODES, HttpError } from "../http/errors.ts";
import type { RoomSource } from "../rooms/routes.ts";
import { parseQuery } from "../search/parse.ts";
import { textQuery, type SearchClient } from "../search/query.ts";

/** How many rooms the menu names at most (card: "limited to the first 8"). */
export const ROOM_HIT_LIMIT = 8;

export interface RoomHit {
  id: string;
  name: string;
  type: string;
  count: number;
}

export interface RoomHitsDeps {
  client: SearchClient;
  alias: string;
  rooms: RoomSource;
  report?: (message: string, error: unknown) => void;
}

export interface RoomHitsOptions {
  user: UserContext;
  q: string;
  limit: number;
}

interface Bucket {
  key: string;
  count: number;
}

function bucketsOf(body: unknown): Bucket[] {
  const aggregations = (body as { aggregations?: Record<string, unknown> } | null)?.aggregations;
  const buckets = (aggregations?.rooms as { buckets?: unknown } | undefined)?.buckets;
  if (!Array.isArray(buckets)) return [];
  return buckets.flatMap((entry: unknown) => {
    const bucket = entry as { key?: unknown; doc_count?: unknown };
    if (typeof bucket.key !== "string" || typeof bucket.doc_count !== "number") return [];
    return [{ key: bucket.key, count: bucket.doc_count }];
  });
}

function totalOf(body: unknown): number {
  const total = (body as { hits?: { total?: unknown } } | null)?.hits?.total;
  if (typeof total === "number") return total;
  const value = (total as { value?: unknown } | undefined)?.value;
  return typeof value === "number" ? value : 0;
}

export async function roomHits(deps: RoomHitsDeps, options: RoomHitsOptions): Promise<{ total: number; rooms: RoomHit[] }> {
  const allowed = [...options.user.allowedRoomIds].sort();
  // Empty intersection: no room in which anything could be found. The call
  // would go to OpenSearch and find nothing there.
  if (allowed.length === 0) return { total: 0, rooms: [] };

  const parsed = parseQuery(options.q);
  const text = textQuery(parsed);
  const bool: Record<string, unknown> = { filter: [{ terms: { rid: allowed } }] };
  if (text !== undefined) bool.must = [text];
  const size = Math.min(ROOM_HIT_LIMIT, Math.max(1, Math.trunc(options.limit)));

  const response = await deps.client
    .search({
      index: deps.alias,
      body: {
        size: 0,
        track_total_hits: true,
        query: { bool },
        aggs: { rooms: { terms: { field: "rid", size } } },
      },
    })
    .catch((error: unknown) => {
      // The driver's message names hosts and index names; outwards goes a
      // fixed text, into the log the real error.
      deps.report?.("room hits failed", error);
      throw new HttpError(503, "The search is not reachable right now.", ERROR_CODES.serviceUnavailable);
    });

  const buckets = bucketsOf(response.body);
  if (buckets.length === 0) return { total: totalOf(response.body), rooms: [] };

  const infos = await deps.rooms.listByIds(options.user, buckets.map((bucket) => bucket.key));
  const byId = new Map(infos.map((room) => [room.id, room]));
  const rooms = buckets.flatMap((bucket) => {
    const info = byId.get(bucket.key);
    if (info === undefined) return [];
    return [{ id: info.id, name: info.name, type: info.type, count: bucket.count }];
  });
  return { total: totalOf(response.body), rooms };
}
