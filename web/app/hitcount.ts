// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The numbers of a search in ONE place (card K-074, K-078).
 *
 * `total` counts only messages; room rows stand next to it. Header line and
 * agent band therefore name the same quantities, namely from this function —
 * no component counts itself. If the list of rooms is capped, the line says
 * how many rooms there are.
 */

import type { SearchResponse } from "./api.ts";
import { ROOM_HITS_MAX } from "./hits.tsx";
import type { Translator } from "./i18n.ts";

export interface HitCount {
  /** Hits in messages. */
  messages: number;
  /** Shown room rows; never more than the list shows. */
  rooms: number;
  /** Matching rooms in total — only set when there are more than rows. */
  roomsTotal?: number;
}

/** The numbers of a response, with the cap of the row list. */
export function hitCountOf(result: SearchResponse): HitCount {
  const rooms = Math.min(result.roomHits?.length ?? 0, ROOM_HITS_MAX);
  const count: HitCount = { messages: result.total, rooms };
  const total = result.roomHitsTotal;
  // An estimated total below the row count ("5 of 3") would be a
  // contradiction in the own display; the rows are evidenced.
  if (total !== undefined && total > rooms) count.roomsTotal = total;
  return count;
}

/**
 * "12 messages · 2 rooms" — the one wording for header line and agent band.
 * Without room rows it stays with the usual "12 hits".
 */
export function countLabel(t: Translator, count: HitCount): string {
  if (count.rooms === 0) return t("results.count", { total: count.messages });
  const found =
    count.roomsTotal !== undefined
      ? t("results.roomsOf", { shown: count.rooms, total: count.roomsTotal })
      : count.rooms === 1
        ? t("results.roomsOne", { total: count.rooms })
        : t("results.roomsOther", { total: count.rooms });
  return `${messagesLabel(t, count.messages)} · ${found}`;
}

/**
 * The placeholder of the question line. "Question about these 0 hits" would be wrong when
 * only rooms match. The replacement speaks of the search, not of the rooms: as
 * context the agent gets exclusively messages (K-031, K-078), and a
 * placeholder that invites questions about rooms would promise something that is not
 * there.
 */
export function placeholderLabel(t: Translator, count: HitCount | undefined): string {
  if (count !== undefined && count.messages === 0 && count.rooms > 0) return t("agent.placeholderSearch");
  return t("agent.placeholder", { total: count?.messages ?? 0 });
}

function messagesLabel(t: Translator, messages: number): string {
  if (messages === 0) return t("results.messagesNone");
  if (messages === 1) return t("results.messagesOne", { total: messages });
  return t("results.messagesOther", { total: messages });
}
