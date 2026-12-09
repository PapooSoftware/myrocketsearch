// SPDX-License-Identifier: AGPL-3.0-only

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { loadSettings } from "../src/config/settings.ts";
import { MemoryStore } from "../src/config/store.ts";
import { AuthService } from "../src/auth/user.ts";
import { HttpError } from "../src/http/errors.ts";
import { ProviderStore } from "../src/admin/providers.ts";
import { buildServer, listenTarget, readDefaultSort, readLogQueries, readTypoTolerance, redactUrl } from "../src/server.ts";
import { VERSION } from "../src/version.ts";

const settings = loadSettings({ RCSEARCH_BASE_PATH: "/rc-search" }, new MemoryStore());

describe("GET /healthz", () => {
  it("reports both dependencies and ok when both answer", async () => {
    const app = buildServer({
      settings,
      probes: { openSearch: async () => true, mongo: async () => true },
    });
    const response = await app.inject({ method: "GET", url: "/rc-search/healthz" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true, opensearch: true, mongo: true, version: VERSION });
    await app.close();
  });

  it("names the version of the service from package.json (K-097)", async () => {
    // The version is operational information: it is in the body so that an
    // update can be checked without access to the image.
    const app = buildServer({
      settings,
      probes: { openSearch: async () => true, mongo: async () => true },
    });
    const response = await app.inject({ method: "GET", url: "/rc-search/healthz" });
    expect(response.json().version).toBe(VERSION);
    await app.close();
  });

  it("healthz reports opensearch false when it is not reachable", async () => {
    const app = buildServer({
      settings,
      probes: { openSearch: async () => false, mongo: async () => true },
    });
    const response = await app.inject({ method: "GET", url: "/rc-search/healthz" });
    // 503, not 200: a load balancer should take a service that does not reach
    // its index out of the rotation. The body stays evaluable.
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ ok: false, opensearch: false, mongo: true, version: VERSION });
    await app.close();
  });

  it("a throwing probe counts as not reachable instead of a server error", async () => {
    const app = buildServer({
      settings,
      probes: {
        openSearch: async () => {
          throw new Error("ECONNREFUSED");
        },
        mongo: async () => true,
      },
    });
    const response = await app.inject({ method: "GET", url: "/rc-search/healthz" });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ ok: false, opensearch: false, mongo: true, version: VERSION });
    await app.close();
  });

  it("answers in under two seconds even when a check hangs", async () => {
    // K-081: an unreachable service made the healthcheck wait 25 seconds; Docker
    // and every orchestrator took the container for dead.
    const app = buildServer({
      settings,
      probes: { openSearch: () => new Promise<boolean>(() => {}), mongo: async () => true },
    });
    const started = Date.now();
    const response = await app.inject({ method: "GET", url: "/rc-search/healthz" });
    const ms = Date.now() - started;
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ ok: false, opensearch: false, mongo: true, version: VERSION });
    expect(ms).toBeLessThan(2_000);
    await app.close();
  });

  it("checks anew on every request instead of remembering the result", async () => {
    let reachable = false;
    const app = buildServer({
      settings,
      probes: {
        openSearch: async () => reachable,
        mongo: async () => true,
      },
    });
    expect((await app.inject({ method: "GET", url: "/rc-search/healthz" })).statusCode).toBe(503);
    reachable = true;
    expect((await app.inject({ method: "GET", url: "/rc-search/healthz" })).statusCode).toBe(200);
    await app.close();
  });
});

describe("default sort order of the search", () => {
  it("reads the default per call from the store, not once at start", () => {
    // Before, the value stood in the route configuration as a snapshot: a change
    // in the administration took effect on the search only after a restart,
    // while the client configuration showed it immediately.
    const store = new MemoryStore();
    const admin = {
      env: {},
      store,
      state: new MemoryStore(),
      providers: { list: () => [], save: () => undefined, remove: () => undefined } as never,
    };
    expect(readDefaultSort(admin)).toBe("newest");
    store.set("filters.defaultSort", "relevance");
    expect(readDefaultSort(admin)).toBe("relevance");
    store.set("filters.defaultSort", "oldest");
    expect(readDefaultSort(admin)).toBe("oldest");
  });

  it("without an administration there is no default", () => {
    expect(readDefaultSort(undefined)).toBeUndefined();
  });

  it("reads only the one key, not all settings", () => {
    // Read per search request: loadSettings would compute scrypt for stored
    // secrets on every request (three-digit milliseconds, synchronous).
    const store = new MemoryStore();
    store.set("filters.defaultSort", "newest");
    store.set("server.doesNotExist", "x");
    expect(readDefaultSort(adminOptions(store))).toBe("newest");
  });
});

