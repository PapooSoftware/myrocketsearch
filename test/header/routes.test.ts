// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Routes of the header area (K-006 and K-016 L4): issue session tokens, renew
 * them, invalidate them; hit count per room for the menu.
 *
 * The upfront check replaces the sources: AuthService without network, OpenSearch
 * without nodes. What is checked is the path from the header to the answer, not the search logic.
 */

import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import type { UserContext } from "../../src/auth/user.ts";
import { createSessionAuthorizer, isSessionToken, SESSION_TOKEN_PREFIX, SessionStore } from "../../src/header/session.ts";
import { registerHeaderRoutes } from "../../src/header/routes.ts";
import { HttpError } from "../../src/http/errors.ts";
import type { RoomSource } from "../../src/rooms/routes.ts";
import type { SearchClient } from "../../src/search/query.ts";

const USER: UserContext = {
  userId: "u1",
  username: "mira",
  roles: ["user"],
  allowedRoomIds: new Set(["r1"]),
};

const rooms: RoomSource = {
  listFor: async () => [],
  listByIds: async () => [{ id: "r1", name: "Sales", type: "c" }],
};

const search: SearchClient = {
  async search() {
    return {
      body: {
        hits: { total: { value: 3 } },
        aggregations: { rooms: { buckets: [{ key: "r1", doc_count: 3 }] } },
      },
    };
  },
};

const baseAuth = {
  async resolveUser(headers: Record<string, string | string[] | undefined>): Promise<UserContext> {
    // Like the real AuthService: no token, no sign-in.
    if (headers["x-auth-token"] === undefined) {
      throw new HttpError(401, "Sign-in missing: X-User-Id and X-Auth-Token are required.", "unauthorized");
    }
    return USER;
  },
};

const rejectingAuth = {
  async resolveUser(): Promise<UserContext> {
    throw new HttpError(401, "Sign-in missing: X-User-Id and X-Auth-Token are required.", "unauthorized");
  },
};

function build(options: { auth?: typeof baseAuth; withSearch?: boolean; withRooms?: boolean } = {}) {
  const sessions = new SessionStore({ ttlSeconds: 900, now: () => 1_000 });
  const app = Fastify();
  registerHeaderRoutes(app, {
    basePath: "/rc-search",
    auth: options.auth ?? baseAuth,
    authorize: createSessionAuthorizer(baseAuth, sessions),
    sessions,
    ...(options.withSearch === false ? {} : { search }),
    ...(options.withRooms === false ? {} : { rooms }),
    alias: "alias",
  });
  return { app, sessions };
}

describe("POST /api/session", () => {
  it("401 without sign-in", async () => {
    const { app } = build({ auth: rejectingAuth });
    const response = await app.inject({ method: "POST", url: "/rc-search/api/session" });
    expect(response.statusCode).toBe(401);
    await app.close();
  });

  it("exchanges a Rocket.Chat token for its own short-lived one", async () => {
    const { app } = build();
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/session",
      headers: { "x-user-id": "u1", "x-auth-token": "MeteorToken" },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { token: string; userId: string; expiresAt: number };
    expect(body.userId).toBe("u1");
    expect(isSessionToken(body.token) && body.token.startsWith(SESSION_TOKEN_PREFIX)).toBe(true);
    expect(body.expiresAt).toBe(1_000 + 900_000);
    await app.close();
  });

  it("renews through a second call (new token, same person)", async () => {
    const { app } = build();
    const headers = { "x-user-id": "u1", "x-auth-token": "MeteorToken" };
    const first = (await app.inject({ method: "POST", url: "/rc-search/api/session", headers })).json() as {
      token: string;
    };
    const second = (await app.inject({ method: "POST", url: "/rc-search/api/session", headers })).json() as {
      token: string;
    };

    expect(second.token).not.toBe(first.token);
    await app.close();
  });
});

describe("DELETE /api/session", () => {
  it("invalidates the own token", async () => {
    const { app, sessions } = build();
    const issued = sessions.issue(USER);

    const response = await app.inject({
      method: "DELETE",
      url: "/rc-search/api/session",
      headers: { "x-user-id": "u1", "x-auth-token": issued.token },
    });
    expect(response.statusCode).toBe(204);
    expect(sessions.resolve("u1", issued.token)).toBeUndefined();
    await app.close();
  });

  it("leaves a foreign token untouched", async () => {
    const { app } = build();
    const response = await app.inject({
      method: "DELETE",
      url: "/rc-search/api/session",
      headers: { "x-user-id": "u1", "x-auth-token": "MeteorToken" },
    });
    expect(response.statusCode).toBe(204);
    await app.close();
  });
});

