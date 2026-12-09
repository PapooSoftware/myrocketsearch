// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German query value has=bild (image alias) under test.

import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { AuthService, type FetchLike } from "../../src/auth/user.ts";
import { MemoryStore } from "../../src/config/store.ts";
import { LAST_EVENT_KEY } from "../../src/index/stream.ts";
import { registerSearchRoutes } from "../../src/search/routes.ts";
import type { MessageSource } from "../../src/search/context.ts";
import type { SearchClient } from "../../src/search/query.ts";

const config = { pageSize: 25, recencyWeight: 0.2, recencyHalfLifeDays: 180 };

const authFetch: FetchLike = async () => ({
  status: 200,
  json: async () => ({ success: true, _id: "user-1", username: "mira", roles: ["user"] }),
});

function isSource(value: unknown): value is MessageSource {
  return typeof value === "object" && value !== null && typeof (value as { findMessage?: unknown }).findMessage === "function";
}
function buildApp(client: SearchClient, state?: MemoryStore, fetchImpl?: FetchLike, override?: Record<string, unknown> | MessageSource) {
  const auth = new AuthService({
    rcApiUrl: "http://rc.invalid",
    subscriptions: { roomsFor: async () => new Set(["room-a"]) },
    cacheSeconds: 0,
    fetchImpl: fetchImpl ?? authFetch,
  });
  const app = Fastify();
  registerSearchRoutes(app, {
    basePath: "/rc-search",
    auth,
    client,
    alias: "test",
    config: { ...config, ...(isSource(override) ? {} : (override ?? {})) },
    ...(state ? { state } : {}),
    ...(isSource(override) ? { messages: override } : {}),
  });
  return app;
}

function client(answer: unknown): SearchClient {
  return { search: async () => ({ body: answer }) };
}

const emptyAnswer = { hits: { total: { value: 0 }, hits: [] }, aggregations: {} };