describe("typo tolerance of the search (K-046)", () => {
  it("reads the value per call from the store, not once at start", () => {
    // Like the default sort order: a change in the administration applies to the
    // next search, without a restart.
    const store = new MemoryStore();
    const admin = {
      env: {},
      store,
      state: new MemoryStore(),
      providers: { list: () => [], save: () => undefined, remove: () => undefined } as never,
    };
    expect(readTypoTolerance(admin, "AUTO")).toBe("AUTO");
    store.set("search.typoTolerance", "OFF");
    expect(readTypoTolerance(admin, "AUTO")).toBe("OFF");
    store.set("search.typoTolerance", "2");
    expect(readTypoTolerance(admin, "AUTO")).toBe("2");
  });

  it("without an administration the value from the start applies", () => {
    expect(readTypoTolerance(undefined, "AUTO")).toBe("AUTO");
  });

  it("reads only the one key, not all settings", () => {
    const store = new MemoryStore();
    store.set("search.typoTolerance", "OFF");
    store.set("server.doesNotExist", "x");
    expect(readTypoTolerance(adminOptions(store), undefined)).toBe("OFF");
  });
});

describe("agent routes in the service", () => {
  const auth = new AuthService({
    rcApiUrl: "http://rc.invalid",
    subscriptions: { roomsFor: async () => new Set() },
    cacheSeconds: 0,
    fetchImpl: async () => ({ status: 401, json: async () => ({ success: false }) }),
  });

  function build(roles: string) {
    const current = loadSettings({ RCSEARCH_BASE_PATH: "/rc-search", RCSEARCH_ROLES: roles }, new MemoryStore());
    return buildServer({
      settings: current,
      probes: { openSearch: async () => true, mongo: async () => true },
      api: {
        auth,
        search: { search: async () => ({ body: {} }) },
        messages: { findMessage: async () => undefined, neighbours: async () => ({ before: [], after: [] }) },
        rooms: { listFor: async () => [], listByIds: async () => [] },
        agent: {
          providers: new ProviderStore(new MemoryStore(), { secretKey: "test-secret" }),
          state: new MemoryStore(),
          roomTypes: { typesFor: async () => new Map() },
          threads: { thread: async () => [] },
        },
      },
    });
  }

  it("with the agent role the agent route is registered (401 without authentication)", async () => {
    const app = build("api,agent");
    const response = await app.inject({ method: "POST", url: "/rc-search/api/agent", payload: { question: "x" } });
    expect(response.statusCode).toBe(401);
    await app.close();
  });

  it("without the agent role the route does not exist", async () => {
    const app = build("api");
    const response = await app.inject({ method: "POST", url: "/rc-search/api/agent", payload: { question: "x" } });
    expect(response.statusCode).toBe(404);
    await app.close();
  });

  it("with the role and the switch off the agent stays off (1.1.0)", async () => {
    // The release compose now carries the agent role so that the agent can be
    // switched on at all. The role only registers the routes: a switched-off
    // agent answers what it answered before — the config says "off" and the run
    // returns 404. The role must not become a second switch.
    const signedIn = new AuthService({
      rcApiUrl: "http://rc.invalid",
      subscriptions: { roomsFor: async () => new Set() },
      cacheSeconds: 0,
      fetchImpl: async () => ({
        status: 200,
        json: async () => ({ success: true, _id: "user-1", username: "mira", roles: ["user"] }),
      }),
    });
    const app = buildServer({
      settings: loadSettings({ RCSEARCH_BASE_PATH: "/rc-search", RCSEARCH_ROLES: "api,agent" }, new MemoryStore()),
      probes: { openSearch: async () => true, mongo: async () => true },
      api: {
        auth: signedIn,
        search: { search: async () => ({ body: {} }) },
        messages: { findMessage: async () => undefined, neighbours: async () => ({ before: [], after: [] }) },
        rooms: { listFor: async () => [], listByIds: async () => [] },
        agent: {
          providers: new ProviderStore(new MemoryStore(), { secretKey: "test-secret" }),
          state: new MemoryStore(),
          roomTypes: { typesFor: async () => new Map() },
          threads: { thread: async () => [] },
        },
      },
    });
    const headers = { "x-user-id": "user-1", "x-auth-token": "good" };
    const config = await app.inject({ url: "/rc-search/api/agent/config", headers });
    expect(config.statusCode).toBe(200);
    expect(config.json()).toEqual({ enabled: false });
    const run = await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers,
      payload: { question: "x" },
    });
    expect(run.statusCode, "the role registers the route, the switch decides the answer").toBe(404);
    await app.close();
  });
});

