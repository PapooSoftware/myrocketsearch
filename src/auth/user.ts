// SPDX-License-Identifier: AGPL-3.0-only

/**
 * User context and access control (plan section 6, tasks 3.1 and 3.2).
 *
 * Every request identifies itself with the headers `X-User-Id` and
 * `X-Auth-Token`, which the loader reads from the `localStorage` of Rocket.Chat.
 * Who that is, only `GET /api/v1/me` says; which rooms the person may see is in
 * `rocketchat_subscription`.
 *
 * The result is cached for `auth.cacheSeconds`. The key contains the token, not
 * only the person: otherwise a revoked token would be served until the entry
 * expires that a valid token created. The price of the cache is the compromise
 * deliberately accepted in the plan: a revoked right only takes effect after the
 * deadline has passed.
 */

import type { Db } from "mongodb";
import { createHash } from "node:crypto";
import { ERROR_CODES, HttpError } from "../http/errors.ts";
import type { BlocklistSource } from "./blocks.ts";

export interface UserContext {
  userId: string;
  username: string;
  roles: string[];
  /**
   * Account language of Rocket.Chat, raw from `/api/v1/me` (K-030). Empty or
   * missing when the person chose no language of their own; then the
   * `ui.language` setting decides.
   */
  language?: string;
  /** Rooms whose content this person may see. */
  allowedRoomIds: Set<string>;
  /**
   * People this person has blocked (K-016 L7). If the value is missing, the
   * blocklist was not determined (in tests, for instance, or with the setting
   * switched off) — then nothing is excluded either.
   */
  blockedUserIds?: Set<string>;
}

/** Where the allowed rooms come from. Split off so tests need no database. */
export interface SubscriptionSource {
  roomsFor(userId: string): Promise<Set<string>>;
}

export type FetchLike = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<{ status: number; json(): Promise<unknown> }>;

export interface AuthServiceOptions {
  /** Internal address of Rocket.Chat, e.g. http://rocketchat:3000. */
  rcApiUrl: string;
  subscriptions: SubscriptionSource;
  /** 0 switches the cache off. */
  cacheSeconds: number;
  /** Blocklist of the person (K-016 L7); without a source nothing is excluded. */
  blocks?: BlocklistSource;
  /** Read per request: is the blocklist switched on? Default is yes. */
  blocksEnabled?: () => boolean;
  fetchImpl?: FetchLike;
  now?: () => number;
  /** Time limit for /api/v1/me; Rocket.Chat normally answers in milliseconds. */
  timeoutMs?: number;
}

type Headers = Record<string, string | string[] | undefined>;

const HEADER_USER = "x-user-id";
const HEADER_TOKEN = "x-auth-token";

// Upper bound of the cache: otherwise it keeps growing with every person ever
// seen, expired entries included that nobody calls anymore.
const MAX_CACHE_ENTRIES = 10_000;

/**
 * How long a rejected login is remembered.
 *
 * Without this gate every call with a wrong token becomes a call against
 * /api/v1/me; in production Rocket.Chat rate-limits to 10 calls per endpoint and
 * minute, and a single foreign client could use up that quota. Keep it short: a
 * freshly issued token must not be rejected for long.
 */
const DENIED_SECONDS = 5;

/**
 * Limit for rejected logins (K-016).
 *
 * The key is the connection AND the presented token (hashed), not the connection
 * alone and not the identifier alone:
 * - connection only: a client that is not logged in could use up the quota of a
 *   shared connection (proxy, NAT) and lock everybody out with it;
 * - the identifier: identifiers are open (u_id in hits, subscriptions), a
 *   stranger could lock a named person out permanently;
 * - the token: only whoever holds it knows it. Repeated attempts with the same
 *   token are slowed down, and nobody else is affected.
 *
 * The check runs only AFTER the cache: a valid, cached session is never
 * rejected — the limit only hits what has to log in anew, and exactly that is the
 * call at Rocket.Chat it is meant to bound. Exception: with auth.cacheSeconds = 0
 * every request is checked anew; then the limit also applies to valid tokens
 * (docs/security.md).
 *
 * If the client changes the token on every request, the first bucket does not
 * bite (a fresh entry per token). That is what the second, wider bucket per
 * connection is for (CONNECTION_ATTEMPT_MAX): measured, the rotation ends after
 * 600 requests per minute. Both counters sit behind the login cache, so a checked
 * session is never rejected.
 *
 * Price: a client that changes identifier AND token on every request gets a fresh
 * entry per request. Every such request then costs one call at Rocket.Chat —
 * bounded by its own limit, not by this one. That is the deliberately smaller
 * effect (see docs/security.md).
 */