describe("POST /api/search (Task 4.2)", () => {
  it("the old GET form answers 405 instead of reading the query string", async () => {
    // 2.0.0: the term travels in the body. A GET that still carries it must
    // fail loudly — accepting it would keep writing the term into every access
    // log on the way, which is exactly what the consent rules out.
    const app = buildApp(client(emptyAnswer));
    const response = await app.inject({
      method: "GET",
      url: "/rc-search/api/search?q=invoice",
      headers: { "x-user-id": "user-1", "x-auth-token": "good" },
    });
    expect(response.statusCode).toBe(405);
    expect(JSON.stringify(response.json())).not.toContain("invoice");
    await app.close();
  });

  it("a body that is not an object answers 400", async () => {
    const app = buildApp(client(emptyAnswer));
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/search",
      payload: ["q=invoice"],
      headers: { "x-user-id": "user-1", "x-auth-token": "good" },
    });
    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it("without login the route answers 401", async () => {
    const app = buildApp(client(emptyAnswer));
    const response = await app.inject({ method: "POST", url: "/rc-search/api/search", payload: { "q": "invoice" } });
    expect(response.statusCode).toBe(401);
    await app.close();
  });

  it("a search with a valid login delivers the answer shape from the plan", async () => {
    const app = buildApp(client(emptyAnswer));
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/search",
      payload: { "q": "invoice" },
      headers: { "x-user-id": "user-1", "x-auth-token": "good" },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(Object.keys(body).sort()).toEqual(["facets", "hits", "tookMs", "total", "warnings"]);
    await app.close();
  });

  it("the typo tolerance of the configuration stands in the query (K-046)", async () => {
    let seen: Record<string, unknown> | undefined;
    const spy: SearchClient = {
      async search(params) {
        seen = params.body;
        return { body: emptyAnswer };
      },
    };
    const app = buildApp(spy, undefined, undefined, { typoTolerance: "AUTO" });
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/search",
      payload: { "q": "invoice" },
      headers: { "x-user-id": "user-1", "x-auth-token": "good" },
    });
    expect(response.statusCode).toBe(200);
    expect(JSON.stringify(seen)).toContain('"fuzziness":"AUTO"');
    await app.close();
  });

  it("an unknown sort value yields 400", async () => {
    const app = buildApp(client(emptyAnswer));
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/search",
      payload: { "q": "invoice", sort: "random" },
      headers: { "x-user-id": "user-1", "x-auth-token": "good" },
    });
    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it("an impossible date yields 400", async () => {
    const app = buildApp(client(emptyAnswer));
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/search",
      payload: { "after": "2026-13-40" },
      headers: { "x-user-id": "user-1", "x-auth-token": "good" },
    });
    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it("has=link is accepted and built as a clause (K-059)", async () => {
    // Collect all calls: with an empty result the relaxation ("without this
    // filter") follows the search, and the last answer is not the search itself.
    const calls: string[] = [];
    const spy: SearchClient = {
      async search(params) {
        calls.push(JSON.stringify(params.body));
        return { body: emptyAnswer };
      },
    };
    const app = buildApp(spy);
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/search",
      payload: { "q": "record", has: "link" },
      headers: { "x-user-id": "user-1", "x-auth-token": "good" },
    });
    expect(response.statusCode).toBe(200);
    expect(calls.some((body) => body.includes('"has_link":true'))).toBe(true);
    await app.close();
  });

  it("has=bild is accepted and filters on images (K-071)", async () => {
    const calls: string[] = [];
    const spy: SearchClient = {
      async search(params) {
        calls.push(JSON.stringify(params.body));
        return { body: emptyAnswer };
      },
    };
    const app = buildApp(spy);
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/search",
      payload: { "q": "photo", has: "bild" },
      headers: { "x-user-id": "user-1", "x-auth-token": "good" },
    });
    expect(response.statusCode).toBe(200);
    expect(calls.some((body) => body.includes('"file_type":["png","jpg","jpeg","gif","webp","svg","bmp"]'))).toBe(true);
    await app.close();
  });

  it("an unknown has value still yields 400", async () => {
    const app = buildApp(client(emptyAnswer));
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/search",
      payload: { "q": "record", has: "banana" },
      headers: { "x-user-id": "user-1", "x-auth-token": "good" },
    });
    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it("a foreign room id as filter delivers no hits from foreign rooms", async () => {
    let seen: Record<string, unknown> | undefined;
    const spy: SearchClient = {
      async search(params) {
        seen = params.body;
        return { body: emptyAnswer };
      },
    };
    const app = buildApp(spy);
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/search",
      payload: { "q": "invoice", rooms: "room-a,foreign-x" },
      headers: { "x-user-id": "user-1", "x-auth-token": "good" },
    });
    expect(response.statusCode).toBe(200);
    const serialised = JSON.stringify(seen);
    expect(serialised).toContain('"room-a"');
    expect(serialised).not.toContain("foreign-x");
    await app.close();
  });

  it("the context endpoint without a message source answers 503", async () => {
    const app = buildApp(client(emptyAnswer));
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/context/m1",
      headers: { "x-user-id": "user-1", "x-auth-token": "good" },
    });
    expect(response.statusCode).toBe(503);
    await app.close();
  });

  /** Message source with one match site and one neighbour before and after each. */
  function contextSource(): MessageSource {
    const message = (id: string, rid: string, ts: string) => ({
      id,
      rid,
      ts,
      text: `Text ${id}`,
      author: { username: "mira" },
      hasFile: false,
    });
    return {
      async findMessage(id) {
        return id === "m2" ? message("m2", "room-a", "2026-10-01T10:01:00.000Z") : undefined;
      },
      async neighbours() {
        return {
          before: [message("m1", "room-a", "2026-10-01T10:00:00.000Z")],
          after: [message("m3", "room-a", "2026-10-01T10:02:00.000Z")],
        };
      },
    };
  }

  it("the context endpoint delivers the search words of the search line for the highlighting", async () => {
    const app = buildApp(client(emptyAnswer), undefined, undefined, contextSource());
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/context/m2",
      payload: { "q": "invoice in:alpha" },
      headers: { "x-user-id": "user-1", "x-auth-token": "good" },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { terms: string[]; message: { id: string } };
    expect(body.message.id).toBe("m2");
    // "in:alpha" is a filter and no search word: only "invoice" is marked.
    expect(body.terms).toEqual(["invoice"]);
    await app.close();
  });

  it("the context endpoint without q delivers no search words", async () => {
    const app = buildApp(client(emptyAnswer), undefined, undefined, contextSource());
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/context/m2",
      headers: { "x-user-id": "user-1", "x-auth-token": "good" },
    });
    expect(response.statusCode).toBe(200);
    expect((response.json() as { terms: string[] }).terms).toEqual([]);
    await app.close();
  });

  it("a too long q yields 400 instead of silent shortening", async () => {
    // The search rejects too long requests; the context route should not
    // secretly mark half of the search line.
    const app = buildApp(client(emptyAnswer), undefined, undefined, contextSource());
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/context/m2",
      payload: { "q": "a".repeat(513) },
      headers: { "x-user-id": "user-1", "x-auth-token": "good" },
    });
    expect(response.statusCode).toBe(400);
    await app.close();
  });
});