describe("POST /api/header/rooms", () => {
  it("401 without sign-in", async () => {
    const { app } = build();
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/header/rooms",
      payload: { q: "invoice" },
    });
    expect(response.statusCode).toBe(401);
    await app.close();
  });

  it("accepts the own session token", async () => {
    const { app, sessions } = build();
    const issued = sessions.issue(USER);
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/header/rooms",
      payload: { q: "invoice" },
      headers: { "x-user-id": "u1", "x-auth-token": issued.token },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      total: 3,
      rooms: [{ id: "r1", name: "Sales", type: "c", count: 3 }],
    });
    await app.close();
  });

  it("503 without search source", async () => {
    const { app, sessions } = build({ withSearch: false });
    const issued = sessions.issue(USER);
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/header/rooms",
      payload: { q: "x" },
      headers: { "x-user-id": "u1", "x-auth-token": issued.token },
    });
    expect(response.statusCode).toBe(503);
    await app.close();
  });

  it("rejects a term that is too long", async () => {
    const { app, sessions } = build();
    const issued = sessions.issue(USER);
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/header/rooms",
      payload: { q: "x".repeat(513) },
      headers: { "x-user-id": "u1", "x-auth-token": issued.token },
    });
    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it("the old GET form answers 405 instead of reading the query string", async () => {
    // 2.0.0: the term must not stand in an address — it would land in the
    // access log of the proxy.
    const { app } = build();
    const response = await app.inject({ url: "/rc-search/api/header/rooms?q=gehalt" });
    expect(response.statusCode).toBe(405);
    expect(JSON.stringify(response.json())).not.toContain("gehalt");
    await app.close();
  });

  it("rejects a term that is not text", async () => {
    const { app, sessions } = build();
    const issued = sessions.issue(USER);
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/header/rooms",
      payload: { q: 5 },
      headers: { "x-user-id": "u1", "x-auth-token": issued.token },
    });
    expect(response.statusCode).toBe(400);
    await app.close();
  });
});

describe("Limits and headers of the header routes", () => {
  it("limits session requests per person", async () => {
    // Without a limit a signed-in person can flood the session store and
    // evict foreign tokens (security finding 02.12.2026).
    const { app } = build();
    for (let i = 0; i < 10; i += 1) {
      const allowed = await app.inject({
        method: "POST",
        url: "/rc-search/api/session",
        headers: { "x-auth-token": "rc" },
      });
      expect(allowed.statusCode).toBe(200);
    }
    const blocked = await app.inject({
      method: "POST",
      url: "/rc-search/api/session",
      headers: { "x-auth-token": "rc" },
    });
    expect(blocked.statusCode, "the eleventh request is rejected").toBe(429);
    await app.close();
  });

  it("limits room hits per person", async () => {
    const { app, sessions } = build();
    const issued = sessions.issue(USER);
    const headers = { "x-user-id": "u1", "x-auth-token": issued.token };
    for (let i = 0; i < 300; i += 1) {
      const allowed = await app.inject({ method: "POST", url: "/rc-search/api/header/rooms", payload: { q: "x" }, headers });
      expect(allowed.statusCode).toBe(200);
    }
    const blocked = await app.inject({ method: "POST", url: "/rc-search/api/header/rooms", payload: { q: "x" }, headers });
    expect(blocked.statusCode).toBe(429);
    await app.close();
  });

  it("does not let sign-in and room hits be cached", async () => {
    const { app, sessions } = build();
    const issued = sessions.issue(USER);
    const exchange = await app.inject({
      method: "POST",
      url: "/rc-search/api/session",
      headers: { "x-auth-token": "rc" },
    });
    expect(exchange.statusCode).toBe(200);
    expect(exchange.headers["cache-control"]).toBe("no-store");

    const rooms = await app.inject({
      method: "POST",
      url: "/rc-search/api/header/rooms",
      payload: { q: "x" },
      headers: { "x-user-id": "u1", "x-auth-token": issued.token },
    });
    expect(rooms.statusCode).toBe(200);
    expect(rooms.headers["cache-control"]).toBe("no-store");
    await app.close();
  });
});