const ATTEMPT_WINDOW_MS = 60_000;
const ATTEMPT_MAX = 120;
const ATTEMPT_ENTRIES = 10_000;
/**
 * Second bucket per connection, for all requests that have to log in anew.
 *
 * Without it the path the card names would stay open: a client that changes the
 * token per request gets a fresh entry in the first bucket per request. Here the
 * connection alone counts, with a threshold far above human use (10 per second).
 * Measured: 130 requests with a changed token cost 130 calls at Rocket.Chat
 * before; with this limit that ends after 600 per minute.
 *
 * The price is deliberate: whoever shares a common connection (proxy, NAT) can
 * block new logins behind that address for a minute. An already checked session
 * is not affected — the check sits behind the login cache.
 */
const CONNECTION_ATTEMPT_MAX = 600;

interface AttemptCounter {
  exhausted(key: string): boolean;
  charge(key: string): void;
}

function attemptCounter(max: number, now: () => number): AttemptCounter {
  const hits = new Map<string, { count: number; reset: number }>();
  const fresh = (key: string, at: number): void => {
    if (hits.size >= ATTEMPT_ENTRIES && !hits.has(key)) {
      const oldest = hits.keys().next().value;
      if (oldest !== undefined) hits.delete(oldest);
    }
    hits.set(key, { count: 0, reset: at + ATTEMPT_WINDOW_MS });
  };
  return {
    exhausted(key) {
      const entry = hits.get(key);
      return entry !== undefined && entry.count >= max && now() <= entry.reset;
    },
    charge(key) {
      const at = now();
      if (!hits.has(key) || at > (hits.get(key)?.reset ?? 0)) fresh(key, at);
      const entry = hits.get(key);
      if (entry !== undefined) entry.count += 1;
    },
  };
}

function headerValue(headers: Headers, name: string): string | undefined {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name) continue;
    const first = Array.isArray(value) ? value[0] : value;
    const trimmed = first?.trim();
    return trimmed ? trimmed : undefined;
  }
  return undefined;
}

export { headerValue };

function invalidLogin(message: string): HttpError {
  return new HttpError(401, message, ERROR_CODES.unauthorized);
}

export class AuthService {
  readonly #rcApiUrl: string;
  readonly #subscriptions: SubscriptionSource;
  readonly #cacheSeconds: number;
  readonly #fetch: FetchLike;
  readonly #now: () => number;
  readonly #timeoutMs: number;
  readonly #blocks: BlocklistSource | undefined;
  readonly #blocksEnabled: () => boolean;
  readonly #cache = new Map<string, { context: UserContext; expiresAt: number }>();
  readonly #denied = new Map<string, number>();
  readonly #attempts: AttemptCounter;
  readonly #connectionAttempts: AttemptCounter;

  constructor(options: AuthServiceOptions) {
    this.#rcApiUrl = options.rcApiUrl.replace(/\/+$/, "");
    this.#subscriptions = options.subscriptions;
    this.#cacheSeconds = Math.max(0, Math.trunc(options.cacheSeconds));
    this.#fetch = options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
    this.#now = options.now ?? Date.now;
    this.#timeoutMs = options.timeoutMs ?? 3_000;
    this.#attempts = attemptCounter(ATTEMPT_MAX, this.#now);
    this.#connectionAttempts = attemptCounter(CONNECTION_ATTEMPT_MAX, this.#now);
    this.#blocks = options.blocks;
    this.#blocksEnabled = options.blocksEnabled ?? (() => true);
  }

