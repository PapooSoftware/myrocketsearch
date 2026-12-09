// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Person suggestions for the filter chip.
 *
 * Delivered are only active, real users — no bot and no app accounts — who are
 * members of at least one room the requesting person may see. The number of
 * shared rooms stands beside them; everything else about foreign rooms stays
 * out. Inactive accounts do not appear: they are reachable through the free
 * input of the chip when the name or username is known.
 */

import type { FastifyInstance } from "fastify";
import type { Db } from "mongodb";
import { createHash } from "node:crypto";
import type { AuthService, UserContext } from "../auth/user.ts";
import { SUBSCRIPTION_COLLECTION } from "../auth/user.ts";
import { ERROR_CODES, HttpError } from "../http/errors.ts";
import { bodyOf, bodyOnly, countParam, FILTER_BODY_LIMIT, MAX_OFFSET } from "../http/params.ts";
// The same escaping as in the room list; a copy would be a second place to
// harden.
import { escapeRegExp } from "../rooms/routes.ts";
import { perKeyLimiter } from "../http/limiter.ts";
import { personLabel, USERNAMES_ONLY, type DisplayNames } from "./names.ts";

export interface UserSuggestion {
  username: string;
  /** Display name per the setting UI_Use_Real_Name; the username when off. */
  name: string;
  /** Number of rooms in which both are members. */
  sharedRooms: number;
}

export interface UserSource {
  /**
   * Persons of the allowed rooms. Without input that is the member list itself;
   * `offset` skips that many rows of the order.
   */
  suggest(user: UserContext, query: string, limit: number, offset?: number): Promise<UserSuggestion[]>;
}

export const USERS_COLLECTION = "users";

/** Maximum number of suggestions per page; the list loads more on scroll. */
const MAX_LIMIT = 50;
/** Page size of the list when expanded. */
const DEFAULT_LIMIT = 50;
/** Input length, as with the room search field. */
const MAX_QUERY = 100;
const USER_PROJECTION = { username: 1, name: 1 };
/**
 * Who is not a person: bot accounts carry the role `bot`, app accounts the type
 * `app` (Rocket.Chat 8.9: both possible with `type: "user"`), inactive accounts
 * are missing entirely.
 */
const USER_FILTER = { active: true, type: { $ne: "app" }, roles: { $ne: "bot" } };

/** Row of the user collection; identifiers are text, not ObjectId. */
interface UserRow {
  _id: string;
  username?: string;
  name?: string;
}

export interface UserSourceOptions {
  /**
   * How long the member set of a person is valid. 0 switches the cache off. The
   * clock starts at the call that creates the entry.
   */
  cacheSeconds?: number;
  /** Clock for the deadline; tests set it. */
  now?: () => number;
  /** What persons are called; without it, the display name. */
  names?: DisplayNames;
}

/**
 * How many persons are cached, and how old an entry may become.
 *
 * An entry holds the member set of the allowed rooms of this person. That set
 * bears no fixed relation to the number of accounts: with 5,000 accounts it is
 * up to 5,000 identifiers, measured 537 KB per entry (about 110 bytes per
 * identifier, Node 24); with `search.includePublicRooms` the set contains
 * practically all active accounts. 16 entries thus cap memory at about 9 MB for
 * 5,000 accounts — enough for the people typing right now, and small enough
 * that the service does not hang on this cache.
 */
const MAX_CACHE_ENTRIES = 16;

/**
 * Upper bound of the deadline.
 *
 * The deadline is the visibility window of a membership someone leaves: until it
 * expires, the person stays in the suggestion for co-members. One hour is the
 * limit that keeps an operator setting from becoming a person archive.
 */
const MAX_CACHE_SECONDS = 3_600;

/** An entry of the member set, together with the right under which it arose. */
interface MemberCacheEntry {
  /** Fingerprint of the allowed rooms; if it changes, the entry is old. */
  rooms: string;
  members: ReadonlyMap<string, number>;
  /**
   * Raw rows of the members for the list without input. They are missing until
   * the list has been opened once; whoever fills them saves the `find` over all
   * members on every further request.
   */
  people?: ReadonlyArray<UserRow>;
  expiresAt: number;
}

/** Rooms of a person as one short value, independent of the order. */
function roomFingerprint(rooms: Set<string>): string {
  // Hashed, not the full string: with `search.includePublicRooms` the set
  // contains all public channels, and the comparison would otherwise run over
  // tens of KB per request.
  return createHash("sha1").update([...rooms].sort().join("\u0000")).digest("hex");
}

export class MongoUserSource implements UserSource {
  readonly #db: Db;
  readonly #cacheSeconds: number;
  readonly #now: () => number;
  readonly #names: DisplayNames;
  readonly #cache = new Map<string, MemberCacheEntry>();

