// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Room list for the filter selection: room as a multiple choice with search,
 * grouped by channels, private groups and direct messages.
 *
 * Only rooms are delivered in which the requesting person is a member — the
 * same set against which every search filters. The list is thus not
 * information about foreign rooms, but only a convenience for the selection
 * field.
 */

import type { FastifyInstance } from "fastify";
import type { Db } from "mongodb";
import type { AuthService, DirectRoomLabel, UserContext } from "../auth/user.ts";
import { ROOM_COLLECTION } from "../auth/user.ts";
import { ERROR_CODES, HttpError } from "../http/errors.ts";
import { bodyOf, bodyOnly, countParam, FILTER_BODY_LIMIT, MAX_OFFSET } from "../http/params.ts";
import { personLabel, USERNAMES_ONLY, type DisplayNames } from "../users/names.ts";

export interface RoomInfo {
  id: string;
  /** Display value: fname, otherwise the technical name, otherwise the id. */
  name: string;
  /**
   * Technical name. The service sorts by it, and the UI sorts its locally
   * filtered list the same way — without this value it could only see the
   * display name.
   */
  key?: string;
  type: string;
}

export interface RoomSource {
  /**
   * Rooms of the person. `offset` skips that many rows of the alphabetical
   * list — the chip loads more on scrolling. With a search the offset stays 0:
   * the ranking applies to only one page.
   */
  listFor(user: UserContext, query: string, limit: number, offset?: number): Promise<RoomInfo[]>;
  /** Rooms for a fixed list of ids; only those of the person (chip label). */
  listByIds(user: UserContext, ids: string[]): Promise<RoomInfo[]>;
}

const MAX_QUERY = 100;
/** Page size of the list when unfolded. */
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 50;
const MAX_IDS = 100;
/** Rocket.Chat ids are 17 characters; 64 leaves room and keeps the address short. */
const MAX_ID_LENGTH = 64;
const ROOM_PROJECTION = { name: 1, fname: 1, t: 1 };

/** Rank of a name against the input: this value means "does not occur". */
const NO_MATCH = 3;

/** Turns a search into a safe substring expression. */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * How well a name field fits the input: 0 exact, 1 start, 2 substring.
 *
 * `needle` is already lowercased. An empty field does not fit; an empty input
 * fits everything equally well, then the name decides.
 */
function rankOfName(value: unknown, needle: string): number {
  if (needle.length === 0) return 0;
  if (typeof value !== "string" || value.length === 0) return NO_MATCH;
  const lowered = value.toLowerCase();
  if (lowered === needle) return 0;
  if (lowered.startsWith(needle)) return 1;
  return lowered.includes(needle) ? 2 : NO_MATCH;
}

/** Row of the room store as a display value; the name is fname, else name, else id. */
function toRoomInfo(row: unknown): RoomInfo | undefined {
  const value = row as { _id?: unknown; name?: unknown; fname?: unknown; t?: unknown; dmLabel?: unknown };
  if (typeof value._id !== "string") return undefined;
  const technical = typeof value.name === "string" && value.name.length > 0 ? value.name : undefined;
  // A direct room has no room name; its label is the counterpart's and is
  // decided where people are named (src/users/names.ts). The row carries it
  // ready-made because the ranking above sees the two raw subscription fields.
  const direct =
    typeof value.dmLabel === "string" && value.dmLabel.length > 0 ? value.dmLabel : undefined;
  // For a direct room the document's fname is the concatenation of the
  // usernames — no fallback to it. Without a label the technical name stays (the
  // same picture as before), and that only when the person's subscription
  // carries no username to show.
  const documentName =
    value.t === "d"
      ? (technical ?? value._id)
      : (typeof value.fname === "string" && value.fname.length > 0 ? value.fname : (technical ?? value._id));
  const name = direct ?? documentName;
  return {
    id: value._id,
    name,
    // The technical name travels along: the UI sorts its locally filtered list
    // like the service.
    ...(technical !== undefined ? { key: technical } : {}),
    type: typeof value.t === "string" ? value.t : "c",
  };
}

