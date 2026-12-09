// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Route of the person suggestions (card K-018).
 *
 * What is checked is the interface against a stand-in for the source: sign-in,
 * passing the input on, parameter limits and the own throttle. What the source
 * actually returns is checked by test/users/mongo.integration.test.ts against
 * a real MongoDB.
 */

import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { AuthService, type FetchLike } from "../../src/auth/user.ts";
import { registerUserRoutes, type UserSource, type UserSuggestion } from "../../src/users/routes.ts";

const authFetch: FetchLike = async () => ({
  status: 200,
  json: async () => ({ success: true, _id: "user-1", username: "mira", roles: ["user"] }),
});

const auth = new AuthService({
  rcApiUrl: "http://rc.invalid",
  subscriptions: { roomsFor: async () => new Set(["room-a"]) },
  cacheSeconds: 0,
  fetchImpl: authFetch,
});

const headers = { "x-user-id": "user-1", "x-auth-token": "good" };

interface Call {
  query: string;
  limit: number;
  offset: number;
}

function source(users: UserSuggestion[], calls: Call[] = []): UserSource {
  return {
    suggest: async (_user, query, limit, offset = 0) => {
      calls.push({ query, limit, offset });
      return users.slice(offset, offset + limit);
    },
  };
}

function build(withSource = true, calls: Call[] = []) {
  const app = Fastify();
  registerUserRoutes(app, {
    basePath: "/rc-search",
    auth,
    ...(withSource ? { users: source([{ username: "mira", name: "Mira", sharedRooms: 3 }], calls) } : {}),
  });
  return app;
}

describe("POST /api/users/suggest", () => {
  it("401 without sign-in", async () => {
    const app = build();
    expect((await app.inject({ method: "POST", url: "/rc-search/api/users/suggest", payload: { "q": "mi" } })).statusCode).toBe(401);
    await app.close();
  });

  it("503 without a user source", async () => {
    const app = build(false);
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/users/suggest",
      payload: { "q": "mi" },
      headers,
    });
    expect(response.statusCode).toBe(503);
    await app.close();
  });

  it("returns the suggestions of the source with trimmed input", async () => {
    const calls: Call[] = [];
    const app = build(true, calls);
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/users/suggest",
      payload: { "q": " mi " },
      headers,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ users: [{ username: "mira", name: "Mira", sharedRooms: 3 }] });
    expect(calls).toEqual([{ query: "mi", limit: 50, offset: 0 }]);
    await app.close();
  });

  it("passes a chosen limit on", async () => {
    const calls: Call[] = [];
    const app = build(true, calls);
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/users/suggest",
      payload: { "q": "mi", limit: "3" },
      headers,
    });
    expect(response.statusCode).toBe(200);
    expect(calls).toEqual([{ query: "mi", limit: 3, offset: 0 }]);
    await app.close();
  });

  it("returns the members and the load-more point without input (K-065)", async () => {
    // The chip preloads the list when it expands; without input the member set
    // is the selection. One row more than the page tells the route that there is
    // more to come.
    const calls: Call[] = [];
    const app = build(true, calls);
    const response = await app.inject({ method: "POST", url: "/rc-search/api/users/suggest", headers });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ users: [{ username: "mira", name: "Mira", sharedRooms: 3 }] });
    expect(calls).toEqual([{ query: "", limit: 51, offset: 0 }]);
    await app.close();
  });

  it("sets the load-more point only when the source returns more than the page", async () => {
    const many: UserSuggestion[] = Array.from({ length: 60 }, (_unused, index) => ({
      username: `person-${String(index).padStart(2, "0")}`,
      name: `Person ${String(index).padStart(2, "0")}`,
      sharedRooms: 1,
    }));
    const calls: Call[] = [];
    const app = Fastify();
    registerUserRoutes(app, { basePath: "/rc-search", auth, users: source(many, calls) });

    const first = await app.inject({ method: "POST", url: "/rc-search/api/users/suggest", headers });
    expect(first.json()).toMatchObject({ next: 50 });
    expect((first.json() as { users: unknown[] }).users).toHaveLength(50);

    const second = await app.inject({

      method: "POST",

      url: "/rc-search/api/users/suggest",

      payload: { "offset": "50" },

      headers,

    });
    expect((second.json() as { users: unknown[] }).users).toHaveLength(10);
    expect((second.json() as { next?: number }).next).toBeUndefined();
    expect(calls).toEqual([
      { query: "", limit: 51, offset: 0 },
      { query: "", limit: 51, offset: 50 },
    ]);
    await app.close();
  });

  it("offers no page beyond the offset limit", async () => {
    // The source always returns a full page: that is how the arithmetic shows
    // exactly at the limit (K-065).
    const endless: UserSource = {
      suggest: async (_user, _query, limit, offset = 0) =>
        Array.from({ length: limit }, (_unused, index) => ({
          username: `person-${offset + index}`,
          name: `Person ${offset + index}`,
          sharedRooms: 1,
        })),
    };
    const app = Fastify();
    registerUserRoutes(app, { basePath: "/rc-search", auth, users: endless });
    const capped = await app.inject({
      method: "POST",
      url: "/rc-search/api/users/suggest",
      payload: { "offset": "10000", limit: "50" },
      headers,
    });
    expect((capped.json() as { next?: number }).next, "no offset beyond the limit").toBeUndefined();
    const normal = await app.inject({
      method: "POST",
      url: "/rc-search/api/users/suggest",
      payload: { "offset": "9950", limit: "50" },
      headers,
    });
    expect((normal.json() as { next?: number }).next).toBe(10000);
    await app.close();
  });

  it("rejects an offset together with input", async () => {
    const app = build();
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/users/suggest",
      payload: { "q": "mi", offset: "8" },
      headers,
    });
    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it("rejects input that is too long", async () => {
    const app = build();
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/users/suggest",
      payload: { "q": "a".repeat(101) },
      headers,
    });
    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it("rejects limits outside 1 to 50", async () => {
    const app = build();
    for (const limit of ["0", "51", "many"]) {
      const response = await app.inject({
        method: "POST",
        url: `/rc-search/api/users/suggest`,
        payload: { "q": "mi", limit: `${limit}` },
        headers,
      });
      expect(response.statusCode, `limit=${limit}`).toBe(400);
    }
    await app.close();
  });

  it("rejects unknown parameters", async () => {
    const app = build();
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/users/suggest",
      payload: { "q": "mi", sort: "newest" },
      headers,
    });
    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it("rejects a q that is not text", async () => {
    // A body carries one value per name; the rule that survives from the
    // query-string form is that a non-text value is a 400, not a silent
    // coerce.
    const app = build();
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/users/suggest",
      payload: { "q": 5 },
      headers,
    });
    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it("sets cache-control no-store", async () => {
    // The answer is person-related (shared rooms).
    const app = build();
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/users/suggest",
      payload: { "q": "mi" },
      headers,
    });
    expect(response.headers["cache-control"]).toBe("no-store");
    await app.close();
  });

  it("more than 600 queries per person and minute yield 429", async () => {
    const app = build();
    for (let index = 0; index < 600; index += 1) {
      const response = await app.inject({
        method: "POST",
        url: `/rc-search/api/users/suggest`,
        payload: { "q": `mi${index}` },
        headers,
      });
      expect(response.statusCode).toBe(200);
    }
    const blocked = await app.inject({
      method: "POST",
      url: "/rc-search/api/users/suggest",
      payload: { "q": "mi" },
      headers,
    });
    expect(blocked.statusCode).toBe(429);
    await app.close();
  });
});
