// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Room access for the indexer: which rooms are released and which metadata of
 * them a message carries.
 *
 * Type `l` (omnichannel) and encrypted rooms are always excluded, independent
 * of the setting — that stands in the global constraints.
 */

import type { Db, Filter } from "mongodb";
import type { Settings } from "../config/settings.ts";
import type { IndexSettings, RcRoom } from "./transform.ts";

export const ROOM_COLLECTION = "rocketchat_room";
export const MESSAGE_COLLECTION = "rocketchat_message";

export const ROOMS_PROJECTION = { t: 1, name: 1, fname: 1, encrypted: 1, topic: 1, description: 1 };

/** Mongo filter on the rooms that may be indexed. */
export function allowedRoomFilter(settings: Settings): Filter<RcRoom> {
  const types = settings.index.roomTypes.filter((type) => type !== "l");
  const filter: Record<string, unknown> = { t: { $in: types }, encrypted: { $ne: true } };
  if (settings.index.excludedRooms.length > 0) filter._id = { $nin: settings.index.excludedRooms };
  return filter as Filter<RcRoom>;
}

export function indexSettingsFor(settings: Settings): IndexSettings {
  return { roomTypes: settings.index.roomTypes, includeAttachments: settings.index.attachments };
}

/** May a message from this room stand in the index? */
export function roomIsIndexable(room: RcRoom | undefined, settings: Settings): boolean {
  if (!room) return false;
  if (room.encrypted === true) return false;
  if (room.t === undefined || room.t === "l") return false;
  return settings.index.roomTypes.includes(room.t);
}

export async function loadRooms(db: Db, settings: Settings): Promise<Map<string, RcRoom>> {
  const rooms = new Map<string, RcRoom>();
  const cursor = db.collection<RcRoom>(ROOM_COLLECTION).find(allowedRoomFilter(settings), { projection: ROOMS_PROJECTION });
  for await (const room of cursor) rooms.set(room._id, room);
  return rooms;
}

/**
 * Room data for the stream. A missing room is remembered (as `null`), so that
 * not every message of a deleted room asks the database again.
 */
const MAX_CACHED_ROOMS = 20_000;

export class RoomDirectory {
  #db: Db;
  #cache = new Map<string, RcRoom | null>();

  constructor(db: Db) {
    this.#db = db;
  }

  async get(rid: string): Promise<RcRoom | undefined> {
    if (this.#cache.has(rid)) return this.#cache.get(rid) ?? undefined;
    const room = await this.#db.collection<RcRoom>(ROOM_COLLECTION).findOne({ _id: rid }, { projection: ROOMS_PROJECTION });
    this.#cache.set(rid, room);
    return room ?? undefined;
  }

  /** Only the remembered state, without reloading from MongoDB. */
  peek(rid: string): RcRoom | undefined | null {
    return this.#cache.get(rid);
  }

  put(room: RcRoom): void {
    this.#cache.set(room._id, room);
    // Upper bound: otherwise the cache grows with every room ever seen, also
    // with deleted ones. The oldest entries drop out first (the map keeps the
    // insertion order).
    while (this.#cache.size > MAX_CACHED_ROOMS) {
      const oldest = this.#cache.keys().next().value;
      if (oldest === undefined) break;
      this.#cache.delete(oldest);
    }
  }

  forget(rid: string): void {
    this.#cache.delete(rid);
  }
}