  /**
   * Identifies the requesting person and delivers their allowed rooms. Throws
   * 401 on a missing or invalid login, 503 when Rocket.Chat itself does not
   * answer.
   *
   * `clientIp` (the address from `request.ip`) switches the limit for rejected
   * logins on. Without it — in tests, for instance — it stays off.
   */
  async resolveUser(headers: Headers, clientIp?: string): Promise<UserContext> {
    const userId = headerValue(headers, HEADER_USER);
    const token = headerValue(headers, HEADER_TOKEN);
    if (!userId || !token) throw invalidLogin("No login: X-User-Id and X-Auth-Token are required.");

    const key = `${userId}:${createHash("sha256").update(token).digest("hex")}`;
    // Key of the limit: connection plus the hashed token (in `key`).
    const attemptKey = clientIp !== undefined ? `${clientIp}\u0000${key}` : undefined;

    const deniedUntil = this.#denied.get(key);

    const cached = this.#cache.get(key);
    if (cached && cached.expiresAt > this.#now()) {
      // Refresh: whoever uses the entry should not be the next one to be evicted
      // (the cache is an LRU, not a queue).
      this.#cache.delete(key);
      this.#cache.set(key, cached);
      return cached.context;
    }

    // Only gate here, not before the cache: only what has to log in anew should
    // be hit. A stranger must not lock out a valid, already checked session.
    if (
      (attemptKey !== undefined && this.#attempts.exhausted(attemptKey)) ||
      (clientIp !== undefined && this.#connectionAttempts.exhausted(clientIp))
    ) {
      throw new HttpError(429, "Too many login attempts; please wait a moment.", ERROR_CODES.rateLimited);
    }

    // Only after the limit: a short rejection uses up the quota as well,
    // otherwise the counter would stall on a repeated token, because the cache
    // intercepts every request before Rocket.Chat.
    if (deniedUntil !== undefined) {
      if (deniedUntil > this.#now()) {
        if (attemptKey !== undefined) this.#attempts.charge(attemptKey);
        if (clientIp !== undefined) this.#connectionAttempts.charge(clientIp);
        throw invalidLogin("Login invalid or expired.");
      }
      this.#denied.delete(key);
    }

    const identity = await this.#whoAmI(userId, token).catch((error: unknown) => {
      if (error instanceof HttpError && error.statusCode === 401) {
        if (attemptKey !== undefined) this.#attempts.charge(attemptKey);
        if (clientIp !== undefined) this.#connectionAttempts.charge(clientIp);
        this.#denied.set(key, this.#now() + DENIED_SECONDS * 1_000);
        if (this.#denied.size > MAX_CACHE_ENTRIES) {
          const oldest = this.#denied.keys().next().value;
          if (oldest !== undefined) this.#denied.delete(oldest);
        }
      }
      throw error;
    });
    const allowedRoomIds = await this.#subscriptions.roomsFor(identity.userId);
    // Blocklist with the same cache as the login: it is part of the access
    // control, and a revoked right takes effect after the same deadline.
    const blockedUserIds =
      this.#blocks !== undefined && this.#blocksEnabled()
        ? await this.#blocks.blockedUserIds(identity.userId)
        : undefined;
    const context: UserContext = {
      userId: identity.userId,
      username: identity.username,
      roles: identity.roles,
      ...(identity.language !== undefined ? { language: identity.language } : {}),
      allowedRoomIds,
      ...(blockedUserIds !== undefined ? { blockedUserIds } : {}),
    };
    this.#remember(key, context);
    return context;
  }

  #remember(key: string, context: UserContext): void {
    if (this.#cacheSeconds === 0) return;
    if (this.#cache.size >= MAX_CACHE_ENTRIES && !this.#cache.has(key)) {
      // Map keeps the insertion order: the oldest entry falls first.
      const oldest = this.#cache.keys().next().value;
      if (oldest !== undefined) this.#cache.delete(oldest);
    }
    this.#cache.set(key, { context, expiresAt: this.#now() + this.#cacheSeconds * 1_000 });
  }

