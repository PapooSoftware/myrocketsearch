// SPDX-License-Identifier: AGPL-3.0-only

/**
 * HTTP service.
 *
 * At this stage only the health endpoint. The roles from `RCSEARCH_ROLES`
 * later switch API, indexer and agent on and off individually; the endpoint
 * stays reachable in every role, so that a load balancer also classifies a
 * pure indexer correctly.
 */

import Fastify, { type FastifyInstance } from "fastify";
import { pathToFileURL, fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { envValue, loadSettings, readSettingValue, searchConfig, type Settings } from "./config/settings.ts";
import { openSqliteStore, type SettingsStore, type StateStore } from "./config/store.ts";
import { createMongoClient, createOpenSearchClient, pingMongo, pingOpenSearch } from "./clients.ts";
import { AuthService, MongoSubscriptionSource } from "./auth/user.ts";
import { MongoBlocklistSource } from "./auth/blocks.ts";
import { createMongoMessageSource } from "./search/context.ts";
import { registerSearchRoutes } from "./search/routes.ts";
import { registerSavedRoutes } from "./saved/routes.ts";
import { openSavedStore, type SavedStore } from "./saved/store.ts";
import { memoryPendingAgents } from "./saved/pending.ts";
import type { CountClient } from "./saved/counts.ts";
import { registerRoomRoutes, MongoRoomSource, type RoomSource } from "./rooms/routes.ts";
import { registerUserRoutes, MongoUserSource, type UserSource } from "./users/routes.ts";
import { registerAdminRoutes, type AdminRoutesOptions } from "./admin/routes.ts";
import { ProviderStore } from "./admin/providers.ts";
import { registerAgentRoutes, type AgentRouteSettings } from "./agent/routes.ts";
import { MongoRoomTypeSource, type RoomTypeSource } from "./agent/rooms.ts";
import { createMongoThreadSource, type ThreadSource } from "./agent/messages.ts";
import { registerClientRoutes, type ClientConfig } from "./client/routes.ts";
import { MongoDisplayNames, type DisplayNames } from "./users/names.ts";
import { registerHeaderRoutes } from "./header/routes.ts";
import { createSessionAuthorizer, SessionStore } from "./header/session.ts";
import { registerStaticRoutes } from "./static.ts";
import type { AdminStatus, ReindexController } from "./admin/types.ts";
import { swapAlias } from "./index/alias.ts";
import { claimBuild } from "./index/build.ts";
import { createIndex, nextIndexVersion } from "./index/mapping.ts";
import { runBackfill } from "./index/backfill.ts";
import { collectStatus } from "./index/status.ts";
import { ERROR_CODES, HttpError, notFoundBody, type ErrorCode } from "./http/errors.ts";
import { resolveTypoTolerance, type SearchClient } from "./search/query.ts";
import type { DoctorReport } from "./setup/doctor.ts";
import { runDoctorLive } from "./setup/live.ts";
import { registerSetupCheckRoutes, storeDoctorReport } from "./setup/routes.ts";
import { VERSION } from "./version.ts";

export interface HealthProbes {
  openSearch(): Promise<boolean>;
  mongo(): Promise<boolean>;
}

export interface ServerOptions {
  settings: Settings;
  probes: HealthProbes;
  logger?: boolean;
  /** Destination of the log lines; without it Pino writes to standard output. */
  logStream?: NodeJS.WritableStream;
  /** Without these dependencies the service answers only on healthz. */
  api?: {
    auth: AuthService;
    search: SearchClient;
    /** Message source for the context endpoint; without it, it answers 503. */
    messages?: ReturnType<typeof createMongoMessageSource>;
    /** Room list for the filter selection; without it, /api/rooms answers 503. */
    rooms?: RoomSource;
    /** People suggestions for the filter chip; without the source, the route answers 503. */
    users?: UserSource;
    /** Storage of the saved searches; without it the routes are missing. */
    saved?: SavedStore;
    /** Counter "what is new" per saved search; without it there are no numbers. */
    savedCounts?: { client: CountClient; alias: string };
    /** Agent search (role "agent"); without it the route is missing. */
    agent?: {
      providers: ProviderStore;
      state: StateStore;
      roomTypes: RoomTypeSource;
      threads: ThreadSource;
    };
    /** How people are named; without it the display name. */
    names?: DisplayNames;
  };
  /** Administration; needs `api.auth`. */
  admin?: Omit<AdminRoutesOptions, "basePath" | "auth" | "adminRoles">;
  /** Configuration and anchor message of the loader. */
  client?: { state: StateStore; config: () => ClientConfig };
  /** Self-check of the setup: report and re-run for the administration. */
  setup?: { state: StateStore; run: () => Promise<DoctorReport> };
  /** Delivery of the web build. */
  web?: { distDir: string };
}

/**
 * Read the default sort per request — not at start: a change in the
 * administration applies immediately, as with the client configuration. As
 * with `readLogQueries` only this one key: `loadSettings` would decrypt stored
 * secrets per search request (scrypt, synchronous). Deliberately without
 * error handling: a read error should fail visibly and not silently fall back
 * to "newest".
 */
export function readDefaultSort(admin: ServerOptions["admin"]): "relevance" | "newest" | "oldest" | undefined {
  if (!admin) return undefined;
  return readSettingValue(admin.env, admin.store, "filters.defaultSort") as "relevance" | "newest" | "oldest";
}

/**
 * Read the typo tolerance per request — like the default sort, so that a
 * change in the administration applies immediately. An unknown value acts like
 * OFF; it is reported at start.
 */
export function readTypoTolerance(admin: ServerOptions["admin"], fallback: string | undefined): string | undefined {
  if (!admin) return fallback;
  const value = readSettingValue(admin.env, admin.store, "search.typoTolerance");
  return typeof value === "string" ? value : fallback;
}

/**
 * Where the service listens. A separate function, because the address would
 * otherwise only be visible in `startServer` — and the default (loopback only)
 * could not be checked with it without running databases.
 */
export function listenTarget(settings: Settings): { port: number; host: string } {
  return { port: settings.server.port, host: settings.server.host };
}

/**
 * Parameters whose value may stay in the log: they carry neither search term
 * nor personal names, but are needed for troubleshooting.
 */
const KEPT_PARAMETERS = new Set(["rooms", "after", "before", "has", "threads", "sort", "cursor", "size", "limit"]);

/**
 * How often the service drops agent histories past their period (2.0.0 point 2).
 * Hourly: the read path already delivers nothing past the deadline, the sweep
 * only takes it off the disk, and the number of entries is bounded by
 * SAVED_LIMIT per person.
 */
const SAVED_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Address for the access log. Without consent (`privacy.logQueries`) search
 * term and personal names are nothing that may stand in the log: `q` and
 * `authors` are replaced, the rest of the address stays readable. The
 * suggestions run over the same fields and are thus covered as well.
 *
 * Three forms that a plain parameter replacement does not cover:
 * - A fragment behind `#` is dropped entirely. The browser never sends it; if
 *   it stood in the log, a term would be readable past a `?q=…`.
 * - Of an absolute target only the path remains. The machine part is set by
 *   the caller; if it stood in the log, anyone could write a foreign name into
 *   it. A protocol-relative target (`//path`) keeps its path.
 * - Replacement follows an allow list, not two names: only the parameters the
 *   search needs harmlessly keep their value (`rooms`, `after`, `before`,
 *   `has`, `threads`, `sort`, `cursor`, `size`, `limit`). Everything else is
 *   replaced, also a differently spelled name like `Q` or a typo like
 *   `author` — otherwise exactly that would carry a name into the log while
 *   the consent is missing.
 */
export function redactUrl(url: string, logQueries: boolean): string {
  if (logQueries) return url;
  const hash = url.indexOf("#");
  const withoutFragment = hash >= 0 ? url.slice(0, hash) : url;
  const absolute = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*/.exec(withoutFragment);
  const target = absolute !== null ? withoutFragment.slice(absolute[0].length) || "/" : withoutFragment;
  const mark = target.indexOf("?");
  if (mark < 0) return target;
  const params = new URLSearchParams(target.slice(mark + 1));
  for (const name of [...params.keys()]) {
    if (!KEPT_PARAMETERS.has(name.toLowerCase())) params.set(name, "***");
  }
  return `${target.slice(0, mark)}?${params.toString()}`;
}

/**
 * Does the service log search terms? The value is read per request, like the
 * client configuration and the default sort: a withdrawn consent
 * (`privacy.logQueries` off) should apply immediately, not only after a
 * restart.
 *
 * Only this one key is read (`readSettingValue`), not the whole settings
 * table: the value hangs on the serializer of every request and every log
 * line, and `loadSettings` would compute scrypt for every stored secret —
 * synchronously and in the three-digit millisecond range.
 *
 * If the store is not readable, "do not log" applies. With a privacy switch
 * that is the safe direction; the earlier fallback to the state at start could
 * continue logging although the consent had been withdrawn.
 */
export function readLogQueries(admin: ServerOptions["admin"], fallback: boolean): boolean {
  if (!admin) return fallback;
  try {
    const value = readSettingValue(admin.env, admin.store, "privacy.logQueries");
    return typeof value === "boolean" ? value : fallback;
  } catch {
    return false;
  }
}

/**
 * The code for a response that was not an HttpError (framework error).
 *
 * Only 4xx reach this place with a status of their own; 5xx gets
 * `internal_error`. That way an invalid JSON body stays translatable too.
 */
function codeForStatus(statusCode: number): ErrorCode {
  switch (statusCode) {
    case 400:
    case 415:
    case 422:
      return ERROR_CODES.invalidRequest;
    case 404:
      return ERROR_CODES.notFound;
    case 413:
      return ERROR_CODES.bodyTooLarge;
    case 429:
      return ERROR_CODES.rateLimited;
    default:
      return ERROR_CODES.internalError;
  }
}

export function buildServer({ settings, probes, logger = false, logStream, api, admin, client, setup, web }: ServerOptions): FastifyInstance {
  const logQueries = (): boolean => readLogQueries(admin, settings.privacy.logQueries);
  const app = Fastify({
    // Behind a reverse proxy `request.ip` otherwise names the proxy address
    // for everyone; the per-connection limits would become one shared bucket
    // (trustProxy). Switch on only when an own proxy sets the header: without
    // it every client claims its address itself. An empty list means off: then
    // the connection address applies.
    trustProxy: settings.server.trustProxy.length > 0 ? settings.server.trustProxy : false,
    logger: logger
      ? {
          serializers: {
            req: (request: { method?: string; url?: string }) => ({
              method: request.method,
              url: redactUrl(request.url ?? "", logQueries()),
            }),
          },
          ...(logStream ? { stream: logStream } : {}),
        }
      : false,
  });

  // The value is checked, not enforced: an unknown entry switches the fuzzy
  // matching off and appears in the log, the service keeps running.
  // JSON.stringify so that a value with a line break does not forge a log
  // line.
  if (!resolveTypoTolerance(settings.search.typoTolerance).known) {
    app.log.warn(
      `search.typoTolerance names ${JSON.stringify(settings.search.typoTolerance)}; allowed are AUTO, OFF, 1 and 2. Fuzzy matching stays off.`,
    );
  }

  // The default 404 of Fastify logs the raw address ("Route GET:… not found")
  // past the serializer; a typo in the address would thus still write term and
  // personal names into the log. Own handler with the same response shape, but
  // with the same replacement as the request line.
  app.setNotFoundHandler((request, reply) => {
    const url = redactUrl(request.url ?? "", logQueries());
    request.log.info({ method: request.method, url }, "route not found");
    // Same shape and same header as the 404 of a protected route: otherwise
    // already comparing two responses would be a hint.
    reply.header("cache-control", "no-store");
    void reply.code(404).send(notFoundBody(request.method, url));
  });

  // Responses without a guessable content type: for JSON, text and files
  // alike.
  app.addHook("onSend", async (_request, reply, payload) => {
    reply.header("x-content-type-options", "nosniff");
    return payload;
  });

  // An unhandled error is a programming error; its message can contain
  // internal paths, addresses and driver internals. Outwards goes a fixed
  // text, into the log the real error.
  app.setErrorHandler((error: unknown, request, reply) => {
    const candidate = error as { statusCode?: unknown; message?: unknown; name?: unknown };
    const status = candidate.statusCode;
    const statusCode = typeof status === "number" && status >= 400 && status < 600 ? status : 500;
    const name = typeof candidate.name === "string" ? candidate.name : "Error";
    const message = typeof candidate.message === "string" ? candidate.message : "";
    // A code is language, not an internal detail: it may go outwards even on
    // 5xx, where the message is replaced by a fixed text. Only an own HttpError
    // carries one — a foreign `code` (errno, driver, `ERR_*`) is operational
    // internals and would otherwise stand unmasked as the only field.
    // A framework error (invalid JSON body, too large request) carries no code
    // of its own; then the status decides, so that this response stays
    // translatable for the UI as well.
    const code = error instanceof HttpError ? error.code : codeForStatus(statusCode);
    if (statusCode >= 500) {
      request.log.error({ err: error }, "request failed");
      void reply
        .code(statusCode)
        .send({ statusCode, error: "Server error", message: "The request failed.", code: code ?? ERROR_CODES.internalError });
      return;
    }
    void reply.code(statusCode).send({ statusCode, error: name, message, ...(code ? { code } : {}) });
  });

  // A probe that throws is an unreachable dependency — not a server error.
  // Otherwise healthz answers with 500 and the cause stands in the log instead
  // of in the body.
  const HEALTH_PROBE_TIMEOUT_MS = 1_200;

  const safeProbe = async (probe: () => Promise<boolean>): Promise<boolean> => {
    // Time limit per check: without it the call waits as long as the driver
    // waits for an unreachable service (measured 25 s), and Docker like any
    // orchestrator considers the container dead. A hanging ping counts as "not
    // reachable"; it runs out in the background.
    const limit = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), HEALTH_PROBE_TIMEOUT_MS);
      timer.unref?.();
    });
    try {
      return await Promise.race([probe().catch(() => false), limit]);
    } catch {
      return false;
    }
  };

  app.get(`${settings.server.basePath}/healthz`, async (_request, reply) => {
    const [openSearch, mongo] = await Promise.all([safeProbe(probes.openSearch), safeProbe(probes.mongo)]);
    const ok = openSearch && mongo;
    void reply.code(ok ? 200 : 503);
    // The version is in the body of an unhealthy answer too: it answers "is the
    // new release running?" without access to the image.
    return { ok, opensearch: openSearch, mongo, version: VERSION };
  });

  // The search API belongs to the role "api": a process that only indexes
  // should not accept search requests. The limits of the search settings are
  // checked here, not at load time — a typo should not hold up the indexer.
  // The agent needs the same checked configuration, because its tools use the
  // search; it hangs on the role "agent".
  const roles = settings.service.roles;
  const validated = api && (roles.includes("api") || roles.includes("agent")) ? searchConfig(settings) : undefined;
  /**
   * The last agent run per person, in memory only, until the click on "Save
   * search" moves it into the store (2.0.0 point 1). One instance for both
   * routes: the agent route fills it, the saved routes take it.
   */
  const pendingAgents = api?.agent !== undefined && api.saved !== undefined ? memoryPendingAgents() : undefined;
  // One facade for all routes: it accepts the own, short-lived session token
  // AND the Rocket.Chat token. That way every existing caller stays valid.
  const sessions = api ? new SessionStore({ ttlSeconds: settings.auth.sessionSeconds }) : undefined;
  const authorize = api !== undefined && sessions !== undefined ? createSessionAuthorizer(api.auth, sessions) : undefined;
  if (api && validated !== undefined && roles.includes("api")) {
    registerSearchRoutes(app, {
      basePath: settings.server.basePath,
      auth: authorize ?? api.auth,
      client: api.search,
      alias: settings.index.alias,
      config: {
        pageSize: validated.pageSize,
        recencyWeight: validated.recencyWeight,
        recencyHalfLifeDays: validated.recencyHalfLifeDays,
        nearnessWeight: validated.nearnessWeight,
        // Read fresh per request, like the client configuration: a change in
        // the administration applies immediately, not only after a restart.
        get defaultSort() {
          return readDefaultSort(admin);
        },
        get typoTolerance() {
          return readTypoTolerance(admin, validated.typoTolerance);
        },
      },
      ...(api.messages ? { messages: api.messages } : {}),
      ...(client !== undefined ? { state: client.state } : {}),
      ...(api.names !== undefined ? { names: api.names } : {}),
      report: (message, error) => app.log.error({ err: error }, message),
    });
    registerRoomRoutes(app, {
      basePath: settings.server.basePath,
      auth: authorize ?? api.auth,
      ...(api.rooms ? { rooms: api.rooms } : {}),
    });
    registerUserRoutes(app, {
      basePath: settings.server.basePath,
      // The same facade as the search: the frame sends the own session token
      // (`rcs1.…`), which Rocket.Chat does not know. Without the facade the
      // route answered it with 401 and the people suggestions stayed empty in
      // overlay and main area (measured 03.12.2026).
      auth: authorize ?? api.auth,
      ...(api.users ? { users: api.users } : {}),
    });
    // Saved searches: own block per person, the same login as the search.
    // Without a store the route stays unregistered instead of answering half.
    if (api.saved !== undefined) {
      registerSavedRoutes(app, {
        basePath: settings.server.basePath,
        auth: authorize ?? api.auth,
        store: api.saved,
        ...(api.savedCounts !== undefined ? { counts: api.savedCounts } : {}),
        ...(pendingAgents !== undefined ? { pending: pendingAgents } : {}),
        // Read per request like every other setting: a change in the
        // administration applies without a restart (2.0.0 point 2).
        agentRetentionDays: () => {
          if (admin === undefined) return settings.saved.agentRetentionDays;
          try {
            const value = readSettingValue(admin.env, admin.store, "saved.agentRetentionDays");
            return typeof value === "number" ? value : settings.saved.agentRetentionDays;
          } catch {
            return settings.saved.agentRetentionDays;
          }
        },
        // The sources an opened entry is checked against (2.0.0 point 3).
        ...(api.messages !== undefined ? { messages: api.messages } : {}),
        report: (message, error) => app.log.error({ err: error }, message),
      });
    }
    if (client !== undefined) {
      registerClientRoutes(app, {
        basePath: settings.server.basePath,
        state: client.state,
        config: client.config,
        auth: authorize ?? api.auth,
      });
    }
    if (admin) {
      registerAdminRoutes(app, {
        ...admin,
        basePath: settings.server.basePath,
        auth: authorize ?? api.auth,
        adminRoles: settings.auth.adminRoles,
      });
    }
    // Status card of the setup: own file, own routes.
    if (setup !== undefined) {
      registerSetupCheckRoutes(app, {
        basePath: settings.server.basePath,
        auth: authorize ?? api.auth,
        adminRoles: settings.auth.adminRoles,
        state: setup.state,
        run: setup.run,
      });
    }
    // Header field menu and session token. The exchange needs the previous
    // path, the menu the facade.
    if (sessions !== undefined && authorize !== undefined) {
      registerHeaderRoutes(app, {
        basePath: settings.server.basePath,
        auth: api.auth,
        authorize,
        sessions,
        search: api.search,
        alias: settings.index.alias,
        ...(api.rooms ? { rooms: api.rooms } : {}),
        report: (message, error) => app.log.error({ err: error }, message),
      });
    }
  }

  // Agent search: only with the role "agent" and only when the sources are
  // there. The settings are read fresh per request; an unreadable value falls
  // back to the state at start instead of blocking the route.
  if (api?.agent && validated !== undefined && roles.includes("agent")) {
    if (!api.messages || !api.rooms) {
      // Without a message and room source two tools are missing. That is a
      // misconfiguration, not a shutdown — it must not look silent.
      app.log.warn("role agent without a message or room source: the agent route is not registered.");
    } else {
      const agent = api.agent;
      const messages = api.messages;
      const rooms = api.rooms;
      const settingsNow = (): Settings => {
        if (!admin) return settings;
        try {
          return loadSettings(admin.env, admin.store);
        } catch {
          return settings;
        }
      };
      const agentSettings = (): AgentRouteSettings => {
        const current = settingsNow();
        return {
          enabled: current.agent.enabled,
          allowedRoles: current.agent.allowedRoles,
          roomTypes: current.agent.roomTypes,
          maxSteps: current.agent.maxSteps,
          maxMessages: current.agent.maxMessages,
          maxRunSeconds: current.agent.maxRunSeconds,
          systemPrompt: current.agent.systemPrompt,
          requestsPerDay: current.agent.requestsPerDay,
          ...(current.agent.defaultProvider !== undefined ? { defaultProvider: current.agent.defaultProvider } : {}),
          warnExternal: current.privacy.warnExternal,
          uiLanguage: current.ui.language,
        };
      };
      registerAgentRoutes(app, {
        basePath: settings.server.basePath,
        auth: authorize ?? api.auth,
        settings: agentSettings,
        providers: agent.providers,
        state: agent.state,
        search: api.search,
        alias: settings.index.alias,
        searchConfig: {
          pageSize: validated.pageSize,
          recencyWeight: validated.recencyWeight,
          recencyHalfLifeDays: validated.recencyHalfLifeDays,
          nearnessWeight: validated.nearnessWeight,
          // Fresh per request as with the search: the agent's tools should see
          // the same tolerance as the search page.
          get typoTolerance() {
            return readTypoTolerance(admin, validated.typoTolerance);
          },
        },
        messages,
        rooms,
        threads: agent.threads,
        roomTypes: agent.roomTypes,
        ...(pendingAgents !== undefined ? { pending: pendingAgents } : {}),
        ...(api.names !== undefined ? { names: api.names } : {}),
        report: (message, error) => app.log.error({ err: error }, message),
      });
    }
  }

  if (web) registerStaticRoutes(app, { basePath: settings.server.basePath, distDir: web.distDir, frameAncestors: settings.server.frameAncestors });

  return app;
}