describe("POST /api/search/suggest (K-007)", () => {
  function queued(answers: unknown[]): { client: SearchClient; calls: Array<Record<string, unknown>> } {
    const calls: Array<Record<string, unknown>> = [];
    const queue = [...answers];
    return {
      calls,
      client: {
        async search(params) {
          calls.push(params.body);
          return { body: queue.shift() ?? emptyAnswer };
        },
      },
    };
  }

  it("without login the route answers 401", async () => {
    const app = buildApp(client(emptyAnswer));
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/search/suggest",
      payload: { "q": "invo" },
    });
    expect(response.statusCode).toBe(401);
    await app.close();
  });

  it("delivers terms with a hit count", async () => {
    const { client: c } = queued([
      { hits: { hits: [{ _source: { msg: "The invoice is out" } }] } },
      { aggregations: { w0: { doc_count: 41 } } },
    ]);
    const app = buildApp(c);
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/search/suggest",
      payload: { "q": "invo" },
      headers: { "x-user-id": "user-1", "x-auth-token": "good" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ terms: [{ word: "invoice", total: 41 }] });
    await app.close();
  });

  it("a too short start does not ask OpenSearch", async () => {
    const { client: c, calls } = queued([]);
    const app = buildApp(c);
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/search/suggest",
      payload: { "q": "in" },
      headers: { "x-user-id": "user-1", "x-auth-token": "good" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().terms).toEqual([]);
    expect(calls).toHaveLength(0);
    await app.close();
  });

  it("a foreign room stays out and costs no request", async () => {
    const { client: c, calls } = queued([]);
    const app = buildApp(c);
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/search/suggest",
      payload: { "q": "invo", rooms: "foreign-room" },
      headers: { "x-user-id": "user-1", "x-auth-token": "good" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().terms).toEqual([]);
    expect(calls).toHaveLength(0);
    await app.close();
  });

  it("an unknown parameter yields 400", async () => {
    const app = buildApp(client(emptyAnswer));
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/search/suggest",
      payload: { "q": "invo", author: "foreign" },
      headers: { "x-user-id": "user-1", "x-auth-token": "good" },
    });
    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it("a too long start yields 400", async () => {
    const app = buildApp(client(emptyAnswer));
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/search/suggest",
      payload: { "q": "a".repeat(513) },
      headers: { "x-user-id": "user-1", "x-auth-token": "good" },
    });
    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it("limit above five yields 400", async () => {
    const app = buildApp(client(emptyAnswer));
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/search/suggest",
      payload: { "q": "invo", limit: "9" },
      headers: { "x-user-id": "user-1", "x-auth-token": "good" },
    });
    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it("rejects an overlong filter value (K-018)", async () => {
    // The free input of the people chip writes arbitrary text into
    // authors=; a single value is therefore limited in length.
    const app = buildApp(client(emptyAnswer));
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/search",
      payload: { "q": "x", "authors": "a".repeat(300) },
      headers: { "x-user-id": "user-1", "x-auth-token": "good" },
    });
    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it("the hit count on the typed word counts with the same tolerance as the search (K-046)", async () => {
    // Otherwise a 0 would stand next to "Rechung" while the search hits.
    const { client: c, calls } = queued([
      { hits: { hits: [{ _source: { msg: "The invoice is out" } }] } },
      { aggregations: { typed: { doc_count: 3 } } },
    ]);
    const app = buildApp(c, undefined, undefined, { typoTolerance: "AUTO" });
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/search/suggest",
      payload: { "q": "Invo" },
      headers: { "x-user-id": "user-1", "x-auth-token": "good" },
    });
    expect(response.statusCode).toBe(200);
    expect(JSON.stringify(calls[1])).toContain('"fuzziness":"AUTO"');
    await app.close();
  });

  it("more than 600 requests per person and minute yield 429", async () => {
    const app = buildApp(client(emptyAnswer));
    const headers = { "x-user-id": "user-1", "x-auth-token": "good" };
    let last = 0;
    for (let index = 0; index < 600; index += 1) {
      const response = await app.inject({
        method: "POST",
        url: "/rc-search/api/search/suggest",
        payload: { "q": "in" },
        headers,
      });
      last = response.statusCode;
    }
    const blocked = await app.inject({
      method: "POST",
      url: "/rc-search/api/search/suggest",
      payload: { "q": "in" },
      headers,
    });
    expect(last).toBe(200);
    expect(blocked.statusCode).toBe(429);
    await app.close();
  });
});

