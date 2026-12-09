// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Routes of the header area.
 *
 * - `POST /api/session` exchanges a verified Rocket.Chat token for an own,
 *   short-lived session token. The same call renews it.
 * - `DELETE /api/session` invalidates it (sign-out, change of person).
 * - `POST /api/header/rooms` returns the person's rooms with the hit count of
 *   the term — the rooms row of the menu. The term travels in the body (2.0.0):
 *   a term in an address would land in the access log of the proxy.
 *
 * The exchange runs through the previous path (`auth`), so that the
 * Rocket.Chat token is verified exactly where it always was verified. The menu
 * itself talks to the facade (`authorize`), which accepts both kinds of token.
 */

import type { FastifyInstance } from "fastify";
import type { UserContext } from "../auth/user.ts";
import { ERROR_CODES, HttpError } from "../http/errors.ts";
import type { RoomSource } from "../rooms/routes.ts";
import type { SearchClient } from "../search/query.ts";
import { perKeyLimiter } from "../http/limiter.ts";
import { bodyOf, bodyOnly, FILTER_BODY_LIMIT } from "../http/params.ts";
import { roomHits, ROOM_HIT_LIMIT } from "./rooms.ts";
import { isSessionToken, type SessionResolver, type SessionStore } from "./session.ts";

/** Same limit as the search; a longer term is an error, not truncation. */
const MAX_QUERY_LENGTH = 512;

const RATE_WINDOW_MS = 60_000;
/**
 * Exchange and renewal are rare (validity 900 s). Without a limit a signed-in
 * person could flood the store: the session store's counter then evicts the
 * oldest entries, that is, other people's sessions.
 */
const SESSION_RATE_MAX = 10;
/**
 * The menu asks debounced on every keystroke (150 ms). 300 per minute are five
 * per second — a brisk human stays below that, a script not for long.
 */
const ROOMS_RATE_MAX = 300;

export interface HeaderRoutesOptions {
  basePath: string;
  /** Previous path via the Rocket.Chat token; the basis of the exchange. */
  auth: SessionResolver;
  /** Facade for the menu route: own token and Rocket.Chat token. */
  authorize: SessionResolver;
  sessions: SessionStore;
  search?: SearchClient;
  alias?: string;
  rooms?: RoomSource;
  report?: (message: string, error: unknown) => void;
}

function tokenHeader(headers: Record<string, string | string[] | undefined>): string | undefined {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== "x-auth-token") continue;
    const first = Array.isArray(value) ? value[0] : value;
    const trimmed = first?.trim();
    return trimmed ? trimmed : undefined;
  }
  return undefined;
}

export function registerHeaderRoutes(app: FastifyInstance, options: HeaderRoutesOptions): void {
  const basePath = options.basePath;
  const allowExchange = perKeyLimiter(SESSION_RATE_MAX, RATE_WINDOW_MS);
  const allowRooms = perKeyLimiter(ROOMS_RATE_MAX, RATE_WINDOW_MS);

  app.post(`${basePath}/api/session`, async (request, reply) => {
    // The Rocket.Chat token check is cached for 60 s; a flood of calls is cheap
    // and without a limit pushes other people's sessions out of the store.
    const user: UserContext = await options.auth.resolveUser(request.headers);
    if (!allowExchange(user.userId)) {
      throw new HttpError(429, "Too many session requests; please wait a moment.", ERROR_CODES.rateLimited);
    }
    reply.header("cache-control", "no-store");
    return options.sessions.issue(user);
  });

  app.delete(`${basePath}/api/session`, async (request, reply) => {
    const token = tokenHeader(request.headers);
    // A Rocket.Chat token does not belong here; it stays untouched.
    if (token !== undefined && isSessionToken(token)) options.sessions.revoke(token);
    return reply.code(204).send();
  });

  app.post(`${basePath}/api/header/rooms`, { bodyLimit: FILTER_BODY_LIMIT }, async (request, reply) => {
    const user = await options.authorize.resolveUser(request.headers);
    // Every call costs an aggregation in OpenSearch and a query of the room
    // source; without a limit a signed-in person is an amplifier.
    if (!allowRooms(user.userId)) {
      throw new HttpError(429, "Too many room hit requests; please wait a moment.", ERROR_CODES.rateLimited);
    }
    if (!options.search || !options.rooms || options.alias === undefined) {
      throw new HttpError(503, "Room hits are not available in this role.", ERROR_CODES.roleUnavailable);
    }
    reply.header("cache-control", "no-store");
    const q = bodyOf(request.body).q;
    if (q !== undefined && typeof q !== "string") throw new HttpError(400, "q must be text.", ERROR_CODES.invalidField);
    const text = (q ?? "").trim();
    if (text.length > MAX_QUERY_LENGTH) {
      throw new HttpError(400, `q may have at most ${MAX_QUERY_LENGTH} characters.`, ERROR_CODES.invalidField);
    }
    return roomHits(
      { client: options.search, alias: options.alias, rooms: options.rooms, ...(options.report ? { report: options.report } : {}) },
      { user, q: text, limit: ROOM_HIT_LIMIT },
    );
  });

  app.get(`${basePath}/api/header/rooms`, async () => {
    throw bodyOnly();
  });
}
