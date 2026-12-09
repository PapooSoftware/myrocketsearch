// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Tests for the findings of the phase-5 reviews (5.2/5.3/5.4). Every case pins
 * one concrete finding so it does not come back.
 */

import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { warningText, type QueryWarning } from "../../src/search/warnings.ts";

/** The notes of a search line as one text; the code carries no prose (K-101a). */
const notices = (query: { warnings: QueryWarning[] }): string => query.warnings.map(warningText).join(" ");
import { AuthService, type FetchLike } from "../../src/auth/user.ts";
import { loadSettings } from "../../src/config/settings.ts";
import { MemoryStore } from "../../src/config/store.ts";
import { buildSnippet } from "../../src/search/highlight.ts";
import { parseQuery } from "../../src/search/parse.ts";
import { buildSearchBody, performSearch, queryFingerprint, type SearchClient } from "../../src/search/query.ts";
import { getContext, type ContextMessage, type MessageSource } from "../../src/search/context.ts";
import type { UserContext } from "../../src/auth/user.ts";
import { buildServer } from "../../src/server.ts";

const config = { pageSize: 25, recencyWeight: 0.2, recencyHalfLifeDays: 180 };
const emptyAnswer = { hits: { total: { value: 0 }, hits: [] }, aggregations: {} };

function user(rooms: string[]): UserContext {
  return { userId: "u-1", username: "mira", roles: ["user"], allowedRoomIds: new Set(rooms) };
}

const validMe = { success: true, _id: "u-1", username: "mira", roles: ["user"] };

function bodyFor(options: {
  q?: string;
  allowed?: string[];
  rooms?: string[];
  authors?: string[];
  after?: string;
  before?: string;
  recencyWeight?: number;
}) {
  const parsed = parseQuery(options.q ?? "");
  return buildSearchBody({
    parsed,
    filters: {
      allowedRoomIds: options.allowed ?? ["a"],
      threads: "include",
      ...(options.rooms !== undefined ? { requestedRoomIds: options.rooms } : {}),
      ...(options.authors !== undefined ? { authors: options.authors } : {}),
      ...(options.after !== undefined ? { after: options.after } : {}),
      ...(options.before !== undefined ? { before: options.before } : {}),
    },
    sort: "relevance",
    size: 25,
    config: { ...config, recencyWeight: options.recencyWeight ?? config.recencyWeight },
  });
}

function filtersOf(searchBody: Record<string, unknown>): Array<Record<string, unknown>> {
  const query = searchBody.query as Record<string, unknown>;
  const inner = (query.function_score as Record<string, unknown> | undefined)?.query ?? query;
  return ((inner as { bool?: { filter?: unknown } }).bool?.filter ?? []) as Array<Record<string, unknown>>;
}

describe("order:new as sort syntax (finding 5.2-2 / F5)", () => {
  it("order:new sets the sort instead of counting as a search word", () => {
    const query = parseQuery("campaign order:new");
    expect(query.sort).toBe("newest");
    expect(query.text).toBe("campaign");
    expect(query.warnings).toEqual([]);
  });

  it("order:old is the oldest sort", () => {
    expect(parseQuery("order:old").sort).toBe("oldest");
  });

  it("an unknown order value warns instead of acting silently", () => {
    const query = parseQuery("campaign order:random");
    expect(query.sort).toBeUndefined();
    expect(notices(query)).toMatch(/order:/);
  });
});

describe("wording of the warnings (finding 5.4-8)", () => {
  it("a very long input is shortened in the warning", () => {
    const ugly = `${"x".repeat(400)}:y`;
    const warning = notices(parseQuery(ugly));
    expect(warning.length).toBeLessThan(200);
    expect(warning).toMatch(/…/);
  });
});

describe("highlighting does not cut entities apart (finding 5.2-13 / F12)", () => {
  it("a search word inside an entity name does not mark the entity", () => {
    const snippet = buildSnippet('Price "x" applies', ["quot"]);
    expect(snippet).toContain("&quot;");
    expect(snippet).not.toContain("<mark>quot</mark>");
  });

  it("a real word next to an entity is still marked", () => {
    const snippet = buildSnippet("Tom & Jerry computing", ["computing"]);
    expect(snippet).toContain("&amp;");
    expect(snippet).toContain("<mark>computing</mark>");
  });
});

describe("cursor hangs on the person (finding 5.3-F9)", () => {
  it("two people with different rooms produce different fingerprints", () => {
    const base = { parsed: parseQuery("Invoice"), sort: "relevance" as const, size: 25 };
    const one = queryFingerprint({ ...base, filters: { allowedRoomIds: ["a"], threads: "include" } });
    const two = queryFingerprint({ ...base, filters: { allowedRoomIds: ["a", "b"], threads: "include" } });
    expect(one).not.toBe(two);
  });
});

