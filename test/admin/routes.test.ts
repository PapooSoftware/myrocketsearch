// SPDX-License-Identifier: AGPL-3.0-only

import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { AuthService, type FetchLike } from "../../src/auth/user.ts";
import { HttpError } from "../../src/http/errors.ts";
import { MemoryStore } from "../../src/config/store.ts";
import { encryptSecret } from "../../src/config/secrets.ts";
import { SETTINGS_BY_KEY } from "../../src/config/schema.ts";
import { ProviderStore } from "../../src/admin/providers.ts";
import type { ProviderConnection, TestProfileResult } from "../../src/agent/provider.ts";
import { METRICS_RATE_MAX, registerAdminRoutes } from "../../src/admin/routes.ts";
import type { AdminBaseStatus, ReindexController } from "../../src/admin/types.ts";
import { VERSION } from "../../src/version.ts";

const fetchImpl: FetchLike = async (_url, init) => {
  const token = (init?.headers ?? {})["X-Auth-Token"];
  if (token === "admin") {
    return { status: 200, json: async () => ({ success: true, _id: "u-admin", username: "admin", roles: ["admin", "user"] }) };
  }
  if (token === "user") {
    return { status: 200, json: async () => ({ success: true, _id: "u-user", username: "user", roles: ["user"] }) };
  }
  return { status: 401, json: async () => ({ success: false }) };
};

/** The agent's default text comes from the schema, not from the test. */
const standardPrompt = String(SETTINGS_BY_KEY.get("agent.systemPrompt")?.fallback ?? "");

const baseStatus: AdminBaseStatus = {
  alias: "rcsearch-messages",
  index: "rcsearch-messages-v3",
  language: { configured: "de", built: "de" },
  documents: 256680,
  mongo: { expectedDocuments: 256680, rooms: 228 },
  stream: { resumeToken: true, lastEventAt: "2026-12-01T09:00:00.000Z", lagSeconds: 12, backlog: 0 },
  lastReconcile: { at: null, reports: null, error: null },
  build: null,
};

function headers(who: "admin" | "user" | "none"): Record<string, string> {
  return who === "none" ? {} : { "x-user-id": `u-${who}`, "x-auth-token": who };
}

function build(
  options: {
    env?: NodeJS.ProcessEnv;
    reindex?: ReindexController;
    testProvider?: (connection: ProviderConnection) => Promise<TestProfileResult>;
    /** false lets the service run without RCSEARCH_SECRET_KEY. */
    withSecretKey?: boolean;
  } = {},
) {
  const store = new MemoryStore();
  const state = new MemoryStore();
  const secretKey = options.withSecretKey === false ? undefined : "test-secret";
  const providers = new ProviderStore(state, secretKey ? { secretKey } : {});
  const app = Fastify();
  registerAdminRoutes(app, {
    basePath: "/rc-search",
    auth: new AuthService({
      rcApiUrl: "http://rc.invalid",
      subscriptions: { roomsFor: async () => new Set() },
      cacheSeconds: 0,
      fetchImpl,
    }),
    adminRoles: ["admin"],
    env: options.env ?? {},
    store,
    state,
    ...(secretKey ? { secretKey } : {}),
    providers,
    status: async () => baseStatus,
    ...(options.reindex ? { reindex: options.reindex } : {}),
    ...(options.testProvider ? { testProvider: options.testProvider } : {}),
  });
  return { app, store, state, providers };
}

