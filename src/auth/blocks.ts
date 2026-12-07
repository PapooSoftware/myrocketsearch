// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Blocklist between people.
 *
 * Rocket.Chat 8.9 does not keep blocks in a collection of its own but in the
 * subscription row of the respective direct conversation: whoever blocks gets
 * `blocker: true` in their subscription, the blocked person `blocked: true`
 * (looked up in the model `Subscriptions.setBlockedByRoomId` of version 8.9).
 * From that follows the query: the rooms in which I am the blocker, and in
 * them the other person.
 *
 * In the UI the block applies to the direct conversation; the search applies
 * it to all messages of that person — that is stricter and easier to justify
 * than an exception per room.
 *
 * No rebuild of the index is needed: the identifier of the writing person sits
 * in the index as `u_id`, the exclusion belongs in the access control of every
 * query.
 */

import type { Db } from "mongodb";
import { SUBSCRIPTION_COLLECTION } from "./user.ts";

export interface BlocklistSource {
  /** Identifiers of the people `userId` has blocked. */
  blockedUserIds(userId: string): Promise<Set<string>>;
}

export interface MongoBlocklistOptions {
  /** How long a blocklist is cached; 0 turns the cache off. */
  cacheSeconds?: number;
  now?: () => number;
}

const MAX_CACHE_ENTRIES = 10_000;

interface SubscriptionRow {
  rid?: unknown;
  u?: { _id?: unknown };
}

/**
 * Blocklist from the Rocket.Chat database. Two queries per person, both over
 * the collection's indexes (`u._id`, `rid`); the result is cached like the
 * login, so a revoked right only takes effect after `auth.cacheSeconds`.
 *
 * If the collection is missing (in a foreign store, say), the blocklist is
 * empty instead of letting the search fail — the collection is the place where
 * Rocket.Chat keeps its subscriptions, and without it there are no rooms
 * either.
 */
export class MongoBlocklistSource implements BlocklistSource {
  readonly #db: Db;
  readonly #cacheSeconds: number;
  readonly #now: () => number;
  readonly #cache = new Map<string, { userIds: Set<string>; expiresAt: number }>();
  #collectionPresent: boolean | undefined;

  constructor(db: Db, options: MongoBlocklistOptions = {}) {
    this.#db = db;
    this.#cacheSeconds = Math.max(0, Math.trunc(options.cacheSeconds ?? 60));
    this.#now = options.now ?? Date.now;
  }

  /**
   * Only a positive result is kept. A one-off "not found" (fresh installation,
   * briefly wrong `mongo.db`) may not switch the blocklist off for the lifetime
   * of the process: the next access checks again.
   */
  async #present(): Promise<boolean> {
    if (this.#collectionPresent === true) return true;
    const found = await this.#db.listCollections({ name: SUBSCRIPTION_COLLECTION }, { nameOnly: true }).toArray();
    this.#collectionPresent = found.length > 0;
    return this.#collectionPresent;
  }

  async blockedUserIds(userId: string): Promise<Set<string>> {
    const cached = this.#cache.get(userId);
    if (cached !== undefined && cached.expiresAt > this.#now()) return cached.userIds;
    const userIds = await this.#load(userId);
    if (this.#cacheSeconds > 0) {
      if (this.#cache.size >= MAX_CACHE_ENTRIES && !this.#cache.has(userId)) {
        const oldest = this.#cache.keys().next().value;
        if (oldest !== undefined) this.#cache.delete(oldest);
      }
      this.#cache.set(userId, { userIds, expiresAt: this.#now() + this.#cacheSeconds * 1_000 });
    }
    return userIds;
  }

  async #load(userId: string): Promise<Set<string>> {
    const blocked = new Set<string>();
    if (!(await this.#present())) return blocked;
    const collection = this.#db.collection<SubscriptionRow>(SUBSCRIPTION_COLLECTION);
    const rooms: string[] = [];
    // `t: "d"`: Rocket.Chat only sets blocks in direct conversations. Without
    // this narrowing all members of a channel would disappear if the fields
    // ever stood in a channel row.
    const cursor = collection.find({ "u._id": userId, blocker: true, t: "d" }, { projection: { rid: 1 } });
    for await (const row of cursor) {
      if (typeof row.rid === "string" && row.rid.length > 0) rooms.push(row.rid);
    }
    if (rooms.length === 0) return blocked;
    const others = collection.find(
      { rid: { $in: rooms }, blocked: true, t: "d", "u._id": { $ne: userId } },
      { projection: { "u._id": 1 } },
    );
    for await (const row of others) {
      const id = row.u?._id;
      if (typeof id === "string" && id.length > 0) blocked.add(id);
    }
    return blocked;
  }
}