/**
 * Hits of a room search in the order exact, start, substring.
 *
 * Search is in `name` and `fname`; the better of the two ranks counts, so a
 * room stands at the top as soon as one of its names fits exactly. With equal
 * rank the technical name decides, with equal names the id — a fixed order,
 * without `localeCompare`, so that it does not depend on the language of the
 * service. The technical name is deliberately the tie-break: the stages in
 * `listFor` are limited by it, otherwise the limit would hit a different
 * selection than the order.
 *
 * `rows` already is the union of the three stages from `listFor`, hence at
 * most three times as large as `limit`; the function orders and limits.
 * If the query itself limited alphabetically, it would cut off the exactly
 * typed room as soon as more partial hits exist than places — exactly the
 * failure mechanism from #42861.
 */
export function rankRoomRows(rows: readonly unknown[], needle: string, limit: number): RoomInfo[] {
  return rows
    .flatMap((row) => {
      const room = toRoomInfo(row);
      if (room === undefined) return [];
      const rank = Math.min(
        rankOfName((row as { name?: unknown }).name, needle),
        rankOfName((row as { fname?: unknown }).fname, needle),
      );
      if (rank === NO_MATCH) return [];
      const key = (row as { name?: unknown }).name;
      return [{ room, rank, key: typeof key === "string" ? key : "" }];
    })
    .sort(
      (one, other) =>
        one.rank - other.rank ||
        (one.key < other.key ? -1 : one.key > other.key ? 1 : 0) ||
        (one.room.id < other.room.id ? -1 : one.room.id > other.room.id ? 1 : 0),
    )
    .slice(0, limit)
    .map((entry) => entry.room);
}

/**
 * Direct rooms of the person as picker rows.
 *
 * The room document says nothing usable about a direct room — its `name` is the
 * concatenation of the usernames — so the rows come from the person's
 * subscriptions. Both the username and the display name are matched: whoever
 * types either should find the room. The shown label follows
 * `UI_Use_Real_Name` through `personLabel`.
 *
 * No cap here: the caller ranks the union with the room documents and only then
 * cuts to the page size (a cap before the ranking would drop the exact match
 * behind a crowd of partial ones — the same failure as #42861).
 */
export function directRoomRows(
  labels: ReadonlyMap<string, DirectRoomLabel> | undefined,
  allowed: ReadonlySet<string>,
  needle: string,
  useRealName: boolean,
): unknown[] {
  if (labels === undefined || labels.size === 0) return [];
  const lowered = needle.trim().toLowerCase();
  if (lowered.length === 0) return [];
  const rows: unknown[] = [];
  for (const [rid, label] of labels) {
    if (!allowed.has(rid)) continue;
    const matches = [label.name, label.fname].some(
      (value) => typeof value === "string" && value.length > 0 && value.toLowerCase().includes(lowered),
    );
    if (!matches) continue;
    const shown = personLabel(useRealName, label.fname, label.name);
    rows.push({
      _id: rid,
      t: "d",
      ...(label.name !== undefined ? { name: label.name } : {}),
      ...(label.fname !== undefined ? { fname: label.fname } : {}),
      ...(shown !== undefined ? { dmLabel: shown } : {}),
    });
  }
  return rows;
}

/**
 * The row of a direct room, named as the person sees it.
 *
 * Everything else stays: the id, the technical key and thereby the position in
 * the list. A room without a label keeps the document's name (the same picture
 * as before).
 */
export function labelDirectRoom(
  user: UserContext,
  room: RoomInfo,
  useRealName: boolean,
): RoomInfo {
  if (room.type !== "d") return room;
  const label = user.directRoomLabels?.get(room.id);
  if (label === undefined) return room;
  const shown = personLabel(useRealName, label.fname, label.name);
  if (shown === undefined) return room;
  return { ...room, name: shown, ...(label.name !== undefined ? { key: label.name } : {}) };
}