/** Builds the real probes from the connection data of the settings. */
export async function startServer(env: NodeJS.ProcessEnv = process.env): Promise<FastifyInstance> {
  const dataDir = env.RCSEARCH_DATA_DIR ?? "/data";
  const store = openSqliteStore(join(dataDir, "data.sqlite"), "settings");
  const state = openSqliteStore(join(dataDir, "data.sqlite"), "state");
  // Own table in the same file: saved searches are neither setting nor
  // operational state, and `loadSettings` rejects foreign keys.
  const saved = openSavedStore(join(dataDir, "data.sqlite"));
  const settings = loadSettings(env, store);
  const mongo = createMongoClient(settings);
  const openSearch = createOpenSearchClient(settings);
  const secretKey = env.RCSEARCH_SECRET_KEY || undefined;
  // Deliberately no await connect(): if MongoDB is not reachable at start, the
  // service should answer and healthz report `mongo: false` instead of not
  // coming up at all. The driver connects on first access.

  const db = mongo.db(settings.mongo.db);
  // One reader for the whole application: every source asks the same instance,
  // and that fetches the value at most once per minute. A read error goes into
  // the service log — which only comes into being further down, hence the late
  // binding. Without it, "setting off" could not be told apart from "not
  // readable".
  let service: FastifyInstance | undefined;
  const names = new MongoDisplayNames(db, {
    report: (message, error) => service?.log.error({ err: error }, message),
  });
  const blocklist = new MongoBlocklistSource(db, { cacheSeconds: settings.auth.cacheSeconds });
  const auth = new AuthService({
    rcApiUrl: settings.rocketchat.url,
    subscriptions: new MongoSubscriptionSource(db, { includePublicRooms: settings.search.includePublicRooms }),
    blocks: blocklist,
    // Switchable without a restart. It is read when the user context is built,
    // so a switch takes effect per person after `auth.cacheSeconds` (default
    // 60 s) — not immediately, but without a restart. Unreadable means "on":
    // with access protection that is the safe direction.
    blocksEnabled: () => {
      try {
        return readSettingValue(env, store, "search.respectBlocklist") !== false;
      } catch {
        return true;
      }
    },
    cacheSeconds: settings.auth.cacheSeconds,
    // The labels are display only: a failed read must not fail the login, but it
    // must be visible in the log (as with the display-name setting).
    report: (message, error) => service?.log.error({ err: error }, message),
  });
  const providers = new ProviderStore(state, secretKey ? { secretKey } : {});

  // Rebuild in the background: the request returns as soon as the new index is
  // created; filling and alias switching run afterwards. The alias points to
  // the old, complete index until the end.
  let reindexJob: NonNullable<AdminStatus["reindex"]> = { running: false, indexed: 0, total: 0 };
  // The lock is set synchronously before the first await follows: two
  // concurrent requests must not both create the same index version.
  let reindexStarting = false;
  const reindex: ReindexController = {
    state: () => ({ ...reindexJob }),
    async start() {
      if (reindexStarting || reindexJob.running) throw new HttpError(409, "A rebuild is already running.", ERROR_CODES.conflict);
      reindexStarting = true;
      let index: string;
      const alias = settings.index.alias;
      // The same reservation as for `rebuild` — the indexer builds the first
      // index at start, two builds at once created two indices for the same
      // state.
      const lease = await claimBuild(openSearch, alias);
      if (lease === null) {
        reindexStarting = false;
        throw new HttpError(
          409,
          "The indexer is building an index right now (the first one after a start); wait for it and start the rebuild again.",
          ERROR_CODES.conflict,
        );
      }
      try {
        const version = await nextIndexVersion(openSearch, alias);
        index = await createIndex({ client: openSearch, alias, version, lang: settings.index.language });
      } catch (error) {
        reindexStarting = false;
        await lease.release();
        throw error;
      }
      reindexStarting = false;
      reindexJob = { running: true, index, indexed: 0, total: 0 };
      void (async () => {
        try {
          const stats = await runBackfill({
            mongo,
            os: openSearch,
            settings,
            index,
            onProgress: ({ indexed, total }) => {
              reindexJob = { running: true, index, indexed, total };
            },
          });
          await swapAlias(openSearch, alias, index);
          reindexJob = { running: false, index, indexed: stats.indexed, total: stats.indexed };
        } catch (error) {
          reindexJob = {
            running: false,
            index,
            indexed: reindexJob.indexed,
            total: reindexJob.total,
            error: (error as Error).message,
          };
        } finally {
          await lease.release();
        }
      })();
      return { index };
    },
  };

  const clientConfig = (): ClientConfig => {
    // Read fresh from the store: a change in the administration should apply
    // immediately for loader and UI, without a restart.
    let current = settings;
    try {
      current = loadSettings(env, store);
    } catch {
      // An unreadable stored value must not block the display.
    }
    return {
      displayMode: current.ui.displayMode,
      enterBehavior: current.ui.enterBehavior,
      shortcut: current.ui.shortcut,
      language: current.ui.language,
      filters: current.filters,
      facets: current.search.facets,
      suggestions: current.search.suggestions,
    };
  };

  // The live state lies in `web/dist`. A test run builds elsewhere and names
  // its directory here: otherwise a build in the middle of a run takes apart
  // the page someone currently has open. An empty value means "not set" —
  // Compose passes missing variables as "".
  const distDir =
    envValue(env, "RCSEARCH_WEB_DIR") ?? join(dirname(fileURLToPath(import.meta.url)), "..", "web", "dist");

  const app = (service = buildServer({
    settings,
    logger: true,
    probes: {
      openSearch: () => pingOpenSearch(openSearch),
      mongo: () => pingMongo(mongo),
    },
    api: {
      auth,
      search: openSearch as unknown as SearchClient,
      messages: createMongoMessageSource(db, names),
      rooms: new MongoRoomSource(db, { names }),
      users: new MongoUserSource(db, { cacheSeconds: settings.search.userCacheSeconds, names }),
      saved,
      // The counter "what is new" asks the same index as the search, bundled
      // via `_msearch`.
      savedCounts: { client: openSearch as unknown as CountClient, alias: settings.index.alias },
      agent: {
        providers,
        state,
        roomTypes: new MongoRoomTypeSource(db),
        threads: createMongoThreadSource(db, names),
      },
      names,
    },
    admin: {
      env,
      store,
      state,
      ...(secretKey ? { secretKey } : {}),
      providers,
      status: () => collectStatus({ mongo, os: openSearch, settings, store: state }),
      reindex,
    },
    client: { state, config: clientConfig },
    setup: { state, run: () => runDoctorLive({ settings, env, mongo, openSearch }) },
    web: { distDir },
  }));


  /**
   * The sweep drops agent histories past their period (2.0.0 point 2). It runs
   * here, not in the indexer: the store belongs to this process and the indexer
   * never opens it. Hourly — the read path already hides an expired history, the
   * sweep only takes it off the disk.
   *
   * It starts with the listener, not before: a large store would otherwise delay
   * the start, and the sweep blocks the event loop while SQLite reads (the store
   * is synchronous).
   */
  const sweepAgents = (): void => {
    try {
      let days = settings.saved.agentRetentionDays;
      try {
        days = loadSettings(env, store).saved.agentRetentionDays;
      } catch {
        // An unreadable value is no reason to keep stale text waiting.
      }
      const removed = saved.sweepAgents(days);
      if (removed > 0) {
        app.log.info(`saved searches: dropped ${removed} agent ${removed === 1 ? "history" : "histories"} past the period`);
      }
    } catch (error) {
      app.log.error({ err: error }, "saved searches: the sweep failed");
    }
  };
  let sweepTimer: NodeJS.Timeout | undefined;

  app.addHook("onClose", async () => {
    if (sweepTimer !== undefined) clearInterval(sweepTimer);
    await mongo.close();
    saved.close();
    store.close();
    state.close();
  });

  // Bind address from the settings: by default only the loopback, in the
  // container via RCSEARCH_HOST to 0.0.0.0.
  await app.listen(listenTarget(settings));

  // The first sweep after the listener is up (2.0.0 point 2), then hourly.
  void sweepAgents();
  sweepTimer = setInterval(sweepAgents, SAVED_SWEEP_INTERVAL_MS);
  // The timer must not keep the process alive when the service closes.
  sweepTimer.unref?.();

  // Doctor at start, after listening begins: the loader dot fetches the
  // service via its own address and would run into nothing before that.
  // A red dot does not hold up the start — the administration should show it,
  // not prevent it.
  void runDoctorLive({ settings, env, mongo, openSearch })
    .then((report) => {
      storeDoctorReport(state, report);
      const red = report.checks.filter((check) => !check.ok).map((check) => check.id);
      if (red.length === 0) app.log.info(`setup: all ${report.checks.length} checks green`);
      else app.log.warn(`setup: ${red.length} of ${report.checks.length} checks red: ${red.join(", ")}`);
    })
    .catch((error: unknown) => app.log.warn({ err: error }, "setup: the check at start failed"));
  return app;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await startServer();
}
