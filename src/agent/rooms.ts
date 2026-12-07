// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Room types for the agent's permission (plan section 6 and 8).
 *
 * The user context knows only permitted room IDs, not their types. The agent
 * needs the type, though, because direct messages must not go to a model by
 * default. Hence a separate, reading source of information about
 * `rocketchat_room`.
 *
 * If a room's type is missing, it counts as not permitted. A room without an
 * entry is no room of which it would be proven that it is no direct
 * conversation.
 */

import type { Db } from "mongodb";
import { ROOM_COLLECTION } from "../auth/user.ts";

export interface RoomTypeSource {
  typesFor(rids: string[]): Promise<Map<string, string>>;
}

export class MongoRoomTypeSource implements RoomTypeSource {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  async typesFor(rids: string[]): Promise<Map<string, string>> {
    const types = new Map<string, string>();
    if (rids.length === 0) return types;
    const rows = await this.#db
      .collection(ROOM_COLLECTION)
      .find({ _id: { $in: rids } } as never, { projection: { t: 1 } })
      .toArray();
    for (const row of rows) {
      const value = row as { _id?: unknown; t?: unknown };
      if (typeof value._id === "string" && typeof value.t === "string") types.set(value._id, value.t);
    }
    return types;
  }
}

/** The rooms whose type is permitted — sorted stably so that checks are reproducible. */
export function agentRoomIds(
  allowed: Set<string>,
  types: Map<string, string>,
  allowedTypes: string[],
): Set<string> {
  const permitted = new Set(allowedTypes);
  return new Set(
    [...allowed]
      .filter((rid) => {
        const type = types.get(rid);
        return type !== undefined && permitted.has(type);
      })
      .sort(),
  );
}