describe("trustProxy (K-016: address behind the proxy)", () => {
  // The limit of the anchor report hangs on `request.ip`. Without trustProxy that
  // is the connection address; behind a reverse proxy that would be the proxy
  // address for everybody and the limit a shared bucket.
  const auth = new AuthService({
    rcApiUrl: "http://rc.invalid",
    subscriptions: { roomsFor: async () => new Set() },
    cacheSeconds: 0,
    fetchImpl: async () => ({ status: 401, json: async () => ({ success: false }) }),
  });

  const clientConfig = {
    displayMode: "home",
    enterBehavior: "button",
    shortcut: "Strg+Umschalt+F",
    language: "de",
    filters: {
      rooms: true,
      authors: true,
      time: true,
      attachments: true,
      threads: true,
      sort: true,
      defaultSort: "newest",
      agePresets: [7, 30, 365],
      order: ["rooms", "authors"],
    },
    facets: true,
    suggestions: true,
  };

  function build(trustProxy?: string) {
    const current = loadSettings(
      { RCSEARCH_BASE_PATH: "/rc-search", ...(trustProxy !== undefined ? { RCSEARCH_TRUST_PROXY: trustProxy } : {}) },
      new MemoryStore(),
    );
    return buildServer({
      settings: current,
      probes: { openSearch: async () => true, mongo: async () => true },
      api: { auth, search: { search: async () => ({ body: {} }) } },
      client: { state: new MemoryStore(), config: () => clientConfig },
    });
  }

  const anchor = (app: ReturnType<typeof buildServer>, forwarded: string) =>
    app.inject({
      method: "POST",
      url: "/rc-search/api/client/anchor",
      headers: { "x-forwarded-for": forwarded },
      payload: { anchorFound: true, mode: "home" },
    });

  it("without trustProxy the connection counts: changing headers share one quota", async () => {
    const app = build();
    for (let index = 0; index < 10; index += 1) {
      expect((await anchor(app, "203.0.113.10")).statusCode).toBe(200);
    }
    // A second claimed address does not help: the service does not believe the
    // header as long as no proxy is registered.
    expect((await anchor(app, "203.0.113.11")).statusCode).toBe(429);
    await app.close();
  });

  it("every accepted value also starts", async () => {
    // The administration checks with `validateSetting`, the start with
    // `proxy-addr`. Both must accept the same set, otherwise an operator stores a
    // value at which the service does not come up on the next restart.
    for (const value of ["loopback", "127.0.0.1", "::1", "10.0.0.0/8", "2001:db8::/32", "::1\tabc"]) {
      const app = build(value);
      expect(app, value).toBeDefined();
      await app.close();
    }
  });

  it("with a registered proxy the address appended by the proxy applies", async () => {
    // With `trustProxy: true` Fastify takes the LEFT-MOST entry — the client may
    // have set that itself. Hence an address list: what is read is the entry the
    // proxy appended (on the right, behind the proxy).
    const app = build("loopback");
    for (let index = 0; index < 10; index += 1) {
      expect((await anchor(app, `9.9.9.${index}, 203.0.113.10`)).statusCode).toBe(200);
    }
    expect((await anchor(app, "9.9.9.99, 203.0.113.10")).statusCode).toBe(429);
    // The other person behind the same proxy is not affected.
    expect((await anchor(app, "203.0.113.11")).statusCode).toBe(200);
    await app.close();
  });
});