export class MongoRoomSource implements RoomSource {
  readonly #db: Db;
  readonly #names: DisplayNames;

  constructor(db: Db, options: { names?: DisplayNames } = {}) {
    this.#db = db;
    this.#names = options.names ?? USERNAMES_ONLY;
  }

  async listFor(user: UserContext, query: string, limit: number, offset = 0): Promise<RoomInfo[]> {
    if (user.allowedRoomIds.size === 0) return [];
    const needle = query.trim();
    const allowed: Record<string, unknown> = { _id: { $in: [...user.allowedRoomIds] } };
    const collection = this.#db.collection(ROOM_COLLECTION);
    if (needle.length === 0) {
      const rows = await collection
        .find(allowed, { projection: ROOM_PROJECTION })
        // The id makes the order fixed: if two rooms carry the same name, no
        // row may be lost or appear twice between two pages.
        .sort({ name: 1, _id: 1 })
        .skip(offset)
        .limit(limit)
        .toArray();
      const rooms = rankRoomRows(rows, "", limit);
      // The row of a direct room stands here with the room document's name — the
      // concatenation of the usernames. Its own name comes from the person's
      // subscription; the order and the paging stay untouched.
      if (user.directRoomLabels === undefined || user.directRoomLabels.size === 0) return rooms;
      const useRealName = await this.#names.useRealName();
      return rooms.map((room) => labelDirectRoom(user, room, useRealName));
    }
    // Three stages instead of one unlimited query: exact, start, substring —
    // per stage only as many rows as there are places left. A limit on the
    // whole query would cut off the exactly typed room as soon as more partial
    // hits exist than places (#42861).
    const pattern = escapeRegExp(needle);
    const rows: unknown[] = [];
    const seen = new Set<string>();
    for (const anchor of [`^${pattern}$`, `^${pattern}`, pattern]) {
      const remaining = limit - rows.length;
      if (remaining <= 0) break;
      const found = await collection
        .find(
          {
            // Exclude ids already read: the stages overlap (exact is also start
            // and substring), otherwise duplicates use up the places and the
            // list stays too short.
            _id: { $in: [...user.allowedRoomIds], ...(seen.size > 0 ? { $nin: [...seen] } : {}) },
            $or: [
              { name: { $regex: anchor, $options: "i" } },
              { fname: { $regex: anchor, $options: "i" } },
            ],
          } as Record<string, unknown>,
          { projection: ROOM_PROJECTION },
        )
        // Within a stage the technical name decides as in rankRoomRows; that
        // way the limit per stage hits the same selection as the order.
        .sort({ name: 1 })
        .limit(remaining)
        .toArray();
      for (const row of found) {
        const id = (row as { _id?: unknown })._id;
        if (typeof id !== "string" || seen.has(id)) continue;
        seen.add(id);
        rows.push(row);
      }
    }
    const directRows = directRoomRows(
      user.directRoomLabels,
      user.allowedRoomIds,
      needle,
      await this.#names.useRealName(),
    );
    // Every direct room the person has a label for comes from the subscription
    // row when the text matches it. Its room document carries only the
    // concatenation of the usernames ("mirasam") — typing "mira" must not offer
    // a room whose name is "sam", so the document row does not come back either.
    const labelled = new Set(user.directRoomLabels?.keys() ?? []);
    const merged = rows.filter((row) => {
      const id = (row as { _id?: unknown })._id;
      return typeof id !== "string" || !labelled.has(id);
    });
    return rankRoomRows([...merged, ...directRows], needle.toLowerCase(), limit);
  }