describe("cache does not evict the most used entry (finding 5.2-16 / F10)", () => {
  it("an entry used in between survives the cache filling up", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      return { status: 200, json: async () => validMe };
    };
    const auth = new AuthService({
      rcApiUrl: "http://rc.invalid",
      subscriptions: { roomsFor: async () => new Set(["a"]) },
      cacheSeconds: 60,
      fetchImpl,
    });

    await auth.resolveUser({ "x-user-id": "u-1", "x-auth-token": "good" });
    for (let index = 0; index < 9_000; index += 1) {
      await auth.resolveUser({ "x-user-id": `u-${index}`, "x-auth-token": `t-${index}` });
    }
    // Used in between: the entry moves to the end of the LRU.
    await auth.resolveUser({ "x-user-id": "u-1", "x-auth-token": "good" });
    const settled = calls;
    for (let index = 9_000; index < 11_000; index += 1) {
      await auth.resolveUser({ "x-user-id": `u-${index}`, "x-auth-token": `t-${index}` });
    }
    // Without the refresh the entry would be the oldest and long evicted.
    await auth.resolveUser({ "x-user-id": "u-1", "x-auth-token": "good" });
    expect(calls).toBe(settled + 2_000);
  }, 30_000);
});

describe("basePath / (finding 5.2-F11)", () => {
  it("with basePath / the routes sit directly at the root", async () => {
    const settings = loadSettings({ RCSEARCH_BASE_PATH: "/", RCSEARCH_ROLES: "api" }, new MemoryStore());
    const auth = new AuthService({
      rcApiUrl: "http://rc.invalid",
      subscriptions: { roomsFor: async () => new Set(["a"]) },
      cacheSeconds: 0,
      fetchImpl: async () => ({ status: 200, json: async () => validMe }),
    });
    const app = buildServer({
      settings,
      probes: { openSearch: async () => true, mongo: async () => true },
      api: { auth, search: { search: async () => ({ body: emptyAnswer }) } },
    });
    expect((await app.inject({ method: "GET", url: "/healthz" })).statusCode).toBe(200);
    const searchOk = await app.inject({
      method: "POST",
      url: "/api/search",
      payload: { "q": "x" },
      headers: { "x-user-id": "u-1", "x-auth-token": "good" },
    });
    expect(searchOk.statusCode).toBe(200);
    await app.close();
  });
});

describe("search settings do not burden the indexer (finding 5.3-F6)", () => {
  it("an invalid value for search.pageSize does not prevent loading the settings", () => {
    expect(() => loadSettings({ RCSEARCH_SEARCH_PAGE_SIZE: "0" }, new MemoryStore())).not.toThrow();
  });

  it("the error falls when the API starts, not when the indexer starts", async () => {
    const { searchConfig } = await import("../../src/config/settings.ts");
    expect(() => searchConfig(loadSettings({ RCSEARCH_SEARCH_PAGE_SIZE: "0" }, new MemoryStore()))).toThrow(
      /search.pageSize/,
    );
  });
});

describe("unknown parameters (finding 5.2-4 / F4)", () => {
  it("?author= instead of ?authors= yields 400", async () => {
    const app = Fastify();
    const { registerSearchRoutes } = await import("../../src/search/routes.ts");
    registerSearchRoutes(app, {
      basePath: "/rc-search",
      auth: new AuthService({
        rcApiUrl: "http://rc.invalid",
        subscriptions: { roomsFor: async () => new Set(["a"]) },
        cacheSeconds: 0,
        fetchImpl: async () => ({ status: 200, json: async () => validMe }),
      }),
      client: { search: async () => ({ body: emptyAnswer }) },
      alias: "t",
      config,
    });
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/search",
      payload: { "q": "x", author: "mira" },
      headers: { "x-user-id": "u-1", "x-auth-token": "good" },
    });
    expect(response.statusCode).toBe(400);
    await app.close();
  });
});

describe("context at an identical timestamp (finding 5.3-F8)", () => {
  const twin = "2026-10-01T10:00:00.000Z";
  const messages: ContextMessage[] = [
    { id: "a", rid: "r", ts: twin, text: "earlier", author: {} },
    { id: "b", rid: "r", ts: twin, text: "twin", author: {} },
    { id: "c", rid: "r", ts: twin, text: "twin2", author: {} },
    { id: "d", rid: "r", ts: "2026-10-01T10:05:00.000Z", text: "later", author: {} },
  ];

  it("the twin with the same ts is visible as a neighbour", async () => {
    const source: MessageSource = {
      async findMessage(id) {
        return messages.find((entry) => entry.id === id);
      },
      async neighbours(rid, at, id, tmid, before, after) {
        void tmid;
        const pool = messages.filter((entry) => entry.rid === rid);
        const older = pool.filter((entry) => entry.ts < at || (entry.ts === at && entry.id < id)).slice(-before);
        const newer = pool.filter((entry) => entry.ts > at || (entry.ts === at && entry.id > id)).slice(0, after);
        return { before: older, after: newer };
      },
    };
    const result = await getContext(source, { user: user(["r"]), messageId: "b", before: 2, after: 2 });
    expect(result.after.map((entry) => entry.id)).toContain("c");
  });
});