describe("listenTarget (K-016 L1)", () => {
  it("takes address and port from the settings", () => {
    const settings = loadSettings({ RCSEARCH_HOST: "0.0.0.0", RCSEARCH_PORT: "1234" }, new MemoryStore());
    expect(listenTarget(settings)).toEqual({ port: 1234, host: "0.0.0.0" });
  });

  it("stays on the local loopback without a setting", () => {
    const settings = loadSettings({}, new MemoryStore());
    expect(listenTarget(settings).host).toBe("127.0.0.1");
  });
});

describe("access log (K-016 L6)", () => {
  it("without consent the search term and the person names are replaced", () => {
    // authors stands in the address as a filter; with privacy.logQueries=false
    // the log must carry neither the term nor the names.
    expect(redactUrl("/rc-search/api/search?q=invoice&authors=anna&rooms=r1", false)).toBe(
      "/rc-search/api/search?q=***&authors=***&rooms=r1",
    );
  });

  it("the suggestions carry no term and no name either", () => {
    expect(redactUrl("/rc-search/api/search/suggest?q=re&authors=anna", false)).toBe(
      "/rc-search/api/search/suggest?q=***&authors=***",
    );
  });

  it("with consent the address stays complete", () => {
    const url = "/rc-search/api/search?q=invoice&authors=anna";
    expect(redactUrl(url, true)).toBe(url);
  });

  it("an unparseable address does not reveal the search term", () => {
    // A broken target (for instance "http://[::1?q=secret") throws in new URL();
    // the raw address must then not fall back into the log.
    const redacted = redactUrl("http://[::1?q=secret&authors=anna", false);
    expect(redacted).not.toContain("secret");
    expect(redacted).not.toContain("anna");
  });

  it("keeps the path of a protocol-relative address", () => {
    // "//path" would become the host when resolved against a base address and
    // the path would disappear; the log line would then name "GET /" (finding 3).
    expect(redactUrl("//broken?q=SECRET&authors=anna", false)).toBe("//broken?q=***&authors=***");
  });

  it("keeps only the path of an absolute address", () => {
    // The host part comes from the caller; if it stood in the log, anybody could
    // write a foreign name into it (security, round 2).
    expect(redactUrl("http://searchservice.invalid/api/search?q=SECRET", false)).toBe("/api/search?q=***");
  });

  it("leaves out a fragment behind the hash completely", () => {
    // The browser never sends it, a hand-built client can send it. If it stood in
    // the log, "?q=…" could be read past it.
    expect(redactUrl("/api/search#q=SECRET", false)).toBe("/api/search");
    expect(redactUrl("/api/search?rooms=r1#q=SECRET", false)).toBe("/api/search?rooms=r1");
  });

  it("also replaces values under a differently spelled name", () => {
    // What the search needs harmlessly is allowed; everything else is replaced.
    // A typo like "author=" or "Q=" would otherwise carry a name into the log.
    expect(redactUrl("/api/search?Q=SECRET&author=anna&x=1&rooms=r1", false)).toBe(
      "/api/search?Q=***&author=***&x=***&rooms=r1",
    );
    for (const kept of ["rooms=r1", "after=2024-01-01", "before=2024-02-01", "has=file", "threads=true", "sort=newest", "size=25", "limit=5"]) {
      const name = kept.split("=")[0] as string;
      expect(redactUrl(`/api/search?${kept}`, false)).toBe(`/api/search?${kept}`);
      expect(name.length).toBeGreaterThan(0);
    }
  });
});