  constructor(db: Db, options: UserSourceOptions = {}) {
    this.#db = db;
    this.#cacheSeconds = Math.min(MAX_CACHE_SECONDS, Math.max(0, Math.trunc(options.cacheSeconds ?? 0)));
    this.#now = options.now ?? Date.now;
    this.#names = options.names ?? USERNAMES_ONLY;
  }

  async suggest(user: UserContext, query: string, limit: number, offset = 0): Promise<UserSuggestion[]> {
    const needle = query.trim();
    if (limit <= 0 || user.allowedRoomIds.size === 0) return [];

    const counts = await this.#members(user);
    if (counts.size === 0) return [];

    // Bot accounts carry the role `bot`, app accounts the type `app`
    // (Rocket.Chat 8.9: both with `type: "user"`). Both are no persons. Without
    // input the text filter drops away: the list when expanded shows the members
    // themselves, ordered by shared rooms.
    const rows = needle.length > 0 ? await this.#searchRows(user, needle, counts) : await this.#memberRows(user, counts);

    const useRealName = await this.#names.useRealName();
    const candidates = rows.flatMap((row) => {
      if (typeof row.username !== "string" || row.username.length === 0) return [];
      if (user.blockedUserIds?.has(row._id)) return [];
      const name = personLabel(useRealName, row.name, row.username) ?? row.username;
      return [{ id: row._id, username: row.username, name }];
    });
    if (candidates.length === 0) return [];

    const prefix = needle.toLowerCase();
    return candidates
      .flatMap((entry) => {
        const sharedRooms = counts.get(entry.id) ?? 0;
        return sharedRooms > 0 ? [{ username: entry.username, name: entry.name, sharedRooms }] : [];
      })
      // Whoever starts with the input comes first; after that the most shared
      // rooms. The username makes the order stable.
      .sort((one, other) => {
        const onePrefix = one.username.toLowerCase().startsWith(prefix) || one.name.toLowerCase().startsWith(prefix);
        const otherPrefix = other.username.toLowerCase().startsWith(prefix) || other.name.toLowerCase().startsWith(prefix);
        if (onePrefix !== otherPrefix) return onePrefix ? -1 : 1;
        if (one.sharedRooms !== other.sharedRooms) return other.sharedRooms - one.sharedRooms;
        return one.username < other.username ? -1 : one.username > other.username ? 1 : 0;
      })
      .slice(offset, offset + limit);
  }

  /**
   * Member rows for an input. Read per request: the text search is cheap because
   * it returns only a few rows.
   */
  async #searchRows(user: UserContext, needle: string, counts: ReadonlyMap<string, number>): Promise<UserRow[]> {
    const pattern = escapeRegExp(needle);
    return this.#db
      .collection<UserRow>(USERS_COLLECTION)
      .find(
        {
          _id: { $in: [...counts.keys()] },
          ...USER_FILTER,
          $or: [{ username: { $regex: pattern, $options: "i" } }, { name: { $regex: pattern, $options: "i" } }],
        },
        { projection: USER_PROJECTION },
      )
      .toArray();
  }

  /**
   * Member rows for the list without input.
   *
   * Here the text filter drops away, so the query delivers all members of the
   * allowed rooms — the most expensive case of this endpoint (measured 140 ms p95
   * with 5,000 accounts). The result therefore lies in the same entry as the
   * member set and is valid as long as that one: one run per deadline and person
   * instead of one run per expansion of the chip.
   */
  async #memberRows(user: UserContext, counts: ReadonlyMap<string, number>): Promise<UserRow[]> {
    const entry = this.#cache.get(user.userId);
    // Only the entry `counts` came from: an old entry with a different
    // fingerprint must not bring its rows back in.
    const current = entry !== undefined && entry.members === counts ? entry : undefined;
    if (current?.people !== undefined) return [...current.people];
    const rows = await this.#db
      .collection<UserRow>(USERS_COLLECTION)
      .find({ _id: { $in: [...counts.keys()] }, ...USER_FILTER }, { projection: USER_PROJECTION })
      .toArray();
    if (current !== undefined) current.people = rows;
    return rows;
  }

  /**
   * Members of the allowed rooms together with the number of shared rooms.
   *
   * This aggregation runs only on a cache miss; the text search after it over
   * `_id` stays per request — measured, it is the larger share (p95 72.5 ms
   * without and 45.3 ms with the cache at 5,000 accounts). The entry hangs on the
   * person AND the right: if the set of allowed rooms changes, it is invalid and
   * is recomputed — a revoked right thus takes effect as soon as the login
   * context shows it. What the deadline covers is the other direction: whoever
   * joins or leaves an allowed room becomes visible at the latest after
   * `cacheSeconds`.
   *
   * The block list deliberately does NOT sit in the entry: it applies per request
   * and is applied only to the hits.
   */
  async #members(user: UserContext): Promise<ReadonlyMap<string, number>> {
    const rooms = roomFingerprint(user.allowedRoomIds);
    if (this.#cacheSeconds > 0) {
      const cached = this.#cache.get(user.userId);
      if (cached !== undefined && cached.rooms === rooms && cached.expiresAt > this.#now()) {
        // Refresh so that the entry is not displaced as the oldest.
        this.#cache.delete(user.userId);
        this.#cache.set(user.userId, cached);
        return cached.members;
      }
    }

    // First the persons who share an allowed room with the searching person: that
    // set is bounded by their rooms and makes the text search afterwards exact.
    // With a limit on the text search alone, a matching person would silently
    // drop out as soon as more hits on the search term exist than there are
    // slots.
    const shared = await this.#db
      .collection(SUBSCRIPTION_COLLECTION)
      .aggregate<{ _id: string; sharedRooms: number }>([
        { $match: { rid: { $in: [...user.allowedRoomIds] } } },
        // One pass delivers identifiers and count: the second query over the same
        // corpus is dropped.
        { $group: { _id: "$u._id", sharedRooms: { $sum: 1 } } },
      ])
      .toArray();
    const members = new Map(
      shared.flatMap((entry) => (typeof entry._id === "string" ? [[entry._id, entry.sharedRooms] as const] : [])),
    );
    this.#remember(user.userId, rooms, members);
    return members;
  }

  #remember(userId: string, rooms: string, members: ReadonlyMap<string, number>): void {
    if (this.#cacheSeconds === 0) return;
    if (this.#cache.size >= MAX_CACHE_ENTRIES && !this.#cache.has(userId)) {
      const oldest = this.#cache.keys().next().value;
      if (oldest !== undefined) this.#cache.delete(oldest);
    }
    this.#cache.set(userId, { rooms, members, expiresAt: this.#now() + this.#cacheSeconds * 1_000 });
  }
}