  async listByIds(user: UserContext, ids: string[]): Promise<RoomInfo[]> {
    // The same permission boundary as every search: foreign ids drop out
    // silently.
    const wanted = [...new Set(ids)].filter((id) => user.allowedRoomIds.has(id));
    if (wanted.length === 0) return [];
    const filter: Record<string, unknown> = { _id: { $in: wanted } };
    const rows = await this.#db
      .collection(ROOM_COLLECTION)
      .find(filter, { projection: ROOM_PROJECTION })
      .toArray();
    const rooms = new Map<string, RoomInfo>();
    for (const row of rows) {
      const room = toRoomInfo(row);
      if (room !== undefined) rooms.set(room.id, room);
    }
    // A direct room's document name is no name: the chip shows the counterpart
    // instead — but only for a room that exists. Without a document the click
    // would find nothing, so no row comes into being (as before).
    if (user.directRoomLabels !== undefined && user.directRoomLabels.size > 0) {
      const useRealName = await this.#names.useRealName();
      for (const rid of wanted) {
        const label = user.directRoomLabels.get(rid);
        const existing = rooms.get(rid);
        if (label === undefined || existing === undefined) continue;
        rooms.set(rid, labelDirectRoom(user, existing, useRealName));
      }
    }
    return [...rooms.values()];
  }
}

export interface RoomRoutesOptions {
  basePath: string;
  auth: AuthService;
  rooms?: RoomSource;
}

export function registerRoomRoutes(app: FastifyInstance, options: RoomRoutesOptions): void {
  app.post(`${options.basePath}/api/rooms`, { bodyLimit: FILTER_BODY_LIMIT }, async (request, reply) => {
    // Person-related (only rooms of the requesting person) — like the people
    // suggestions the answer does not belong in a cache.
    void reply.header("cache-control", "no-store");
    const user = await options.auth.resolveUser(request.headers, request.ip);
    if (!options.rooms) throw new HttpError(503, "The room list is not available in this role.", ERROR_CODES.roleUnavailable);
    const body = bodyOf(request.body);
    const query = body.q;
    if (query !== undefined && typeof query !== "string") throw new HttpError(400, "q must be text.", ERROR_CODES.invalidField);
    const ids = body.ids;
    if (ids !== undefined && typeof ids !== "string") throw new HttpError(400, "ids must be text.", ERROR_CODES.invalidField);
    if (ids !== undefined) {
      // Fixed ids: the chip in the filter needs the name of a room that does
      // not occur in the list limited by search text (and in the hit facet).
      // The permission boundary is enforced by the source.
      const list = ids.split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0);
      if (list.length > MAX_IDS) throw new HttpError(400, `ids may name at most ${MAX_IDS} identifiers.`, ERROR_CODES.invalidField);
      if (list.some((entry) => entry.length > MAX_ID_LENGTH)) {
        throw new HttpError(400, `An identifier in ids may have at most ${MAX_ID_LENGTH} characters.`, ERROR_CODES.invalidField);
      }
      if (list.length === 0) return { rooms: [] };
      return { rooms: await options.rooms.listByIds(user, list) };
    }
    const text = (query ?? "").trim();
    if (text.length > MAX_QUERY) throw new HttpError(400, `q may have at most ${MAX_QUERY} characters.`, ERROR_CODES.invalidField);
    const limit = countParam(body.limit, {
      name: "limit",
      min: 1,
      max: MAX_LIMIT,
      fallback: DEFAULT_LIMIT,
    });
    const offset = countParam(body.offset, {
      name: "offset",
      min: 0,
      max: MAX_OFFSET,
      fallback: 0,
    });
    // With search text there is no second page: the ranking (exact, start,
    // substring) would be a second, imprecise order across an offset.
    if (text.length > 0 && offset > 0) throw new HttpError(400, "offset applies only without search text.", ERROR_CODES.invalidField);
    // One row more than the page: only that way the route knows whether it
    // continues, without counting the holdings.
    const page = await options.rooms.listFor(user, text, text.length === 0 ? limit + 1 : limit, offset);
    const rooms = page.slice(0, limit);
    // An offset beyond the limit would be a page that the own checker
    // (countParam) rejects; it is therefore not offered.
    if (text.length === 0 && page.length > limit && offset + limit <= MAX_OFFSET) {
      return { rooms, next: offset + limit };
    }
    return { rooms };
  });

  app.get(`${options.basePath}/api/rooms`, async () => {
    throw bodyOnly();
  });
}