describe("limit of the search per person (K-016 L3)", () => {
  it("from 121 search requests per person and minute the route answers 429 with a comprehensible message", async () => {
    const app = buildApp(client(emptyAnswer));
    const headers = { "x-user-id": "user-1", "x-auth-token": "good" };
    let last = 0;
    for (let index = 0; index < 120; index += 1) {
      const response = await app.inject({
        method: "POST",
        url: "/rc-search/api/search",
        payload: { "q": "invoice" },
        headers,
      });
      last = response.statusCode;
    }
    const blocked = await app.inject({
      method: "POST",
      url: "/rc-search/api/search",
      payload: { "q": "invoice" },
      headers,
    });
    expect(last).toBe(200);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().message).toMatch(/too many search requests/i);
    await app.close();
  });

  it("counts per person, not across all", async () => {
    // Two people do not share a quota: the limit is an
    // abuse brake, not a shared throttle.
    const echo: FetchLike = async (_url, init) => {
      const id = init?.headers?.["X-User-Id"] ?? "user-1";
      return { status: 200, json: async () => ({ success: true, _id: id, username: id, roles: ["user"] }) };
    };
    const app = buildApp(client(emptyAnswer), undefined, echo);
    const one = { "x-user-id": "user-1", "x-auth-token": "good" };
    for (let index = 0; index < 120; index += 1) {
      await app.inject({ method: "POST", url: "/rc-search/api/search", payload: { "q": "invoice" }, headers: one });
    }
    const other = await app.inject({
      method: "POST",
      url: "/rc-search/api/search",
      payload: { "q": "invoice" },
      headers: { "x-user-id": "user-2", "x-auth-token": "good" },
    });
    expect(other.statusCode).toBe(200);
    await app.close();
  });

  it("suggestions and search have separate counters", async () => {
    // Whoever exhausts the suggestion limit may keep searching; otherwise fast
    // typing would lock the actual search.
    const app = buildApp(client(emptyAnswer));
    const headers = { "x-user-id": "user-1", "x-auth-token": "good" };
    for (let index = 0; index < 600; index += 1) {
      await app.inject({ method: "POST", url: "/rc-search/api/search/suggest", payload: { "q": "in" }, headers });
    }
    const blocked = await app.inject({
      method: "POST",
      url: "/rc-search/api/search/suggest",
      payload: { "q": "in" },
      headers,
    });
    const search = await app.inject({
      method: "POST",
      url: "/rc-search/api/search",
      payload: { "q": "invoice" },
      headers,
    });
    expect(blocked.statusCode).toBe(429);
    expect(search.statusCode).toBe(200);
    await app.close();
  });
});