/** Throttle per person and minute — like the term suggestions, own bucket. */
const RATE_WINDOW_MS = 60_000;
const RATE_MAX = 600;

export interface UserRoutesOptions {
  basePath: string;
  auth: AuthService;
  users?: UserSource;
}

function badRequest(message: string): HttpError {
  return new HttpError(400, message, ERROR_CODES.invalidRequest);
}

export function registerUserRoutes(app: FastifyInstance, options: UserRoutesOptions): void {
  const allow = perKeyLimiter(RATE_MAX, RATE_WINDOW_MS);

  app.post(`${options.basePath}/api/users/suggest`, { bodyLimit: FILTER_BODY_LIMIT }, async (request, reply) => {
    const user = await options.auth.resolveUser(request.headers, request.ip);
    if (!options.users) throw new HttpError(503, "Person suggestions are not available in this role.", ERROR_CODES.roleUnavailable);

    const query = bodyOf(request.body);
    const known = new Set(["q", "limit", "offset"]);
    const unknown = Object.keys(query).filter((key) => !known.has(key));
    if (unknown.length > 0) throw badRequest(`Unknown parameters: ${unknown.join(", ")}.`);

    const raw = query.q;
    if (raw !== undefined && typeof raw !== "string") throw badRequest("q must be text.");
    const needle = (raw ?? "").trim();
    if (needle.length > MAX_QUERY) throw badRequest(`q may have at most ${MAX_QUERY} characters.`);

    const limit = countParam(query.limit, { name: "limit", min: 1, max: MAX_LIMIT, fallback: DEFAULT_LIMIT });
    const offset = countParam(query.offset, { name: "offset", min: 0, max: MAX_OFFSET, fallback: 0 });
    // With input there is no second page: the order of the hits is a ranking, not
    // an alphabet.
    if (needle.length > 0 && offset > 0) throw badRequest("offset applies only without input.");

    // Count only once the request is valid: a typo must not consume the quota,
    // and a full bucket must not disguise the form error as a 429.
    if (!allow(user.userId)) {
      throw new HttpError(429, "Too many suggestion requests; please wait a moment.", ERROR_CODES.rateLimited);
    }
    void reply.header("cache-control", "no-store");
    // One row more than the page: only that way does the route know whether it
    // continues.
    const page = await options.users.suggest(user, needle, needle.length === 0 ? limit + 1 : limit, offset);
    const users = page.slice(0, limit);
    // No offset beyond the limit: the follow-up request would be rejected by
    // countParam, and the list would end silently instead of visibly.
    if (needle.length === 0 && page.length > limit && offset + limit <= MAX_OFFSET) {
      return { users, next: offset + limit };
    }
    return { users };
  });

  app.get(`${options.basePath}/api/users/suggest`, async () => {
    throw bodyOnly();
  });
}
