// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Hardening after the security review (phase 5.4): error texts, load
 * amplification, input limits, cursor payload. Every test pins a finding so it
 * does not come back.
 */

import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { AuthService, type FetchLike } from "../../src/auth/user.ts";
import { HttpError } from "../../src/http/errors.ts";
import { decodeCursor, encodeCursor, performSearch, queryFingerprint, type SearchClient } from "../../src/search/query.ts";
import { parseQuery } from "../../src/search/parse.ts";
import { registerSearchRoutes } from "../../src/search/routes.ts";
import type { UserContext } from "../../src/auth/user.ts";

const config = { pageSize: 25, recencyWeight: 0.2, recencyHalfLifeDays: 180 };

function user(rooms: string[]): UserContext {
  return { userId: "u-1", username: "mira", roles: ["user"], allowedRoomIds: new Set(rooms) };
}

const validMe = { success: true, _id: "u-1", username: "mira", roles: ["user"] };

function authApp(fetchImpl: FetchLike, cacheSeconds = 60) {
  const auth = new AuthService({
    rcApiUrl: "http://rc.invalid",
    subscriptions: { roomsFor: async () => new Set(["room-a"]) },
    cacheSeconds,
    fetchImpl,
  });
  const app = Fastify();
  registerSearchRoutes(app, {
    basePath: "/rc-search",
    auth,
    client: { search: async () => ({ body: { hits: { total: { value: 0 }, hits: [] }, aggregations: {} } }) },
    alias: "test",
    config,
  });
  return app;
}

describe("error texts (security finding 1)", () => {
  it("an OpenSearch error names no internal addresses to the caller", async () => {
    const client: SearchClient = {
      search: async () => {
        throw new Error("connect ECONNREFUSED 10.0.3.7:9200 - ConnectionError(host 10.0.3.7, index rcsearch-messages)");
      },
    };
    const error = await performSearch({ client, alias: "test", config }, {
      user: user(["room-a"]),
      request: { q: "Invoice" },
    }).catch((thrown: unknown) => thrown as HttpError);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).statusCode).toBe(503);
    expect((error as HttpError).message).not.toContain("10.0.3.7");
    expect((error as HttpError).message).not.toContain("ECONNREFUSED");
    expect((error as HttpError).message).not.toContain("rcsearch-messages");
  });

  it("the HTTP response to an outage carries no internal text", async () => {
    const app = authApp(async () => ({ status: 200, json: async () => validMe }));
    const failing: SearchClient = {
      search: async () => {
        throw new Error("ECONNREFUSED 10.0.3.7:9200");
      },
    };
    const app2 = Fastify();
    registerSearchRoutes(app2, {
      basePath: "/rc-search",
      auth: new AuthService({
        rcApiUrl: "http://rc.invalid",
        subscriptions: { roomsFor: async () => new Set(["room-a"]) },
        cacheSeconds: 0,
        fetchImpl: async () => ({ status: 200, json: async () => validMe }),
      }),
      client: failing,
      alias: "test",
      config,
    });
    const response = await app2.inject({
      method: "POST",
      url: "/rc-search/api/search",
      payload: { "q": "Invoice" },
      headers: { "x-user-id": "u-1", "x-auth-token": "good" },
    });
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain("10.0.3.7");
    expect(response.body).not.toContain("ECONNREFUSED");
    await app.close();
    await app2.close();
  });
});

describe("load amplification on /api/v1/me (security finding 2)", () => {
  it("a rejected token is cached briefly instead of asking Rocket.Chat again", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      return { status: 401, json: async () => ({ status: "error" }) };
    };
    const auth = new AuthService({
      rcApiUrl: "http://rc.invalid",
      subscriptions: { roomsFor: async () => new Set() },
      cacheSeconds: 60,
      fetchImpl,
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await auth.resolveUser({ "x-user-id": "u-1", "x-auth-token": "broken" }).catch(() => undefined);
    }
    expect(calls).toBe(1);
  });

  it("after the short block expires it asks again", async () => {
    let calls = 0;
    let clock = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      return { status: 401, json: async () => ({ status: "error" }) };
    };
    const auth = new AuthService({
      rcApiUrl: "http://rc.invalid",
      subscriptions: { roomsFor: async () => new Set() },
      cacheSeconds: 60,
      fetchImpl,
      now: () => clock,
    });
    await auth.resolveUser({ "x-user-id": "u-1", "x-auth-token": "broken" }).catch(() => undefined);
    clock += 6_000;
    await auth.resolveUser({ "x-user-id": "u-1", "x-auth-token": "broken" }).catch(() => undefined);
    expect(calls).toBe(2);
  });
});

describe("input limits (security findings 3 and 7)", () => {
  it("an oversized search request yields 400 instead of 4000 exclusion clauses", async () => {
    const app = authApp(async () => ({ status: 200, json: async () => validMe }));
    const long = Array.from({ length: 2_000 }, (_unused, index) => `-word${index}`).join(" ");
    const response = await app.inject({
      method: "POST",
      url: `/rc-search/api/search`,
      payload: { "q": `${long}` },
      headers: { "x-user-id": "u-1", "x-auth-token": "good" },
    });
    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it("too many room filters yield 400", async () => {
    const app = authApp(async () => ({ status: 200, json: async () => validMe }));
    const rooms = Array.from({ length: 200 }, (_unused, index) => `room${index}`).join(",");
    const response = await app.inject({
      method: "POST",
      url: `/rc-search/api/search`,
      payload: { "q": "Invoice", rooms: `${rooms}` },
      headers: { "x-user-id": "u-1", "x-auth-token": "good" },
    });
    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it("an unknown has value yields 400 instead of an unfiltered list", async () => {
    const app = authApp(async () => ({ status: 200, json: async () => validMe }));
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/search",
      payload: { "q": "Invoice", has: "banana" },
      headers: { "x-user-id": "u-1", "x-auth-token": "good" },
    });
    expect(response.statusCode).toBe(400);
    await app.close();
  });
});

describe("cursor payload (security finding 5)", () => {
  const fingerprint = queryFingerprint({
    parsed: parseQuery("Invoice"),
    filters: { allowedRoomIds: ["a"], threads: "include" },
    sort: "relevance",
    size: 25,
  });

  it("a cursor with objects in the sort field is rejected", async () => {
    const cursor = encodeCursor({ v: 1, f: fingerprint, s: [{ evil: true }] as unknown[] });
    expect(() => decodeCursor(cursor, fingerprint)).toThrow(HttpError);
  });

  it("a cursor with strings and numbers is accepted", () => {
    const cursor = encodeCursor({ v: 1, f: fingerprint, s: [1.5, "2026-10-01T10:00:00.000Z", "abc"] });
    expect(decodeCursor(cursor, fingerprint)).toEqual([1.5, "2026-10-01T10:00:00.000Z", "abc"]);
  });
});
