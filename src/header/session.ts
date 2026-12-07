// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Short-lived session token of the search service.
 *
 * Today the loader reads `Meteor.loginToken` from localStorage and passes it on
 * with every request. That token belongs to Rocket.Chat, is valid for a long
 * time and is readable by every script of the page — including a registered
 * "Custom Script". The loader therefore exchanges it exactly once (and again on
 * expiry) for a token of its own: random, bound to one person, short-lived and
 * meant only for the search service.
 *
 * The store lives in the process, not in the database. A restart invalidates
 * all tokens; the loader then fetches a new one. That is intended: a stored
 * token would again be a secret with a long lifetime.
 */

import { createHash, randomBytes } from "node:crypto";
import { AuthService, type UserContext } from "../auth/user.ts";
import { ERROR_CODES, HttpError } from "../http/errors.ts";

/** Marks a token of this service; Rocket.Chat tokens do not carry it. */
export const SESSION_TOKEN_PREFIX = "rcs1.";

type Headers = Record<string, string | string[] | undefined>;

/** Upper bound of the entries; expired ones drop out on resolution. */
const MAX_ENTRIES = 10_000;

export interface SessionIssue {
  token: string;
  userId: string;
  expiresAt: number;
}

export interface SessionStoreOptions {
  /** Validity in seconds. */
  ttlSeconds: number;
  now?: () => number;
  maxEntries?: number;
  /** Tests only: replaces the random source. */
  randomToken?: () => string;
}

interface Entry {
  userId: string;
  context: UserContext;
  expiresAt: number;
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Is this a token of this service? */
export function isSessionToken(token: string): boolean {
  return token.startsWith(SESSION_TOKEN_PREFIX);
}

export class SessionStore {
  readonly #ttlMs: number;
  readonly #now: () => number;
  readonly #maxEntries: number;
  readonly #randomToken: () => string;
  readonly #entries = new Map<string, Entry>();

  constructor(options: SessionStoreOptions) {
    this.#ttlMs = Math.max(1, Math.trunc(options.ttlSeconds)) * 1_000;
    this.#now = options.now ?? Date.now;
    this.#maxEntries = Math.max(1, Math.trunc(options.maxEntries ?? MAX_ENTRIES));
    this.#randomToken = options.randomToken ?? (() => `${SESSION_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`);
  }

  /** Issues a token for an already verified person. */
  issue(context: UserContext): SessionIssue {
    const token = this.#randomToken();
    const key = hashToken(token);
    const expiresAt = this.#now() + this.#ttlMs;
    if (this.#entries.size >= this.#maxEntries) {
      // Clear the expired ones first: they take up space without still being
      // valid.
      const nowMs = this.#now();
      for (const [held, entry] of this.#entries) {
        if (entry.expiresAt <= nowMs) this.#entries.delete(held);
      }
    }
    if (this.#entries.size >= this.#maxEntries) {
      // Map keeps insertion order: the oldest entry drops first.
      const oldest = this.#entries.keys().next().value;
      if (oldest !== undefined) this.#entries.delete(oldest);
    }
    this.#entries.set(key, { userId: context.userId, context, expiresAt });
    return { token, userId: context.userId, expiresAt };
  }

  /**
   * Resolves a token. The token alone is not enough: it belongs to exactly one
   * person, and a foreign identifier in the header must not share it.
   */
  resolve(userId: string, token: string): UserContext | undefined {
    if (!isSessionToken(token)) return undefined;
    const key = hashToken(token);
    const entry = this.#entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= this.#now()) {
      this.#entries.delete(key);
      return undefined;
    }
    if (entry.userId !== userId) return undefined;
    return entry.context;
  }

  /** Invalidates a token; returns whether it was one at all. */
  revoke(token: string): boolean {
    if (!isSessionToken(token)) return false;
    return this.#entries.delete(hashToken(token));
  }
}

/** What the routes need from a login. */
export interface SessionResolver {
  resolveUser(headers: Headers, clientIp?: string): Promise<UserContext>;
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

/**
 * Accepts both kinds of login: the service's own session token and the one from
 * Rocket.Chat. The second way stays open so that a caller without an exchange
 * (existing UI, scripts, tests) keeps working.
 *
 * An own token that is not (or no longer) valid is rejected instead of passed
 * on: otherwise every expired call would cost a call to Rocket.Chat, and its
 * throttling is tight.
 *
 * A real subclass of `AuthService`, not a stand-in beside it: the routes accept
 * their auth checker with exactly this type, and the inherited fields stay
 * untouched that way. The superclass constructor gets no reachable address —
 * `resolveUser` is fully replaced and never calls `#whoAmI`.
 */
export class SessionAuth extends AuthService {
  readonly #base: SessionResolver;
  readonly #sessions: SessionStore;

  constructor(base: SessionResolver, sessions: SessionStore) {
    super({ rcApiUrl: "http://session.invalid", subscriptions: { roomsFor: async () => new Set<string>() }, cacheSeconds: 0 });
    this.#base = base;
    this.#sessions = sessions;
  }

  override async resolveUser(headers: Headers, clientIp?: string): Promise<UserContext> {
    const token = headerValue(headers, "x-auth-token");
    if (token !== undefined && isSessionToken(token)) {
      const userId = headerValue(headers, "x-user-id");
      if (userId === undefined) throw new HttpError(401, "Session invalid or expired.", ERROR_CODES.unauthorized);
      const context = this.#sessions.resolve(userId, token);
      if (context === undefined) throw new HttpError(401, "Session invalid or expired.", ERROR_CODES.unauthorized);
      return context;
    }
    // The connection address belongs with it: otherwise the limits for rejected
    // logins in src/auth/user.ts would be ineffective on every route of this
    // facade.
    return this.#base.resolveUser(headers, clientIp);
  }
}

export function createSessionAuthorizer(base: SessionResolver, sessions: SessionStore): SessionAuth {
  return new SessionAuth(base, sessions);
}