  async #whoAmI(
    userId: string,
    token: string,
  ): Promise<{ userId: string; username: string; roles: string[]; language?: string }> {
    let response: Awaited<ReturnType<FetchLike>>;
    try {
      response = await this.#fetch(`${this.#rcApiUrl}/api/v1/me`, {
        headers: { "X-User-Id": userId, "X-Auth-Token": token },
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch {
      // Not a 401: the login can well be fine, the service just does not answer.
      throw new HttpError(503, "Rocket.Chat is not reachable; the login could not be verified.", ERROR_CODES.serviceUnavailable);
    }
    if (response.status === 401 || response.status === 403) throw invalidLogin("Login invalid or expired.");
    if (response.status < 200 || response.status >= 300) {
      throw new HttpError(503, `Rocket.Chat answers /api/v1/me with status ${response.status}.`, ERROR_CODES.serviceUnavailable);
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new HttpError(503, "Rocket.Chat returns no readable answer on /api/v1/me.", ERROR_CODES.serviceUnavailable);
    }
    const me = body as { success?: unknown; _id?: unknown; username?: unknown; roles?: unknown; language?: unknown };
    if (me.success !== true || typeof me._id !== "string" || me._id.length === 0) {
      // A 200 answer without success counts as rejected: better no login than an
      // invented one.
      throw invalidLogin("Login invalid: /api/v1/me names no identifier.");
    }
    const roles = Array.isArray(me.roles) ? me.roles.filter((role): role is string => typeof role === "string") : [];
    // The account language belongs to the picture of the person (K-030); `/me`
    // carries it in the field `language`, empty as long as nobody chose a
    // language of their own.
    const language = typeof me.language === "string" ? me.language.trim() : "";
    return {
      userId: me._id,
      username: typeof me.username === "string" ? me.username : "",
      roles,
      ...(language.length > 0 ? { language } : {}),
    };
  }
}

/** Is one of the administration roles among them? */
export function isAdmin(context: UserContext, adminRoles: string[]): boolean {
  return adminRoles.some((role) => context.roles.includes(role));
}

/** Throws 403 when none of the administration roles is among them. */
export function requireAdmin(context: UserContext, adminRoles: string[]): void {
  if (!isAdmin(context, adminRoles)) throw new HttpError(403, "This endpoint needs an administrator role.", ERROR_CODES.adminRequired);
}

export const SUBSCRIPTION_COLLECTION = "rocketchat_subscription";
export const ROOM_COLLECTION = "rocketchat_room";

export interface MongoSubscriptionOptions {
  /** Plan section 6: public channels optionally without membership. */
  includePublicRooms?: boolean;
}

/**
 * Memberships from the Rocket.Chat database. The service only reads; the query
 * goes through `u._id`, so through the index that sits on the collection.
 */
export class MongoSubscriptionSource implements SubscriptionSource {
  readonly #db: Db;
  readonly #includePublicRooms: boolean;

  constructor(db: Db, options: MongoSubscriptionOptions = {}) {
    this.#db = db;
    this.#includePublicRooms = options.includePublicRooms ?? false;
  }

  async roomsFor(userId: string): Promise<Set<string>> {
    const rooms = new Set<string>();
    const cursor = this.#db
      .collection(SUBSCRIPTION_COLLECTION)
      .find({ "u._id": userId }, { projection: { rid: 1 } });
    for await (const subscription of cursor) {
      const rid = (subscription as { rid?: unknown }).rid;
      if (typeof rid === "string" && rid.length > 0) rooms.add(rid);
    }
    if (this.#includePublicRooms) {
      const publicRooms = this.#db.collection(ROOM_COLLECTION).find({ t: "c" }, { projection: { _id: 1 } });
      for await (const room of publicRooms) {
        const id = (room as { _id?: unknown })._id;
        if (typeof id === "string" && id.length > 0) rooms.add(id);
      }
    }
    return rooms;
  }
}