describe("error details towards the outside (K-016, carried over from K-009/K-014)", () => {
  it("a marker reaches the interface even when the text is replaced (K-100)", async () => {
    const app = buildServer({
      settings,
      probes: { openSearch: async () => true, mongo: async () => true },
    });
    app.get("/building", async () => {
      throw new HttpError(503, "internal detail about the index", "index_building");
    });
    const response = await app.inject({ url: "/building" });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      statusCode: 503,
      error: "Server error",
      message: "The request failed.",
      code: "index_building",
    });
    expect(response.body).not.toContain("internal detail");
    await app.close();
  });

  it("an unhandled error is answered with a fixed text", async () => {
    const app = buildServer({
      settings,
      probes: { openSearch: async () => true, mongo: async () => true },
    });
    app.get("/boom", async () => {
      // A driver or file system error carries its own `code` (errno, `ERR_*`):
      // that is operational internals like the message and must not go along
      // (K-100).
      const error = new Error("ECONNREFUSED 10.1.2.3:54321 — internal path /srv/secret");
      (error as unknown as { code: string }).code = "ECONNREFUSED";
      throw error;
    });
    const response = await app.inject({ url: "/boom" });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      statusCode: 500,
      error: "Server error",
      message: "The request failed.",
      code: "internal_error",
    });
    expect(response.body).not.toContain("10.1.2.3");
    expect(response.body).not.toContain("secret");
    expect(response.body).not.toContain("ECONNREFUSED");
    await app.close();
  });
});

/** Collects log lines in memory so that a test can read them. */
function memoryLog(): { lines: string[]; stream: Writable } {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, done) {
      lines.push(String(chunk));
      done();
    },
  });
  return { lines, stream };
}

describe("log: unknown typo tolerance (K-046)", () => {
  it("an unknown value is reported at start and switches the fuzziness off", async () => {
    // The value must not hold up the service (card: no error, a warning).
    const current = loadSettings(
      { RCSEARCH_BASE_PATH: "/rc-search", RCSEARCH_SEARCH_TYPO_TOLERANCE: "3" },
      new MemoryStore(),
    );
    const { lines, stream } = memoryLog();
    const app = buildServer({
      settings: current,
      probes: { openSearch: async () => true, mongo: async () => true },
      logger: true,
      logStream: stream,
    });
    await app.close();
    await new Promise((resolve) => setImmediate(resolve));
    const log = lines.join("");
    expect(log).toContain("search.typoTolerance");
    expect(log).toContain("AUTO, OFF, 1 and 2");
  });

  it("with AUTO the start stays silent", async () => {
    const current = loadSettings(
      { RCSEARCH_BASE_PATH: "/rc-search", RCSEARCH_SEARCH_TYPO_TOLERANCE: "AUTO" },
      new MemoryStore(),
    );
    const { lines, stream } = memoryLog();
    const app = buildServer({
      settings: current,
      probes: { openSearch: async () => true, mongo: async () => true },
      logger: true,
      logStream: stream,
    });
    await app.close();
    await new Promise((resolve) => setImmediate(resolve));
    expect(lines.join("")).not.toContain("search.typoTolerance");
  });
});

function adminOptions(store: MemoryStore) {
  return {
    env: {},
    store,
    state: new MemoryStore(),
    providers: { list: () => [], save: () => undefined, remove: () => undefined } as never,
  };
}

describe("log: consent per request (cold review F2)", () => {
  it("reads privacy.logQueries per request from the store, not once at start", () => {
    // A withdrawn consent must take effect immediately; otherwise the service
    // keeps logging terms until somebody restarts it.
    const store = new MemoryStore();
    const admin = adminOptions(store);
    expect(readLogQueries(admin, false)).toBe(false);
    store.set("privacy.logQueries", "true");
    expect(readLogQueries(admin, false)).toBe(true);
    store.set("privacy.logQueries", "false");
    expect(readLogQueries(admin, false)).toBe(false);
  });

  it("without an administration the value from the start applies", () => {
    expect(readLogQueries(undefined, true)).toBe(true);
    expect(readLogQueries(undefined, false)).toBe(false);
  });

  it("an unreadable store switches logging off, not on", () => {
    // Privacy switch: in the error case "do not log" is the safe direction.
    // Before, the value fell back to the state at start — if consent had been
    // given there, logging continued.
    const kaputt: MemoryStore = new MemoryStore();
    for (const name of ["get", "list"] as const) {
      Object.defineProperty(kaputt, name, {
        value: () => {
          throw new Error("store not readable");
        },
      });
    }
    expect(readLogQueries(adminOptions(kaputt), true)).toBe(false);
  });

  it("reads only the one key: a foreign stored value does not disturb it", () => {
    // loadSettings would throw here (unknown stored key) and compute scrypt for
    // stored secrets on every call. The switch is read per log line and must not
    // cost either.
    const store = new MemoryStore();
    store.set("privacy.logQueries", "true");
    store.set("server.doesNotExist", "x");
    expect(readLogQueries(adminOptions(store), false)).toBe(true);
  });
});