describe("Administration: settings", () => {
  it("without sign-in the route answers 401", async () => {
    const { app } = build();
    expect((await app.inject({ url: "/rc-search/api/admin/settings" })).statusCode).toBe(401);
    await app.close();
  });

  it("without the admin role the route answers 403", async () => {
    const { app } = build();
    const response = await app.inject({ url: "/rc-search/api/admin/settings", headers: headers("user") });
    expect(response.statusCode).toBe(403);
    await app.close();
  });

  it("GET returns schema, sections and masked secrets", async () => {
    const { app } = build();
    const response = await app.inject({ url: "/rc-search/api/admin/settings", headers: headers("admin") });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { sections: string[]; items: Array<Record<string, unknown>> };
    expect(body.sections).toContain("general");
    expect(body.sections).toContain("privacy");
    const displayMode = body.items.find((item) => item.key === "ui.displayMode");
    expect(displayMode).toMatchObject({
      value: "home",
      locked: false,
      section: "general",
      // Enumerations carry only the stored short form; the word for it stands in
      // web/i18n (K-101a).
      options: [{ value: "home" }, { value: "overlay" }, { value: "standalone" }],
    });
    const password = body.items.find((item) => item.key === "opensearch.password");
    expect(password?.value).toBe("");
    expect(password?.secretSet).toBe(false);
    await app.close();
  });

  it("names the reason for the rejection as a code", async () => {
    // Four cases, four codes: the interface shows the sentence for each.
    const { app } = build();
    const put = async (values: Record<string, unknown>) => {
      const response = await app.inject({
        method: "PUT",
        url: "/rc-search/api/admin/settings",
        headers: headers("admin"),
        payload: { values },
      });
      return { status: response.statusCode, body: response.json() as { code?: string } };
    };
    // A setting that does not exist.
    const unknown = await put({ "does.notExist": "1" });
    expect(unknown.status, "unknown key").toBe(400);
    expect(unknown.body.code).toBe("unknown_setting");
    // A value the setting does not accept.
    const invalid = await put({ "search.pageSize": "many" });
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe("invalid_setting_value");
    // The binding to the infrastructure cannot be changed here.
    const infra = await put({ "mongo.url": "mongodb://127.0.0.1:27017/?directConnection=true" });
    expect(infra.status).toBe(400);
    expect(infra.body.code).toBe("settings_read_only");
    await app.close();
  });

  it("confirms a change the schema knows", async () => {
    const { app } = build();
    const response = await app.inject({
      method: "PUT",
      url: "/rc-search/api/admin/settings",
      headers: headers("admin"),
      payload: { values: { "search.pageSize": "30" } },
    });
    expect(response.statusCode).toBe(200);
    await app.close();
  });

  it("an environment variable locks the value and a PUT is rejected", async () => {
    const { app, store } = build({ env: { RCSEARCH_UI_DISPLAY_MODE: "home" } });
    const get = await app.inject({ url: "/rc-search/api/admin/settings", headers: headers("admin") });
    const item = (get.json() as { items: Array<Record<string, unknown>> }).items.find((entry) => entry.key === "ui.displayMode");
    expect(item).toMatchObject({ value: "home", locked: true });

    const put = await app.inject({
      method: "PUT",
      url: "/rc-search/api/admin/settings",
      headers: headers("admin"),
      payload: { values: { "ui.displayMode": "overlay" } },
    });
    expect(put.statusCode).toBe(409);
    expect(store.get("ui.displayMode")).toBeUndefined();
    await app.close();
  });

  it("PUT writes several values and returns the new view", async () => {
    const { app, store } = build();
    const response = await app.inject({
      method: "PUT",
      url: "/rc-search/api/admin/settings",
      headers: headers("admin"),
      payload: { values: { "ui.displayMode": "home", "filters.rooms": "false" } },
    });
    expect(response.statusCode).toBe(200);
    expect(store.get("ui.displayMode")).toBe("home");
    expect(store.get("filters.rooms")).toBe("false");
    const item = (response.json() as { items: Array<Record<string, unknown>> }).items.find((entry) => entry.key === "ui.displayMode");
    expect(item?.value).toBe("home");
    await app.close();
  });

  it("a multiline field reports itself as such, and null resets it to the default (K-034)", async () => {
    const { app, store } = build();
    const before = (await app.inject({ url: "/rc-search/api/admin/settings", headers: headers("admin") })).json() as {
      items: Array<Record<string, unknown>>;
    };
    const prompt = before.items.find((entry) => entry.key === "agent.systemPrompt");
    // The admin area renders a text field from this indication.
    expect(prompt?.multiline).toBe(true);
    expect(before.items.find((entry) => entry.key === "agent.maxSteps")?.multiline).toBeUndefined();

    const written = await app.inject({
      method: "PUT",
      url: "/rc-search/api/admin/settings",
      headers: headers("admin"),
      payload: { values: { "agent.systemPrompt": "Line one\nLine two" } },
    });
    expect(written.statusCode).toBe(200);
    expect(store.get("agent.systemPrompt")).toBe("Line one\nLine two");

    // The contract of the provider profiles holds here too: null means default.
    const reset = await app.inject({
      method: "PUT",
      url: "/rc-search/api/admin/settings",
      headers: headers("admin"),
      payload: { values: { "agent.systemPrompt": null } },
    });
    expect(reset.statusCode).toBe(200);
    expect(store.get("agent.systemPrompt"), "the stored value is gone").toBeUndefined();
    const after = (reset.json() as { items: Array<Record<string, unknown>> }).items.find(
      (entry) => entry.key === "agent.systemPrompt",
    );
    expect(String(after?.value), "the view shows the default text again").toBe(standardPrompt);
    await app.close();
  });

  it("null on a secret is rejected instead of deleting it silently", async () => {
    const { app, store } = build();
    const response = await app.inject({
      method: "PUT",
      url: "/rc-search/api/admin/settings",
      headers: headers("admin"),
      payload: { values: { "opensearch.password": null } },
    });
    expect(response.statusCode).toBe(400);
    expect(store.get("opensearch.password")).toBeUndefined();
    await app.close();
  });

  it("an empty text in a multiline field also sets the default (K-034)", async () => {
    // An old caller (or a state before this change) sends empty text instead of
    // null. An empty system prompt would not be a valid state.
    const { app, store } = build();
    store.set("agent.systemPrompt", "own text");
    const response = await app.inject({
      method: "PUT",
      url: "/rc-search/api/admin/settings",
      headers: headers("admin"),
      payload: { values: { "agent.systemPrompt": "" } },
    });
    expect(response.statusCode).toBe(200);
    expect(store.get("agent.systemPrompt"), "the stored value is gone").toBeUndefined();
    const item = (response.json() as { items: Array<Record<string, unknown>> }).items.find(
      (entry) => entry.key === "agent.systemPrompt",
    );
    expect(String(item?.value)).toBe(standardPrompt);
    await app.close();
  });

  it("null on a locked key is rejected and deletes nothing", async () => {
    // The lock stands before the null branch; without this test the promise hangs
    // on the line order in applySettings.
    const { app, store } = build({ env: { RCSEARCH_UI_DISPLAY_MODE: "home" } });
    store.set("ui.displayMode", "overlay");
    const response = await app.inject({
      method: "PUT",
      url: "/rc-search/api/admin/settings",
      headers: headers("admin"),
      payload: { values: { "ui.displayMode": null } },
    });
    expect(response.statusCode).toBe(409);
    expect(store.get("ui.displayMode"), "the stored value stays").toBe("overlay");
    await app.close();
  });

  it("a null in a request with an invalid value deletes nothing", async () => {
    // All or nothing: check first, then write.
    const { app, store } = build();
    store.set("agent.systemPrompt", "stored text");
    const response = await app.inject({
      method: "PUT",
      url: "/rc-search/api/admin/settings",
      headers: headers("admin"),
      payload: { values: { "agent.systemPrompt": null, "agent.maxSteps": "-1" } },
    });
    expect(response.statusCode).toBe(400);
    expect(store.get("agent.systemPrompt"), "nothing deleted").toBe("stored text");
    await app.close();
  });

  it("a PUT without the admin role is rejected", async () => {
    const { app, store } = build();
    const response = await app.inject({
      method: "PUT",
      url: "/rc-search/api/admin/settings",
      headers: headers("user"),
      payload: { values: { "ui.language": "en" } },
    });
    expect(response.statusCode).toBe(403);
    expect(store.get("ui.language")).toBeUndefined();
    await app.close();
  });

  it("an invalid value leaves all others unwritten", async () => {
    const { app, store } = build();
    const response = await app.inject({
      method: "PUT",
      url: "/rc-search/api/admin/settings",
      headers: headers("admin"),
      payload: { values: { "ui.language": "en", "agent.maxSteps": "-1" } },
    });
    expect(response.statusCode).toBe(400);
    expect(store.get("ui.language")).toBeUndefined();
    await app.close();
  });

  it("accepts numbers and booleans as numbers and booleans", async () => {
    // K-012: the admin area sends what the form has. A number field returns a
    // number, a switch a boolean — demanding text for it was a trap for every
    // new caller.
    const { app, store } = build();
    const response = await app.inject({
      method: "PUT",
      url: "/rc-search/api/admin/settings",
      headers: headers("admin"),
      payload: { values: { "search.pageSize": 50, "filters.rooms": false, "agent.maxSteps": 3 } },
    });
    expect(response.statusCode).toBe(200);
    expect(store.get("search.pageSize")).toBe("50");
    expect(store.get("filters.rooms")).toBe("false");
    expect(store.get("agent.maxSteps")).toBe("3");
    // The answer stays text: the interface of another loop reads it that way.
    const item = (response.json() as { items: Array<Record<string, unknown>> }).items.find(
      (entry) => entry.key === "search.pageSize",
    );
    expect(item?.value).toBe("50");
    await app.close();
  });

  it("accepts a list as a field and writes it comma separated", async () => {
    const { app, store } = build();
    const response = await app.inject({
      method: "PUT",
      url: "/rc-search/api/admin/settings",
      headers: headers("admin"),
      payload: { values: { "filters.agePresets": [7, 30, 90], "index.roomTypes": ["c", "p"] } },
    });
    expect(response.statusCode).toBe(200);
    expect(store.get("filters.agePresets")).toBe("7,30,90");
    expect(store.get("index.roomTypes")).toBe("c,p");
    await app.close();
  });

  it("rejects a number where text is expected", async () => {
    const { app, store } = build();
    const response = await app.inject({
      method: "PUT",
      url: "/rc-search/api/admin/settings",
      headers: headers("admin"),
      payload: { values: { "ui.displayMode": 1 } },
    });
    expect(response.statusCode).toBe(400);
    expect(store.get("ui.displayMode")).toBeUndefined();
    await app.close();
  });

  it("an unknown key yields 400", async () => {
    const { app } = build();
    const response = await app.inject({
      method: "PUT",
      url: "/rc-search/api/admin/settings",
      headers: headers("admin"),
      payload: { values: { "ui.doesnotexist": "x" } },
    });
    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it("a key the schema retired is dropped, the rest is saved (2.0.0)", async () => {
    // A cached administration bundle may still submit privacy.auditRetentionDays
    // after the update. It must not take the whole request down with it: the key
    // is dropped exactly as it is dropped on load, and the neighbour is saved.
    const { app, store } = build();
    const response = await app.inject({
      method: "PUT",
      url: "/rc-search/api/admin/settings",
      headers: headers("admin"),
      payload: { values: { "privacy.auditRetentionDays": "30", "ui.displayMode": "overlay" } },
    });
    expect(response.statusCode).toBe(200);
    expect(store.get("ui.displayMode")).toBe("overlay");
    expect(store.get("privacy.auditRetentionDays")).toBeUndefined();
    await app.close();
  });

  it("a pure validation error stays 400 even when another setting is locked by the environment", async () => {
    // The status follows the cause, not whether an environment variable is set
    // somewhere.
    const { app } = build({ env: { RCSEARCH_MONGO_URL: "mongodb://127.0.0.1:27017" } });
    const response = await app.inject({
      method: "PUT",
      url: "/rc-search/api/admin/settings",
      headers: headers("admin"),
      payload: { values: { "ui.language": "fr" } },
    });
    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it("GET /api/admin/me confirms the role light-weight", async () => {
    const { app } = build();
    const admin = await app.inject({ url: "/rc-search/api/admin/me", headers: headers("admin") });
    expect(admin.statusCode).toBe(200);
    expect(admin.json()).toEqual({ admin: true });
    // For a normal person the answer is "no", not an error (K-025 d): a 403
    // appears in the browser as a red console entry, and the page only asks
    // whether the admin area should be visible.
    const user = await app.inject({ url: "/rc-search/api/admin/me", headers: headers("user") });
    expect(user.statusCode).toBe(200);
    expect(user.json()).toEqual({ admin: false });
    // Without sign-in it stays 401 — the route reveals nothing without a person.
    const anonym = await app.inject({ url: "/rc-search/api/admin/me" });
    expect(anonym.statusCode).toBe(401);
    await app.close();
  });
});

describe("Administration: status and metrics", () => {
  it("GET status adds the anchor report and the reindex state", async () => {
    const { app, state } = build();
    state.set("client.anchor", JSON.stringify({ anchorFound: true, mode: "overlay", seenAt: "2026-12-01T09:10:00.000Z" }));
    const response = await app.inject({ url: "/rc-search/api/admin/status", headers: headers("admin") });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.index).toBe("rcsearch-messages-v3");
    // K-096: the card asks for the chosen language in the index status; the
    // built profile answers whether a rebuild is due.
    expect(body.language).toEqual({ configured: "de", built: "de" });
    expect(body.client).toMatchObject({ anchorFound: true, mode: "overlay" });
    // The status card of the admin area names the version of the service (K-097).
    expect(body.version).toBe(VERSION);
    await app.close();
  });

  it("metrics returns Prometheus text without person-related data", async () => {
    const { app, store } = build();
    store.set("metrics.token", encryptSecret(TOKEN, "test-secret"));
    const response = await app.inject({
      url: "/rc-search/metrics",
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/plain");
    expect(response.body).toContain("rcsearch_documents 256680");
    expect(response.body).toContain("rcsearch_index_present 1");
    // The endpoint may not carry a name.
    expect(response.body).not.toContain("admin");
    expect(response.body).not.toContain("username");
    await app.close();
  });
});

/** A token at the minimum length (K-028); the service rejects shorter ones. */
const TOKEN = "mrs-metrics-token-0123456789abcdef";

describe("Administration: metrics protected (K-028)", () => {
  /** Stores a token the way the admin area writes it: encrypted. */
  function seedToken(store: MemoryStore, token: string): void {
    store.set("metrics.token", encryptSecret(token, "test-secret"));
  }

  it("reads the setting and the environment variable the schema names", async () => {
    // A renaming in the schema must not lock operation out silently: the route
    // has to read exactly the key and the variable from src/config/schema.ts.
    const spec = SETTINGS_BY_KEY.get("metrics.token");
    expect(spec?.kind, "metrics.token is a secret").toBe("secret");
    const viaEnv = build({ env: { [spec!.env]: `${TOKEN}-schema` } });
    const fromEnv = await viaEnv.app.inject({
      url: "/rc-search/metrics",
      headers: { authorization: `Bearer ${TOKEN}-schema` },
    });
    expect(fromEnv.statusCode, `environment variable ${spec!.env}`).toBe(200);
    await viaEnv.app.close();

    const viaStore = build();
    viaStore.store.set(spec!.key, encryptSecret(`${TOKEN}-store`, "test-secret"));
    const fromStore = await viaStore.app.inject({
      url: "/rc-search/metrics",
      headers: { authorization: `Bearer ${TOKEN}-store` },
    });
    expect(fromStore.statusCode, `key ${spec!.key}`).toBe(200);
    await viaStore.app.close();
  });

  it("without sign-in and without token the endpoint answers 404 without figures", async () => {
    const { app } = build();
    const response = await app.inject({ url: "/rc-search/metrics" });
    expect(response.statusCode).toBe(404);
    expect(response.body).not.toContain("rcsearch_");
    await app.close();
  });

  it("the 404 carries the same body as an unknown route", async () => {
    // Two different 404 bodies would be the hint that the path exists.
    const { app } = build();
    const response = await app.inject({ url: "/rc-search/metrics" });
    const unknown = await app.inject({ url: "/rc-search/does-not-exist" });
    const body = response.json() as Record<string, unknown>;
    expect(body).toEqual({
      statusCode: 404,
      error: "Not Found",
      message: "Route GET:/rc-search/metrics not found",
    });
    // The same shape as a really unknown route, except for the path in the text.
    // Deliberately without a marker (code): a field that only one of the two
    // answers carries would be the hint that the route exists.
    const other = unknown.json() as Record<string, unknown>;
    expect(Object.keys(body).sort(), "the same fields").toEqual(Object.keys(other).sort());
    expect("code" in body, "no marker in this shape").toBe(false);
    // The body carries no wording of its own: the message names the request and
    // nothing else, so it cannot hint that the route exists (K-028).
    expect(other.message).toBe("Route GET:/rc-search/does-not-exist not found");
    await app.close();
  });

  it("the rejected answer cannot be cached either", async () => {
    const { app } = build();
    const response = await app.inject({ url: "/rc-search/metrics" });
    expect(response.headers["cache-control"]).toBe("no-store");
    await app.close();
  });

  it("a wrong token yields 404", async () => {
    const { app, store } = build();
    seedToken(store, TOKEN);
    const response = await app.inject({
      url: "/rc-search/metrics",
      headers: { authorization: `Bearer ${TOKEN}-wrong` },
    });
    expect(response.statusCode).toBe(404);
    expect(response.body).not.toContain("rcsearch_");
    await app.close();
  });

  it("the token only counts as Bearer, not as a raw header value", async () => {
    const { app, store } = build();
    seedToken(store, TOKEN);
    for (const value of [TOKEN, `Token ${TOKEN}`, `Basic ${TOKEN}`]) {
      const response = await app.inject({ url: "/rc-search/metrics", headers: { authorization: value } });
      expect(response.statusCode, value).toBe(404);
    }
    await app.close();
  });

  it("with an admin session the endpoint answers 200, even without a stored token", async () => {
    const { app } = build();
    const response = await app.inject({ url: "/rc-search/metrics", headers: headers("admin") });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain("rcsearch_documents 256680");
    await app.close();
  });

  it("a session without the admin role yields 404", async () => {
    const { app } = build();
    const response = await app.inject({ url: "/rc-search/metrics", headers: headers("user") });
    expect(response.statusCode).toBe(404);
    expect(response.body).not.toContain("rcsearch_");
    await app.close();
  });

  it("a token from the environment variable counts without a stored value", async () => {
    const { app } = build({ env: { RCSEARCH_METRICS_TOKEN: `${TOKEN}-env` } });
    const response = await app.inject({
      url: "/rc-search/metrics",
      headers: { authorization: `Bearer ${TOKEN}-env` },
    });
    expect(response.statusCode).toBe(200);
    await app.close();
  });

  it("a replaced token counts immediately, the old one no longer", async () => {
    const { app, store } = build();
    seedToken(store, `${TOKEN}-old`);
    const first = await app.inject({ url: "/rc-search/metrics", headers: { authorization: `Bearer ${TOKEN}-old` } });
    expect(first.statusCode).toBe(200);

    seedToken(store, `${TOKEN}-new`);
    const old = await app.inject({ url: "/rc-search/metrics", headers: { authorization: `Bearer ${TOKEN}-old` } });
    expect(old.statusCode).toBe(404);
    const fresh = await app.inject({ url: "/rc-search/metrics", headers: { authorization: `Bearer ${TOKEN}-new` } });
    expect(fresh.statusCode).toBe(200);
    await app.close();
  });

  it("a stored token without RCSEARCH_SECRET_KEY yields 404 instead of a server error", async () => {
    const { app, store } = build({ withSecretKey: false });
    store.set("metrics.token", encryptSecret(TOKEN, "test-secret"));
    const response = await app.inject({
      url: "/rc-search/metrics",
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(response.statusCode).toBe(404);
    await app.close();
  });

  it("the answer cannot be cached", async () => {
    const { app, store } = build();
    seedToken(store, TOKEN);
    const response = await app.inject({
      url: "/rc-search/metrics",
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(response.headers["cache-control"]).toBe("no-store");
    await app.close();
  });

  it("after the budget per address the endpoint throttles", async () => {
    const { app, store } = build();
    seedToken(store, TOKEN);
    for (let index = 0; index < METRICS_RATE_MAX; index += 1) {
      const response = await app.inject({
        url: "/rc-search/metrics",
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(response.statusCode, `fetch ${index + 1}`).toBe(200);
    }
    const blocked = await app.inject({
      url: "/rc-search/metrics",
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(blocked.statusCode).toBe(429);
    await app.close();
  });

  it("anonymous requests stay 404 and do not use up the budget", async () => {
    const { app, store } = build();
    seedToken(store, TOKEN);
    for (let index = 0; index < METRICS_RATE_MAX + 1; index += 1) {
      const response = await app.inject({ url: "/rc-search/metrics" });
      expect(response.statusCode, `request ${index + 1}`).toBe(404);
    }
    const allowed = await app.inject({
      url: "/rc-search/metrics",
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(allowed.statusCode).toBe(200);
    await app.close();
  });

  it("two fetchers do not use the same budget", async () => {
    // Otherwise a second scraper or an administrator locks the other one out
    // as soon as both stand behind the same address (proxy without
    // server.trustProxy).
    const { app, store } = build();
    seedToken(store, TOKEN);
    for (let index = 0; index < METRICS_RATE_MAX; index += 1) {
      const response = await app.inject({
        url: "/rc-search/metrics",
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(response.statusCode, `fetch ${index + 1}`).toBe(200);
    }
    const sameToken = await app.inject({
      url: "/rc-search/metrics",
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(sameToken.statusCode, "the same fetcher is exhausted").toBe(429);

    const asAdmin = await app.inject({ url: "/rc-search/metrics", headers: headers("admin") });
    expect(asAdmin.statusCode, "the admin session has its own budget").toBe(200);
    await app.close();
  });

  it("a token in the address does not count", async () => {
    // Otherwise the value lands in the access log and in the history list.
    const { app, store } = build();
    seedToken(store, TOKEN);
    const response = await app.inject({ url: `/rc-search/metrics?token=${TOKEN}` });
    expect(response.statusCode).toBe(404);
    await app.close();
  });

  it("a wrong token next to an admin session yields 200", async () => {
    const { app, store } = build();
    seedToken(store, TOKEN);
    const response = await app.inject({
      url: "/rc-search/metrics",
      headers: { ...headers("admin"), authorization: `Bearer ${TOKEN}-wrong` },
    });
    expect(response.statusCode, "the session carries the proof").toBe(200);
    await app.close();
  });

  it("a token that is too short is rejected and does not open the endpoint", async () => {
    // A short token would be guessed in seconds; guesses are not throttled.
    const { app, store } = build();
    const put = await app.inject({
      method: "PUT",
      url: "/rc-search/api/admin/settings",
      headers: headers("admin"),
      payload: { values: { "metrics.token": "short" } },
    });
    expect(put.statusCode, "the admin area rejects a short token").toBe(400);

    // A short token stored by hand has no effect either.
    seedToken(store, "short");
    const response = await app.inject({
      url: "/rc-search/metrics",
      headers: { authorization: "Bearer short" },
    });
    expect(response.statusCode).toBe(404);
    await app.close();
  });
});

describe("Administration: rebuild", () => {
  function controller(): ReindexController {
    let running = false;
    return {
      state: () => ({ running, index: running ? "rcsearch-messages-v4" : undefined, indexed: running ? 10 : 0, total: 100 }),
      async start() {
        if (running) throw new HttpError(409, "A rebuild is already running.", "conflict");
        running = true;
        return { index: "rcsearch-messages-v4" };
      },
    };
  }

  it("POST reindex starts the run and the status reports progress", async () => {
    const reindex = controller();
    const { app } = build({ reindex });
    const started = await app.inject({ method: "POST", url: "/rc-search/api/admin/reindex", headers: headers("admin") });
    expect(started.statusCode).toBe(202);
    expect(started.json()).toEqual({ started: true, index: "rcsearch-messages-v4" });

    const status = await app.inject({ url: "/rc-search/api/admin/status", headers: headers("admin") });
    expect((status.json() as { reindex: { running: boolean; indexed: number } }).reindex).toMatchObject({
      running: true,
      indexed: 10,
      total: 100,
    });
    await app.close();
  });

  it("a second start during a run yields 409", async () => {
    const { app } = build({ reindex: controller() });
    await app.inject({ method: "POST", url: "/rc-search/api/admin/reindex", headers: headers("admin") });
    const second = await app.inject({ method: "POST", url: "/rc-search/api/admin/reindex", headers: headers("admin") });
    expect(second.statusCode).toBe(409);
    await app.close();
  });

  it("as a non-administrator the rebuild is locked", async () => {
    const { app } = build({ reindex: controller() });
    const response = await app.inject({ method: "POST", url: "/rc-search/api/admin/reindex", headers: headers("user") });
    expect(response.statusCode).toBe(403);
    await app.close();
  });
});

describe("Administration: provider profiles", () => {
  it("creates a profile with an encrypted key and never returns it in plain text", async () => {
    const { app, state } = build();
    const created = await app.inject({
      method: "POST",
      url: "/rc-search/api/admin/providers",
      headers: headers("admin"),
      payload: { id: "private", name: "PrivateBob", baseUrl: "https://llm.invalid/v1", model: "glm", apiKey: "sk-secret" },
    });
    expect(created.statusCode).toBe(201);
    const provider = (created.json() as { provider: Record<string, unknown> }).provider;
    expect(provider).toMatchObject({ id: "private", name: "PrivateBob", apiKeySet: true, external: false });
    expect(JSON.stringify(provider)).not.toContain("sk-secret");

    // The store only holds the ciphertext.
    const raw = state.get("providers.private") ?? "";
    expect(raw).not.toContain("sk-secret");
    expect(raw).toContain("v1:");

    const list = await app.inject({ url: "/rc-search/api/admin/providers", headers: headers("admin") });
    expect((list.json() as { providers: Array<Record<string, unknown>> }).providers[0]?.apiKeySet).toBe(true);
    await app.close();
  });

  it("an update without apiKey keeps the stored key", async () => {
    const { app } = build();
    await app.inject({
      method: "POST",
      url: "/rc-search/api/admin/providers",
      headers: headers("admin"),
      payload: { id: "p1", name: "One", apiKey: "sk-old" },
    });
    const updated = await app.inject({
      method: "PUT",
      url: "/rc-search/api/admin/providers/p1",
      headers: headers("admin"),
      payload: { name: "One new" },
    });
    expect(updated.statusCode).toBe(200);
    expect((updated.json() as { provider: Record<string, unknown> }).provider).toMatchObject({ name: "One new", apiKeySet: true });
    await app.close();
  });

  it("setting and deleting the default clears the default too", async () => {
    const { app } = build();
    await app.inject({ method: "POST", url: "/rc-search/api/admin/providers", headers: headers("admin"), payload: { id: "p1", name: "One" } });
    const setDefault = await app.inject({ method: "POST", url: "/rc-search/api/admin/providers/p1/default", headers: headers("admin") });
    expect(setDefault.statusCode).toBe(200);
    const removed = await app.inject({ method: "DELETE", url: "/rc-search/api/admin/providers/p1", headers: headers("admin") });
    expect(removed.statusCode).toBe(200);
    const list = await app.inject({ url: "/rc-search/api/admin/providers", headers: headers("admin") });
    expect(list.json()).toEqual({ providers: [], default: null });
    await app.close();
  });

  it("a partial update without name changes only the named field", async () => {
    const { app } = build();
    await app.inject({
      method: "POST",
      url: "/rc-search/api/admin/providers",
      headers: headers("admin"),
      payload: { id: "private", name: "PrivateBob", baseUrl: "https://llm.invalid/v1", model: "glm", maxTokens: 600 },
    });
    const updated = await app.inject({
      method: "PUT",
      url: "/rc-search/api/admin/providers/private",
      headers: headers("admin"),
      payload: { maxTokens: 4096 },
    });
    expect(updated.statusCode).toBe(200);
    expect((updated.json() as { provider: Record<string, unknown> }).provider).toMatchObject({
      id: "private",
      name: "PrivateBob",
      baseUrl: "https://llm.invalid/v1",
      maxTokens: 4096,
    });
    await app.close();
  });

  it("a body with __proto__ or constructor stays a 400 (parser poisoning protection)", async () => {    const { app } = build();
    const send = (body: string) =>
      app.inject({
        method: "POST",
        url: "/rc-search/api/admin/providers",
        headers: { ...headers("admin"), "content-type": "application/json" },
        payload: body,
      });
    // Both actions stand at "error" (Fastify's default). The admin area's own
    // parser must not soften them.
    expect((await send('{"id":"p1","name":"One","__proto__":{"admin":true}}')).statusCode).toBe(400);
    expect((await send('{"id":"p1","name":"One","constructor":{"prototype":{"admin":true}}}')).statusCode).toBe(400);
    await app.close();
  });

  it("a broken JSON body stays a 400 on DELETE too", async () => {
    const { app } = build();
    await app.inject({ method: "POST", url: "/rc-search/api/admin/providers", headers: headers("admin"), payload: { id: "p1", name: "One" } });
    const broken = await app.inject({
      method: "DELETE",
      url: "/rc-search/api/admin/providers/p1",
      headers: { ...headers("admin"), "content-type": "application/json" },
      payload: "{not json",
    });
    expect(broken.statusCode).toBe(400);
    await app.close();
  });

  it("creating without name answers 400", async () => {    const { app } = build();
    const created = await app.inject({
      method: "POST",
      url: "/rc-search/api/admin/providers",
      headers: headers("admin"),
      payload: { id: "p1", maxTokens: 4096 },
    });
    expect(created.statusCode).toBe(400);
    expect((created.json() as { message: string }).message).toMatch(/name/);
    await app.close();
  });

  it("outside the admin area the empty JSON body stays a 400", async () => {
    const { app } = build();
    // The admin area's parser must not loosen foreign DELETE routes.
    app.delete("/rc-search/api/other/data", async () => ({ ok: true }));
    const other = await app.inject({
      method: "DELETE",
      url: "/rc-search/api/other/data",
      headers: { ...headers("admin"), "content-type": "application/json" },
      payload: "",
    });
    expect(other.statusCode).toBe(400);
    await app.close();
  });

  it("creating on an existing id without name stays an error", async () => {
    const { app, providers } = build();
    await app.inject({ method: "POST", url: "/rc-search/api/admin/providers", headers: headers("admin"), payload: { id: "p1", name: "One" } });
    // POST creates; a missing name must not pass as a partial update here.
    const again = await app.inject({ method: "POST", url: "/rc-search/api/admin/providers", headers: headers("admin"), payload: { id: "p1", model: "other" } });
    expect(again.statusCode).toBe(400);
    expect(providers.get("p1")?.name).toBe("One");
    expect(providers.get("p1")?.model).toBeUndefined();
    await app.close();
  });

  it("a delete with an empty JSON body is accepted", async () => {
    const { app } = build();
    await app.inject({ method: "POST", url: "/rc-search/api/admin/providers", headers: headers("admin"), payload: { id: "p1", name: "One" } });
    // A client that sets the header and sends no body: for DELETE the body is
    // never content.
    const removed = await app.inject({
      method: "DELETE",
      url: "/rc-search/api/admin/providers/p1",
      headers: { ...headers("admin"), "content-type": "application/json" },
      payload: "",
    });
    expect(removed.statusCode).toBe(200);
    await app.close();
  });

  it("the connection test reports result, tool capability and latency", async () => {
    const seen: string[] = [];
    const { app } = build({
      testProvider: async (connection) => {
        seen.push(`${connection.id}:${connection.model}:${connection.apiKey ?? ""}`);
        return { ok: true, supportsTools: true, latencyMs: 42, model: connection.model };
      },
    });
    await app.inject({
      method: "POST",
      url: "/rc-search/api/admin/providers",
      headers: headers("admin"),
      payload: { id: "p1", name: "One", baseUrl: "https://llm.invalid/v1", model: "glm", apiKey: "sk-test" },
    });
    const test = await app.inject({ method: "POST", url: "/rc-search/api/admin/providers/p1/test", headers: headers("admin") });
    expect(test.statusCode).toBe(200);
    expect(test.json()).toMatchObject({ ok: true, supportsTools: true, latencyMs: 42, model: "glm" });
    // The existing view reads `message`; the field stays part of the answer.
    expect((test.json() as { message: string }).message).toContain("42 ms");
    // The test gets the decrypted profile, not the masked view.
    expect(seen).toEqual(["p1:glm:sk-test"]);
    await app.close();
  });

  it("a profile without address or model cannot be tested and says why", async () => {
    const { app } = build();
    await app.inject({
      method: "POST",
      url: "/rc-search/api/admin/providers",
      headers: headers("admin"),
      payload: { id: "p1", name: "One" },
    });
    const test = await app.inject({ method: "POST", url: "/rc-search/api/admin/providers/p1/test", headers: headers("admin") });
    expect(test.statusCode).toBe(409);
    expect((test.json() as { message: string }).message).toMatch(/base address|model name/);
    await app.close();
  });

  it("the connection test of an unknown profile answers 404", async () => {
    const { app } = build();
    const test = await app.inject({ method: "POST", url: "/rc-search/api/admin/providers/doesnotexist/test", headers: headers("admin") });
    expect(test.statusCode).toBe(404);
    await app.close();
  });

  it("a failed connection test names the reason in the message field", async () => {
    const { app } = build({
      testProvider: async () => ({ ok: false, supportsTools: false, latencyMs: 5, error: "The provider is not reachable." }),
    });
    await app.inject({
      method: "POST",
      url: "/rc-search/api/admin/providers",
      headers: headers("admin"),
      payload: { id: "p1", name: "One", baseUrl: "https://llm.invalid/v1", model: "glm" },
    });
    const test = await app.inject({ method: "POST", url: "/rc-search/api/admin/providers/p1/test", headers: headers("admin") });
    expect(test.json()).toMatchObject({ ok: false });
    expect((test.json() as { message: string }).message).toContain("not reachable");
    await app.close();
  });

  it("as a non-administrator provider profiles stay hidden", async () => {
    const { app } = build();
    const response = await app.inject({ url: "/rc-search/api/admin/providers", headers: headers("user") });
    expect(response.statusCode).toBe(403);
    await app.close();
  });
});

describe("Lists in the PUT (K-012)", () => {
  it("rejects a list entry with a comma", async () => {
    // The store splits at commas: "user,admin" would become two roles.
    const { app, store } = build();
    const response = await app.inject({
      method: "PUT",
      url: "/rc-search/api/admin/settings",
      headers: headers("admin"),
      payload: { values: { "auth.adminRoles": ["user,admin"] } },
    });
    expect(response.statusCode).toBe(400);
    expect(store.get("auth.adminRoles")).toBeUndefined();
    await app.close();
  });
});

describe("Binding to the infrastructure read-only (K-029)", () => {
  it("a PUT on a binding key is rejected with 400 and the way via Compose", async () => {
    const { app, store } = build();
    const response = await app.inject({
      method: "PUT",
      url: "/rc-search/api/admin/settings",
      headers: headers("admin"),
      payload: { values: { "mongo.url": "mongodb://wrong.invalid:27017" } },
    });
    expect(response.statusCode).toBe(400);
    const message = (response.json() as { message: string }).message;
    expect(message, "the message names Compose").toMatch(/compose/);
    expect(message, "and the restart").toMatch(/restart/);
    expect(store.get("mongo.url"), "nothing written").toBeUndefined();
    await app.close();
  });

  it("a binding setting locked by the environment also yields 400, not 409", async () => {
    // The status hangs on the class of the key, not on whether an environment
    // variable happens to be set: the card always says the same.
    const { app, store } = build({ env: { RCSEARCH_PORT: "8099" } });
    const response = await app.inject({
      method: "PUT",
      url: "/rc-search/api/admin/settings",
      headers: headers("admin"),
      payload: { values: { "server.port": "8099" } },
    });
    expect(response.statusCode).toBe(400);
    expect(store.get("server.port")).toBeUndefined();
    await app.close();
  });

  it("a PUT with a product and a binding key writes nothing at all", async () => {
    const { app, store } = build();
    const response = await app.inject({
      method: "PUT",
      url: "/rc-search/api/admin/settings",
      headers: headers("admin"),
      payload: { values: { "search.pageSize": "50", "opensearch.url": "http://other.invalid:9200" } },
    });
    expect(response.statusCode).toBe(400);
    expect(store.get("search.pageSize"), "all or nothing").toBeUndefined();
    expect(store.get("opensearch.url")).toBeUndefined();
    await app.close();
  });

  it("stays 400 even when a product key locked by the environment stands next to it", async () => {
    // Otherwise the status would hang on whether a locked product setting stands
    // in the same request (409) — the card always says 400.
    const { app, store } = build({ env: { RCSEARCH_METRICS_TOKEN: TOKEN } });
    const response = await app.inject({
      method: "PUT",
      url: "/rc-search/api/admin/settings",
      headers: headers("admin"),
      payload: { values: { "metrics.token": `${TOKEN}-new`, "auth.adminRoles": ["admin"] } },
    });
    expect(response.statusCode).toBe(400);
    expect(store.get("auth.adminRoles")).toBeUndefined();
    await app.close();
  });

  it("GET marks every binding setting and names the origin of the value", async () => {
    const { app, store } = build({ env: { RCSEARCH_PORT: "8099" } });
    store.set("mongo.db", "rocketchat_store");
    const response = await app.inject({ url: "/rc-search/api/admin/settings", headers: headers("admin") });
    const items = (response.json() as { items: Array<Record<string, unknown>> }).items;
    const item = (key: string) => items.find((entry) => entry.key === key);

    // From the environment: value and origin.
    expect(item("server.port")).toMatchObject({ value: "8099", locked: true, infra: true, source: "env" });
    // From the store.
    expect(item("mongo.db")).toMatchObject({ value: "rocketchat_store", locked: false, infra: true, source: "store" });
    // From the default.
    expect(item("mongo.url")).toMatchObject({
      value: "mongodb://127.0.0.1:27017/?directConnection=true",
      infra: true,
      source: "default",
    });
    // A product key carries no marker, but the same origin.
    expect(item("search.pageSize")).toMatchObject({ value: "25", source: "default" });
    expect(item("search.pageSize")?.infra).toBeUndefined();
    await app.close();
  });

  it("a stored binding password stays masked in the GET", async () => {
    const { app, store } = build();
    store.set("opensearch.password", encryptSecret("strictly-secret", "test-secret"));
    const response = await app.inject({ url: "/rc-search/api/admin/settings", headers: headers("admin") });
    const password = (response.json() as { items: Array<Record<string, unknown>> }).items.find(
      (entry) => entry.key === "opensearch.password",
    );
    expect(password).toMatchObject({ value: "", secretSet: true, infra: true, source: "store" });
    expect(response.body, "the plain text stands nowhere").not.toContain("strictly-secret");
    await app.close();
  });
});