describe("throttle before the login (K-016)", () => {
  /**
   * A change of the token bypassed the limit per person: every request with a
   * new, invalid token cost a call at Rocket.Chat without a
   * counter ever seeing it. The limit therefore sits in the login itself and
   * applies on every route; the key is connection AND claimed id.
   */
  const deny: FetchLike = async () => ({ status: 401, json: async () => ({ success: false }) });
  const echo: FetchLike = async (_url, init) => {
    const id = init?.headers?.["X-User-Id"] ?? "user-1";
    const ok = id !== "user-1";
    return ok
      ? { status: 200, json: async () => ({ success: true, _id: id, username: id, roles: ["user"] }) }
      : { status: 401, json: async () => ({ success: false }) };
  };

  it("rejected logins block per connection and token before Rocket.Chat is asked", async () => {
    let calls = 0;
    const counting: FetchLike = async (url, init) => {
      calls += 1;
      return deny(url, init);
    };
    const app = buildApp(client(emptyAnswer), undefined, counting);
    // A repeated token (replay) is slowed, and that before Rocket.Chat
    // is asked. A token changed per request creates a fresh
    // entry per request; that is the documented limit.
    let last = 0;
    for (let index = 0; index < 120; index += 1) {
      const response = await app.inject({
        method: "POST",
        url: "/rc-search/api/search",
        payload: { "q": "invoice" },
        headers: { "x-user-id": "user-1", "x-auth-token": "stolen" },
      });
      last = response.statusCode;
    }
    const callsBeforeBlock = calls;
    const blocked = await app.inject({
      method: "POST",
      url: "/rc-search/api/search",
      payload: { "q": "invoice" },
      headers: { "x-user-id": "user-1", "x-auth-token": "stolen" },
    });
    expect(last).toBe(401);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().message).toMatch(/too many login attempts/i);
    // The crux: the blocked request did not reach Rocket.Chat.
    expect(calls).toBe(callsBeforeBlock);
    // And the repeated token does not cost one call per request: the short
    // rejection catches it (here exactly one call for 120 requests).
    expect(callsBeforeBlock).toBeLessThanOrEqual(2);
    await app.close();
  });

  it("does not lock out anyone who can log in", async () => {
    // Before, the counter was a shared bucket per connection: 120 failed attempts
    // of a stranger locked out the whole instance. With the id in the key
    // the block hits only the identity that fails.
    const app = buildApp(client(emptyAnswer), undefined, echo);
    for (let index = 0; index < 120; index += 1) {
      await app.inject({
        method: "POST",
        url: "/rc-search/api/search",
        payload: { "q": "invoice" },
        headers: { "x-user-id": "user-1", "x-auth-token": "wrong" },
      });
    }
    const other = await app.inject({
      method: "POST",
      url: "/rc-search/api/search",
      payload: { "q": "invoice" },
      headers: { "x-user-id": "user-2", "x-auth-token": "good" },
    });
    expect(other.statusCode).toBe(200);
    await app.close();
  });

  it("the limit applies to the other logged-in routes too", async () => {
    // Before, the pre-check sat only in /api/search; suggestions and context
    // were an open path to unlimited calls at Rocket.Chat.
    const app = buildApp(client(emptyAnswer), undefined, deny);
    for (let index = 0; index < 120; index += 1) {
      await app.inject({
        method: "POST",
        url: "/rc-search/api/search/suggest",
        payload: { "q": "invoice" },
        headers: { "x-user-id": "user-1", "x-auth-token": "wrong" },
      });
    }
    const blocked = await app.inject({
      method: "POST",
      url: "/rc-search/api/search/suggest",
      payload: { "q": "invoice" },
      headers: { "x-user-id": "user-1", "x-auth-token": "wrong" },
    });
    expect(blocked.statusCode).toBe(429);
    await app.close();
  });
});

describe("time zone of the day bounds (K-042)", () => {
  /** A client that writes the query along: what is looked for is the bound in the body. */
  function capturing(): { client: SearchClient; calls: Array<Record<string, unknown>> } {
    const calls: Array<Record<string, unknown>> = [];
    const client: SearchClient = {
      async search(params) {
        calls.push(params.body ?? {});
        return { body: emptyAnswer };
      },
    };
    return { client, calls };
  }

  /** The bounds from the search body, as timestamps. */
  function bounds(body: Record<string, unknown> | undefined): { gte: string[]; lt: string[] } {
    const query = (body?.query ?? {}) as Record<string, unknown>;
    const inner = (query.function_score as Record<string, unknown> | undefined)?.query ?? query;
    const filters = ((inner as { bool?: { filter?: unknown } }).bool?.filter ?? []) as Array<{
      range?: { ts?: { gte?: string; lt?: string } };
    }>;
    const ranges = filters.flatMap((entry) => (entry.range?.ts !== undefined ? [entry.range.ts] : []));
    return {
      gte: ranges.flatMap((range) => (range.gte !== undefined ? [range.gte] : [])),
      lt: ranges.flatMap((range) => (range.lt !== undefined ? [range.lt] : [])),
    };
  }

  const headers = { "x-user-id": "user-1", "x-auth-token": "good" };

  it("the search computes the day in the named zone", async () => {
    const { client, calls } = capturing();
    const app = buildApp(client);
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/search",
      payload: { "q": "invoice", after: "2026-12-03", timeZone: "Europe/Berlin" },
      headers,
    });
    expect(response.statusCode).toBe(200);
    expect(bounds(calls[0]).gte).toEqual(["2026-12-02T23:00:00.000Z"]);
    await app.close();
  });

  it("an unknown zone answers 200 with UTC bounds", async () => {
    const { client, calls } = capturing();
    const app = buildApp(client);
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/search",
      payload: { "q": "invoice", after: "2026-12-03", timeZone: "Mars/Olympus" },
      headers,
    });
    expect(response.statusCode).toBe(200);
    expect(bounds(calls[0]).gte).toEqual(["2026-12-03T00:00:00.000Z"]);
    await app.close();
  });

  it("an overlong zone value is no 400 but the fallback to UTC", async () => {
    const { client } = capturing();
    const app = buildApp(client);
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/search",
      payload: { "q": "invoice", "timeZone": "A".repeat(200) },
      headers,
    });
    expect(response.statusCode).toBe(200);
    await app.close();
  });

  it("the last day of the year 9999 is a 200, not a 500", async () => {
    // The bound of the day is the following day; in the year 10000 there is no
    // four-digit form. A valid input must not fail on that.
    const { client } = capturing();
    const app = buildApp(client);
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/search",
      payload: { "q": "invoice", before: "9999-12-31" },
      headers,
    });
    expect(response.statusCode).toBe(200);
    await app.close();
  });

  it("the suggestions count in the named zone too", async () => {
    const { client, calls } = capturing();
    const app = buildApp(client);
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/search/suggest",
      payload: { "q": "Invo", after: "2026-12-03", timeZone: "Europe/Berlin" },
      headers,
    });
    expect(response.statusCode).toBe(200);
    expect(calls.some((body) => JSON.stringify(body).includes("2026-12-02T23:00:00.000Z"))).toBe(true);
    await app.close();
  });
});