describe("log: 404 line (cold review F1)", () => {
  it("an unknown path logs neither the search term nor the person names", async () => {
    // Fastify's default 404 writes the raw address into the log, past the
    // serializer. A typo in the address would otherwise be exactly the line that
    // still captures term and names.
    const { lines, stream } = memoryLog();
    const app = buildServer({
      settings,
      probes: { openSearch: async () => true, mongo: async () => true },
      logger: true,
      logStream: stream,
    });
    const response = await app.inject({ url: "/rc-search/api/searc?q=invoice&authors=anna" });
    expect(response.statusCode).toBe(404);
    await app.close();
    await new Promise((resolve) => setImmediate(resolve));
    const log = lines.join("");
    expect(log).toContain("not found");
    expect(log).not.toContain("invoice");
    expect(log).not.toContain("anna");
    expect(response.body).not.toContain("invoice");
  });

  it("with consent the address stands in the log unchanged", async () => {
    const { lines, stream } = memoryLog();
    const current = loadSettings(
      { RCSEARCH_BASE_PATH: "/rc-search", RCSEARCH_PRIVACY_LOG_QUERIES: "true" },
      new MemoryStore(),
    );
    const app = buildServer({
      settings: current,
      probes: { openSearch: async () => true, mongo: async () => true },
      logger: true,
      logStream: stream,
    });
    await app.inject({ url: "/rc-search/api/searc?q=invoice&authors=anna" });
    await app.close();
    await new Promise((resolve) => setImmediate(resolve));
    expect(lines.join("")).toContain("q=invoice&authors=anna");
  });
});

