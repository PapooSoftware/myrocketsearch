// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Endpoints for the loader (plan section 4). Both without mandatory login: the
 * loader runs before anything is searched, and must not put load on
 * Rocket.Chat. The configuration accepts a login when it comes along, and then
 * names the person's account language (card K-030); without it the setting
 * applies. They deliver only display configuration and accept the anchor report
 * — nothing that reveals permissions or shows content.
 */

import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type { StateStore } from "../config/store.ts";
import { headerValue, type AuthService } from "../auth/user.ts";
import { ERROR_CODES, HttpError } from "../http/errors.ts";
import { perKeyLimiter } from "../http/limiter.ts";
import { ANCHOR_KEY } from "../admin/routes.ts";
import { resolveLanguage } from "./language.ts";

export interface ClientConfig {
  displayMode: string;
  enterBehavior: string;
  shortcut: string;
  /**
   * The language of the interface, resolved: account language, else
   * `ui.language`, else English (card K-030).
   */
  language: string;
  filters: {
    rooms: boolean;
    authors: boolean;
    time: boolean;
    attachments: boolean;
    threads: boolean;
    sort: boolean;
    defaultSort: string;
    agePresets: number[];
    order: string[];
  };
  facets: boolean;
  suggestions: boolean;
}

export interface ClientRoutesOptions {
  basePath: string;
  state: StateStore;
  config: () => ClientConfig;
  /**
   * Login check of the start path (card K-023). It accepts both tokens (the
   * loader's own session token and the one from Rocket.Chat).
   */
  auth: Pick<AuthService, "resolveUser">;
}

const MODES = new Set(["home", "overlay", "standalone"]);
const RATE_WINDOW_MS = 60_000;
/** Anchor reports per address and minute: one per load, a latch keeps them small. */
const ANCHOR_RATE_MAX = 10;
/**
 * Configuration fetches per address and minute.
 *
 * The loader reads it on every load, the page additionally at start; a human
 * thus triggers few. The limit stands far above that usage and only brakes a
 * client that uses the endpoint as an amplifier. It deliberately lies on its own
 * count: a full anchor bucket must not lock the search out.
 *
 * Without `server.trustProxy`, `request.ip` behind a proxy is the proxy's
 * address, so the bucket is installation-wide (docs/security.md, section
 * trustProxy). 3000 fetches per minute are around 1500 page views and leave this
 * case room; if the fetch falls to 429, the loader keeps working with the
 * defaults, so the outage is silent.
 */
const CONFIG_RATE_MAX = 3_000;

export function registerClientRoutes(app: FastifyInstance, options: ClientRoutesOptions): void {
  const allowConfig = perKeyLimiter(CONFIG_RATE_MAX, RATE_WINDOW_MS);
  const allowAnchor = perKeyLimiter(ANCHOR_RATE_MAX, RATE_WINDOW_MS);

  /**
   * The display configuration with the person's language (card K-030): account
   * language from Rocket.Chat, else `ui.language`, else English.
   *
   * The login is optional — the loader calls the configuration also before
   * anyone is logged in, and the search must not fail on its check. A rejected
   * or unreachable check lets the setting apply.
   */
  async function withLanguage(
    headers: Record<string, string | string[] | undefined>,
    clientIp: string,
    log: FastifyBaseLogger,
  ): Promise<ClientConfig> {
    const base = options.config();
    let accountLanguage: string | undefined;
    if (headerValue(headers, "x-user-id") !== undefined && headerValue(headers, "x-auth-token") !== undefined) {
      try {
        accountLanguage = (await options.auth.resolveUser(headers, clientIp)).language;
      } catch (error) {
        // 401, 429 or 503: the person's language is then unknown, the display
        // keeps working with the setting. An unexpected error does not stay
        // silent — otherwise the fallback would cover up a defect.
        if (!(error instanceof HttpError)) log.warn({ err: error }, "language of the login could not be determined");
        accountLanguage = undefined;
      }
    }
    return { ...base, language: resolveLanguage(accountLanguage, base.language) };
  }

  app.get(`${options.basePath}/api/client/config`, async (request, reply) => {
    if (!allowConfig(request.ip)) throw new HttpError(429, "Too many configuration requests; please wait a moment.", ERROR_CODES.rateLimited);
    // The loader is loaded often (every navigation), the answer is small and
    // uncritical; a short caching in the browser is desired. `private`: the
    // answer hangs on the logged-in person, a shared cache must not deliver it
    // to someone else.
    reply.header("cache-control", "private, no-cache");
    // The language hangs on the logged-in person (card K-030); a cache must
    // separate the answers per identifier. The token deliberately does not
    // stand in Vary: it is a secret and the person suffices for the separation.
    reply.header("vary", "x-user-id");
    return withLanguage(request.headers, request.ip, request.log);
  });

  /**
   * First check of the result page (card K-023): does the login apply that the
   * browser finds? The page calls it before the first render when it stands
   * without a parent frame, and otherwise redirects to the start page. Only the
   * header decides — two identifiers that belong together are checked by
   * resolveUser; a separate path past it does not exist. No caching: the answer
   * is the state of exactly this second.
   */
  app.get(`${options.basePath}/api/client/session`, async (request, reply) => {
    // Set before waiting: on the error path (401) the global error handler
    // answers, and it keeps only what already stands on the response object.
    reply.header("cache-control", "no-store");
    const user = await options.auth.resolveUser(request.headers, request.ip);
    return { ok: true, userId: user.userId };
  });

  app.post(`${options.basePath}/api/client/anchor`, async (request) => {
    if (!allowAnchor(request.ip)) throw new HttpError(429, "Too many anchor reports; please wait a moment.", ERROR_CODES.rateLimited);
    const body = request.body as unknown;
    if (!body || typeof body !== "object") throw new HttpError(400, "Expected { anchorFound: boolean }.", ERROR_CODES.invalidRequest);
    const candidate = body as { anchorFound?: unknown; mode?: unknown };
    if (typeof candidate.anchorFound !== "boolean") {
      throw new HttpError(400, "anchorFound must be true or false.", ERROR_CODES.invalidField);
    }
    const mode = typeof candidate.mode === "string" && MODES.has(candidate.mode) ? candidate.mode : null;
    options.state.set(
      ANCHOR_KEY,
      JSON.stringify({ anchorFound: candidate.anchorFound, mode, seenAt: new Date().toISOString() }),
    );
    return { ok: true };
  });
}