describe("GET /api/status (K-007)", () => {

  it("without login the route answers 401", async () => {
    const app = buildApp(client(emptyAnswer), new MemoryStore());
    const response = await app.inject({ method: "GET", url: "/rc-search/api/status" });
    expect(response.statusCode).toBe(401);
    await app.close();
  });

  it("without a store the route answers 503", async () => {
    const app = buildApp(client(emptyAnswer));
    const response = await app.inject({
      method: "GET",
      url: "/rc-search/api/status",
      headers: { "x-user-id": "user-1", "x-auth-token": "good" },
    });
    expect(response.statusCode).toBe(503);
    await app.close();
  });

  it("names the youngest index timestamp and the lag", async () => {
    const state = new MemoryStore();
    state.set(LAST_EVENT_KEY, new Date(Date.now() - 5_000).toISOString());
    const app = buildApp(
      client({ hits: { total: { value: 0 }, hits: [] }, aggregations: { last: { value_as_string: "2026-11-30T12:00:00.000Z" } } }),
      state,
    );
    const response = await app.inject({
      method: "GET",
      url: "/rc-search/api/status",
      headers: { "x-user-id": "user-1", "x-auth-token": "good" },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { lastIndexedAt: string; stream: { idleSeconds: number } };
    expect(body.lastIndexedAt).toBe("2026-11-30T12:00:00.000Z");
    expect(body.stream.idleSeconds).toBeGreaterThanOrEqual(4);
    await app.close();
  });
});

/**
 * The answers of search, suggestions and context are personal: the room of a hit
 * is named with the counterpart of the requesting person, the numbers count only
 * what that person may see, and the context is the history of a room they are a
 * member of. A shared cache must not hand one person's answer to another — the
 * export and the room list already carry the same header.
 */
describe("personal answers are not cacheable", () => {
  const personal = { "x-user-id": "user-1", "x-auth-token": "good" };

  function contextSource(): MessageSource {
    const message = (id: string) => ({
      id,
      rid: "room-a",
      ts: "2026-10-01T10:00:00.000Z",
      text: `Text ${id}`,
      author: { username: "mira" },
      hasFile: false,
    });
    return {
      async findMessage(id) {
        return id === "m2" ? message("m2") : undefined;
      },
      async neighbours() {
        return { before: [message("m1")], after: [message("m3")] };
      },
    } as MessageSource;
  }

  it("the hit list carries cache-control no-store", async () => {
    const app = buildApp(client(emptyAnswer));
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/search",
      payload: { "q": "invoice" },
      headers: personal,
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    await app.close();
  });

  it("the suggestions carry cache-control no-store", async () => {
    const app = buildApp(client(emptyAnswer));
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/search/suggest",
      payload: { "q": "invo" },
      headers: personal,
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    await app.close();
  });

  it("the context carries cache-control no-store", async () => {
    const app = buildApp(client(emptyAnswer), undefined, undefined, contextSource());
    const response = await app.inject({ method: "POST", url: "/rc-search/api/context/m2", headers: personal });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    await app.close();
  });
});