describe("frame-ancestors: setting through to header (cold review F7)", () => {
  it("a configured origin appears in the policy of the page", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rcsearch-csp-"));
    await mkdir(join(dir, "app"), { recursive: true });
    await writeFile(join(dir, "app", "index.html"), "<!doctype html><title>App</title>");
    const current = loadSettings(
      { RCSEARCH_BASE_PATH: "/rc-search", RCSEARCH_FRAME_ANCESTORS: "https://chat.example.org" },
      new MemoryStore(),
    );
    const app = buildServer({
      settings: current,
      probes: { openSearch: async () => true, mongo: async () => true },
      web: { distDir: dir },
    });
    const response = await app.inject({ url: "/rc-search/app/" });
    expect(response.headers["content-security-policy"]).toContain(
      "frame-ancestors 'self' https://chat.example.org",
    );
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
});

describe("session token for the person suggestions (K-012)", () => {
  // The frame gets its own short-lived session token (`rcs1.…`) from the loader
  // and sends it to all endpoints. Every route accepts it — only the person
  // suggestions did not: they hung on the plain Rocket.Chat way and answered 401
  // "invalid or expired". Consequence: the suggestion list of the person chip
  // stayed empty in the overlay and in the main area (measured 2026-12-03), while
  // the searches of the same page delivered 200.
  const auth = new AuthService({
    rcApiUrl: "http://rc.invalid",
    subscriptions: { roomsFor: async () => new Set() },
    cacheSeconds: 0,
    // Only the real Rocket.Chat token is valid here; the own session token
    // (`rcs1.…`) is unknown to Rocket.Chat and answered 401. Exactly that is
    // what the finding hung on: the route asked Rocket.Chat instead of the
    // facade.
    fetchImpl: async (_url: string, init?: { headers?: Record<string, string> }) => {
      const token = init?.headers?.["X-Auth-Token"];
      if (token !== "good") return { status: 401, json: async () => ({ success: false }) };
      return { status: 200, json: async () => ({ success: true, _id: "user-1", username: "mira", roles: ["user"] }) };
    },
  });

  function build() {
    const current = loadSettings({ RCSEARCH_BASE_PATH: "/rc-search", RCSEARCH_ROLES: "api" }, new MemoryStore());
    return buildServer({
      settings: current,
      probes: { openSearch: async () => true, mongo: async () => true },
      api: {
        auth,
        search: { search: async () => ({ body: {} }) },
        rooms: { listFor: async () => [], listByIds: async () => [] },
        users: { suggest: async () => [{ username: "mira", name: "Mira", sharedRooms: 1 }] },
      },
    });
  }

  it("accepts the session token from POST /api/session", async () => {
    const app = build();
    const session = await app.inject({
      method: "POST",
      url: "/rc-search/api/session",
      headers: { "x-user-id": "user-1", "x-auth-token": "good" },
    });
    expect(session.statusCode).toBe(200);
    const token = (session.json() as { token: string }).token;
    expect(token.startsWith("rcs1."), "the exchange delivers the own token").toBe(true);

    const suggest = await app.inject({ method: "POST",
      url: "/rc-search/api/users/suggest",
      payload: { "q": "mi" },
      headers: { "x-user-id": "user-1", "x-auth-token": token },
    });
    expect(suggest.statusCode, "the person suggestions accept the same token as the search").toBe(200);
    expect((suggest.json() as { users: unknown[] }).users).toHaveLength(1);
    await app.close();
  });

  it("still accepts the Rocket.Chat token as well", async () => {
    const app = build();
    const suggest = await app.inject({ method: "POST",
      url: "/rc-search/api/users/suggest",
      payload: { "q": "mi" },
      headers: { "x-user-id": "user-1", "x-auth-token": "good" },
    });
    expect(suggest.statusCode).toBe(200);
    await app.close();
  });
});

/**
 * Wiring of the display name (K-044).
 *
 * The sources and `performSearch` are checked individually; what stands here is
 * the one path no individual check covers: `api.names` from the server options
 * must take effect through the search route into hit and facet. Without this
 * check, a forgotten pass-through would only show up in the browser.
 */
describe("display name from the server options (K-044)", () => {
  const authFetch = async () => ({
    status: 200,
    json: async () => ({ success: true, _id: "user-1", username: "mira", roles: ["user"] }),
  });

  function build(names: { useRealName: () => Promise<boolean> }) {
    const auth = new AuthService({
      rcApiUrl: "http://rc.invalid",
      subscriptions: { roomsFor: async () => new Set(["room-a"]) },
      cacheSeconds: 0,
      fetchImpl: authFetch,
    });
    const answer = {
      hits: {
        total: { value: 1 },
        hits: [
          {
            _id: "m1",
            _score: 1,
            sort: ["2026-11-01T10:00:00.000Z", "x"],
            _source: { id: "m1", rid: "room-a", msg: "invoice", u_username: "mira", u_name: "Mira Sample" },
          },
        ],
      },
      aggregations: {
        authors: { buckets: [{ key: "mira", doc_count: 2, label: { hits: { hits: [{ _source: { u_name: "Mira Sample" } }] } } }] },
      },
    };
    return buildServer({
      settings,
      probes: { openSearch: async () => true, mongo: async () => true },
      api: { auth, search: { search: async () => ({ body: answer }) }, names },
    });
  }

  async function answer(names: { useRealName: () => Promise<boolean> }) {
    const app = build(names);
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/search",
      payload: { "q": "invoice" },
      headers: { "x-user-id": "user-1", "x-auth-token": "good" },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { hits: Array<{ author: { name?: string } }>; facets: { authors: Array<{ name?: string }> } };
    await app.close();
    return { hit: body.hits[0]?.author.name, facet: body.facets.authors[0]?.name };
  }

  it("with the setting switched on the display name stands in hit and facet", async () => {
    expect(await answer({ useRealName: async () => true })).toEqual({ hit: "Mira Sample", facet: "Mira Sample" });
  });

  it("with the setting switched off the user name stands in hit and facet", async () => {
    expect(await answer({ useRealName: async () => false })).toEqual({ hit: "mira", facet: "mira" });
  });
});
