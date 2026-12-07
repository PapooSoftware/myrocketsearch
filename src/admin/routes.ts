// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Administration endpoints (plan section 9, task 6.1).
 *
 * Every route requires a role from `auth.adminRoles` (default `admin`), checked
 * on the `roles` field of the /api/v1/me response. Settings live in the store,
 * not in the process: a change takes effect for loader and interface at once,
 * security-relevant operating values (such as this process's roles) apply from
 * the next start.
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import { createHash, timingSafeEqual } from "node:crypto";
import type { AuthService, UserContext } from "../auth/user.ts";
import { requireAdmin, isAdmin } from "../auth/user.ts";
import type { SettingsStore, StateStore } from "../config/store.ts";
import { decryptSecret } from "../config/secrets.ts";
import { MIN_METRICS_TOKEN } from "../config/settings.ts";
import { perKeyLimiter } from "../http/limiter.ts";
import { ERROR_CODES, HttpError, notFoundBody } from "../http/errors.ts";
import { applySettings, describeSettings } from "./settingsView.ts";
import { readDoctorReport } from "../setup/routes.ts";
import { prometheusMetrics } from "./metrics.ts";
import type { ProviderStore } from "./providers.ts";
import { testProfile, type ProviderConnection, type TestProfileResult } from "../agent/provider.ts";
import type { AdminBaseStatus, AdminStatus, ReindexController } from "./types.ts";
import { VERSION } from "../version.ts";

export const ANCHOR_KEY = "client.anchor";
/** Timeout of the connection test; no gateway lets anyone wait longer. */
const TEST_TIMEOUT_MS = 20_000;
/**
 * Metrics fetches per address and minute (K-028).
 *
 * Prometheus normally scrapes every 15 to 60 seconds; 60 per minute allow
 * several fetchers and a restart of the scraper without opening the endpoint
 * without bound. Counting starts only after the check passed: a rate-limit
 * message to anonymous callers would be the hint that the path exists.
 */
export const METRICS_RATE_MAX = 60;
const METRICS_RATE_WINDOW_MS = 60_000;
/** Setting and environment variable of the token (src/config/schema.ts). */
const METRICS_TOKEN_KEY = "metrics.token";
const METRICS_TOKEN_ENV = "RCSEARCH_METRICS_TOKEN";

export interface AdminRoutesOptions {
  basePath: string;
  auth: AuthService;
  adminRoles: string[];
  env: NodeJS.ProcessEnv;
  store: SettingsStore;
  state: StateStore;
  secretKey?: string;
  providers: ProviderStore;
  /** Connection test; without it the real call. Tests set it. */
  testProvider?: (connection: ProviderConnection) => Promise<TestProfileResult>;
  status?: () => Promise<AdminBaseStatus>;
  reindex?: ReindexController;
}

function emptyStatus(): AdminStatus {
  return {
    version: VERSION,
    alias: "",
    index: null,
    language: { configured: "", built: null },
    documents: 0,
    mongo: { expectedDocuments: 0, rooms: 0 },
    stream: { resumeToken: false, lastEventAt: null, lagSeconds: null, backlog: 0 },
    lastReconcile: { at: null, reports: null, error: null },
    build: null,
    client: null,
    reindex: null,
    setup: { ok: null, checkedAt: null, checks: [] },
  };
}

function readAnchor(state: StateStore): AdminStatus["client"] {
  const raw = state.get(ANCHOR_KEY);
  if (raw === undefined) return null;
  try {
    const parsed = JSON.parse(raw) as { anchorFound?: unknown; mode?: unknown; seenAt?: unknown };
    return {
      anchorFound: parsed.anchorFound === true,
      mode: typeof parsed.mode === "string" ? parsed.mode : null,
      seenAt: typeof parsed.seenAt === "string" ? parsed.seenAt : null,
    };
  } catch {
    return null;
  }
}

async function identify(request: FastifyRequest, options: AdminRoutesOptions): Promise<UserContext> {
  const user = await options.auth.resolveUser(request.headers, request.ip);
  requireAdmin(user, options.adminRoles);
  return user;
}

/**
 * The token of the metrics fetch, read per request.
 *
 * `loadSettings` is off limits here: it decrypts every stored secret (scrypt,
 * synchronous) and therefore runs only at start; `readSettingValue` rejects
 * secrets expressly. A change still takes effect at once, because
 * `decryptSecret` caches per ciphertext and a newly stored token carries a
 * different ciphertext.
 */
function metricsToken(options: AdminRoutesOptions): string | undefined {
  const fromEnv = options.env[METRICS_TOKEN_ENV];
  if (fromEnv !== undefined && fromEnv.trim() !== "") {
    // The environment variable wins, even when it is too short: then the
    // endpoint stays closed instead of silently falling back to the stored value.
    return longEnough(fromEnv);
  }
  const stored = options.store.get(METRICS_TOKEN_KEY);
  if (stored === undefined || options.secretKey === undefined) return undefined;
  try {
    return longEnough(decryptSecret(stored, options.secretKey));
  } catch {
    // No readable ciphertext (for instance after a change of
    // RCSEARCH_SECRET_KEY): the endpoint stays closed instead of reporting a
    // server error.
    return undefined;
  }
}

/**
 * Trimmed and only from the minimum length on; shorter ones would be guessed
 * in seconds.
 */
function longEnough(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed.length >= MIN_METRICS_TOKEN ? trimmed : undefined;
}

/**
 * The value behind "Bearer". Deliberately only this header and no `?token=`:
 * a value in the address then sits in the access log, in the reverse proxy's
 * log and in the browser's history list.
 */
function bearerToken(request: FastifyRequest): string | undefined {
  const header = request.headers.authorization;
  if (typeof header !== "string") return undefined;
  const match = /^Bearer[ \t]+(\S.*)$/i.exec(header.trim());
  return match?.[1]?.trim() || undefined;
}

/** Comparison without inferring the length: hash first, then compare. */
function sameToken(given: string, expected: string): boolean {
  const left = createHash("sha256").update(given).digest();
  const right = createHash("sha256").update(expected).digest();
  return timingSafeEqual(left, right);
}

/**
 * Who may read the metrics, and under which key they are counted.
 *
 * The key is not the address alone: behind a proxy without `server.trustProxy`
 * it is the same for all fetchers, and one scraper would lock the others out.
 * The address is additionally part of the key that the route builds.
 */
async function metricsIdentity(request: FastifyRequest, options: AdminRoutesOptions): Promise<string | undefined> {
  const expected = metricsToken(options);
  const given = bearerToken(request);
  if (expected !== undefined && given !== undefined && sameToken(given, expected)) {
    // The hash stands for the token without repeating it.
    return `token:${createHash("sha256").update(expected).digest("hex").slice(0, 16)}`;
  }
  try {
    const user = await options.auth.resolveUser(request.headers, request.ip);
    return isAdmin(user, options.adminRoles) ? `user:${user.userId}` : undefined;
  } catch {
    // Missing login, invalid token and an unreachable Rocket.Chat look the
    // same here: without proof it stays at 404.
    return undefined;
  }
}

export function registerAdminRoutes(app: FastifyInstance, options: AdminRoutesOptions): void {
  /**
   * Fastify rejects an empty JSON body with 400. For DELETE a body is never
   * content, though: some clients set the header and send nothing. An empty
   * body therefore counts as empty there, not as an error — but only below
   * this administration, because the parser hangs on the instance and would
   * otherwise loosen foreign routes too. Everything else goes through the
   * standard parser (broken JSON stays a 400). The actions against poisoning
   * come from the instance, so that this parser is not weaker than Fastify's
   * own.
   */
  const parseJson = app.getDefaultJsonParser(
    app.initialConfig.onProtoPoisoning ?? "error",
    app.initialConfig.onConstructorPoisoning ?? "error",
  );
  const adminPrefix = `${options.basePath}/api/admin/`;
  app.addContentTypeParser("application/json", { parseAs: "string" }, (request, body, done) => {
    const text = typeof body === "string" ? body : "";
    if (request.method === "DELETE" && request.url.startsWith(adminPrefix) && text.trim().length === 0) {
      done(null, {});
      return;
    }
    parseJson(request, text, done);
  });

  const statusOf = async (): Promise<AdminStatus> => {
    const base = options.status ? await options.status() : emptyStatus();
    return {
      ...base,
      version: VERSION,
      client: readAnchor(options.state),
      reindex: options.reindex?.state() ?? null,
      setup: readDoctorReport(options.state),
    };
  };

  app.get(`${options.basePath}/api/admin/settings`, async (request) => {
    await identify(request, options);
    return describeSettings(options.env, options.store);
  });

  app.put(`${options.basePath}/api/admin/settings`, async (request) => {
    await identify(request, options);
    const body = request.body as unknown;
    if (!body || typeof body !== "object" || typeof (body as { values?: unknown }).values !== "object") {
      throw new HttpError(400, "Expected { values: { <key>: <value> } }.", ERROR_CODES.invalidRequest);
    }
    const values = (body as { values: Record<string, unknown> }).values;
    applySettings(options.env, options.store, values, options.secretKey);
    return describeSettings(options.env, options.store);
  });

  app.get(`${options.basePath}/api/admin/status`, async (request) => {
    await identify(request, options);
    return statusOf();
  });

  /**
   * Answers whether the requesting person has an administration role (K-025 d).
   *
   * Deliberately 200 with `admin: false` instead of 403: the page only asks
   * whether the administration access should be visible, and a 403 shows up in
   * the browser as a red console entry. Without a login it stays at 401 — the
   * route reveals nothing without a person. The writing routes below still
   * check through `identify()`.
   */
  app.get(`${options.basePath}/api/admin/me`, async (request) => {
    const user = await options.auth.resolveUser(request.headers, request.ip);
    return { admin: isAdmin(user, options.adminRoles) };
  });

  app.post(`${options.basePath}/api/admin/reindex`, async (request, reply) => {
    await identify(request, options);
    if (!options.reindex) throw new HttpError(503, "The rebuild is not available in this role.", ERROR_CODES.roleUnavailable);
    // The lock sits in the controller and is set there synchronously before
    // any await points follow — two concurrent calls must not both build the
    // same index.
    const result = await options.reindex.start();
    void reply.code(202);
    return { started: true, ...result };
  });

  app.get(`${options.basePath}/api/admin/providers`, async (request) => {
    await identify(request, options);
    return { providers: options.providers.list(), default: options.providers.defaultId() ?? null };
  });

  app.post(`${options.basePath}/api/admin/providers`, async (request, reply) => {
    await identify(request, options);
    const saved = options.providers.save((request.body ?? {}) as Record<string, unknown>, { create: true });
    void reply.code(201);
    return { provider: saved };
  });

  app.put<{ Params: { id: string } }>(`${options.basePath}/api/admin/providers/:id`, async (request) => {
    await identify(request, options);
    const body = (request.body ?? {}) as Record<string, unknown>;
    return { provider: options.providers.save({ ...body, id: request.params.id }) };
  });

  app.delete<{ Params: { id: string } }>(`${options.basePath}/api/admin/providers/:id`, async (request) => {
    await identify(request, options);
    if (!options.providers.remove(request.params.id)) throw new HttpError(404, "Provider profile not found.", ERROR_CODES.providerNotFound);
    return { deleted: true };
  });

  app.post<{ Params: { id: string } }>(`${options.basePath}/api/admin/providers/:id/default`, async (request) => {
    await identify(request, options);
    options.providers.setDefault(request.params.id);
    return { default: request.params.id };
  });

  app.post<{ Params: { id: string } }>(`${options.basePath}/api/admin/providers/:id/test`, async (request) => {
    await identify(request, options);
    const profile = options.providers.get(request.params.id);
    if (!profile) throw new HttpError(404, "Provider profile not found.", ERROR_CODES.providerNotFound);
    const connection = options.providers.connection(request.params.id);
    if (!connection) throw new HttpError(404, "Provider profile not found.", ERROR_CODES.providerNotFound);
    // The test really talks to the provider (plan section 8): reachability,
    // tool capability, latency. A model without tools is not an error; an
    // unreachable provider is. The wait is bounded so that a click in the admin
    // area does not hang on a stuck gateway.
    const run = options.testProvider ?? ((target: ProviderConnection) => testProfile(target, { timeoutMs: TEST_TIMEOUT_MS }));
    const result = await run(connection);
    const message = result.ok
      // The interface builds its sentence from the admin.providerTest* texts
      // and reads only `error`; `message` here is for curl and the tests.
      ? `Connection fine${result.supportsTools ? " (tool calls possible)" : " (without tool calls)"} · ${result.latencyMs} ms`
      : `Connection failed: ${result.error ?? "unknown error"}`;
    // `message` and `implemented` stay part of the response: the existing view
    // reads exactly these two fields.
    return { profile: profile.id, implemented: true, ...result, message };
  });

  // Prometheus metrics are expensive: every call would count MongoDB and
  // OpenSearch. Hence a short cache; if someone scrapes more often, they get the
  // same state instead of new load.
  //
  // The path is not public (K-028): operating numbers and paths go only to an
  // administrator session or to the fetcher with the access token from
  // `metrics.token`. Everything else gets 404 — no metric and no hint that the
  // endpoint exists.
  const allowMetrics = perKeyLimiter(METRICS_RATE_MAX, METRICS_RATE_WINDOW_MS);
  let metricsCache: { at: number; text: string } | undefined;
  app.get(`${options.basePath}/metrics`, async (request, reply) => {
    // For every response of this path: even the 404 must not stay in a cache
    // and intercept the next fetch.
    reply.header("cache-control", "no-store");
    const identity = await metricsIdentity(request, options);
    if (identity === undefined) {
      // Same body as an unknown route (notFoundBody); the query stays out
      // because it may carry a token.
      void reply.code(404).send(notFoundBody(request.method, request.url.split("?")[0] ?? ""));
      return;
    }
    // Count only after the check passed: otherwise a stranger with requests
    // without permission could use up the budget of the address under which
    // Prometheus reaches the service.
    if (!allowMetrics(`${request.ip}\u0000${identity}`)) {
      throw new HttpError(429, "Too many metrics requests; please wait a moment.", ERROR_CODES.rateLimited);
    }
    const now = Date.now();
    if (metricsCache === undefined || now - metricsCache.at > 10_000) {
      let status: AdminStatus;
      let up = 1;
      try {
        status = await statusOf();
      } catch {
        status = emptyStatus();
        up = 0;
      }
      metricsCache = { at: now, text: prometheusMetrics(status, up) };
    }
    reply.header("content-type", "text/plain; version=0.0.4; charset=utf-8");
    reply.header("x-content-type-options", "nosniff");
    return metricsCache.text;
  });
}
