// SPDX-License-Identifier: AGPL-3.0-only

import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { MemoryStore } from "../../src/config/store.ts";
import { registerClientRoutes, type ClientConfig } from "../../src/client/routes.ts";
import type { AuthService, UserContext } from "../../src/auth/user.ts";
import { HttpError } from "../../src/http/errors.ts";

const config: ClientConfig = {
  displayMode: "overlay",
  enterBehavior: "button",
  shortcut: "Strg+Umschalt+F",
  language: "de",
  filters: { rooms: true, authors: true, time: true, attachments: true, threads: true, sort: true, defaultSort: "relevance", agePresets: [7, 30, 365], order: ["rooms", "authors", "time", "attachments", "threads", "sort"] },
  facets: true,
  suggestions: true,
};

function build(resolve?: () => Promise<UserContext>) {
  const state = new MemoryStore();
  const app = Fastify();
  const seen: Array<{ headers: unknown; clientIp: string | undefined }> = [];
  const auth: Pick<AuthService, "resolveUser"> = {
    async resolveUser(headers, clientIp) {
      seen.push({ headers, clientIp });
      if (resolve) return resolve();
      return { userId: "u1", username: "mira", roles: [], allowedRoomIds: new Set<string>() };
    },
  };
  registerClientRoutes(app, { basePath: "/rc-search", state, config: () => config, auth });
  return { app, state, seen };
}

function denied(): Promise<UserContext> {
  return Promise.reject(new HttpError(401, "Sign-in missing: X-User-Id and X-Auth-Token are required.", "unauthorized"));
}

describe("Loader endpoints", () => {
  it("GET config returns the display configuration without sign-in", async () => {
    const { app } = build();
    const response = await app.inject({ url: "/rc-search/api/client/config" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ displayMode: "overlay", enterBehavior: "button", filters: { rooms: true } });
    await app.close();
  });

  it("POST anchor remembers the anchor detection", async () => {
    const { app, state } = build();
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/client/anchor",
      payload: { anchorFound: false, mode: "overlay" },
    });
    expect(response.statusCode).toBe(200);
    const stored = JSON.parse(state.get("client.anchor") ?? "{}") as { anchorFound: boolean; mode: string };
    expect(stored.anchorFound).toBe(false);
    expect(stored.mode).toBe("overlay");
    await app.close();
  });

  it("rejects a report without a boolean anchorFound or with an unknown mode", async () => {
    const { app } = build();
    expect((await app.inject({ method: "POST", url: "/rc-search/api/client/anchor", payload: { anchorFound: "yes" } })).statusCode).toBe(400);
    // An unknown mode is not taken over, the report itself is valid.
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/client/anchor",
      payload: { anchorFound: true, mode: "evil" },
    });
    expect(response.statusCode).toBe(200);
    await app.close();
  });

  it("limits write reports per address", async () => {
    const { app } = build();
    let last = 0;
    for (let index = 0; index < 12; index += 1) {
      const response = await app.inject({
        method: "POST",
        url: "/rc-search/api/client/anchor",
        payload: { anchorFound: true, mode: "overlay" },
      });
      last = response.statusCode;
    }
    // Ten reports per minute are allowed, the eleventh no longer.
    expect(last).toBe(429);
    await app.close();
  });

  it("also limits the fetches of the configuration per address", async () => {
    const { app } = build();
    let last = 0;
    let firstBlocked = 0;
    // The limit lies far above human use (the loader reads the configuration on
    // every load, behind a proxy everyone shares the bucket), but it applies.
    for (let index = 1; index <= 3001; index += 1) {
      const response = await app.inject({ url: "/rc-search/api/client/config" });
      if (response.statusCode === 429 && firstBlocked === 0) firstBlocked = index;
      last = response.statusCode;
    }
    expect(firstBlocked, "the 3001st request in the minute is rejected").toBe(3001);
    expect(last).toBe(429);
    await app.close();
  });
});

describe("Language of the display configuration (K-030)", () => {
  it("takes the account language when a sign-in comes along", async () => {
    const { app, seen } = build(async () => ({
      userId: "u1",
      username: "mira",
      roles: [],
      allowedRoomIds: new Set<string>(),
      language: "en",
    }));
    const response = await app.inject({
      url: "/rc-search/api/client/config",
      headers: { "x-user-id": "u1", "x-auth-token": "t1" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().language, "English from the account").toBe("en");
    expect(seen, "the sign-in is checked").toHaveLength(1);
    // The answer now depends on the person: a cache has to separate it
    // per id.
    expect(response.headers.vary).toContain("x-user-id");
    // The answer hangs on the person: no shared cache may hand it to someone
    // else (security check 03.12.2026).
    expect(response.headers["cache-control"]).toContain("private");
    await app.close();
  });

  it("answers without sign-in with the setting and asks nobody", async () => {
    const { app, seen } = build();
    const response = await app.inject({ url: "/rc-search/api/client/config" });
    expect(response.statusCode).toBe(200);
    expect(response.json().language, "ui.language").toBe("de");
    expect(seen, "no call of the sign-in check without headers").toHaveLength(0);
    await app.close();
  });

  it("stays with the setting when the sign-in is rejected", async () => {
    const { app } = build(denied);
    const response = await app.inject({
      url: "/rc-search/api/client/config",
      headers: { "x-user-id": "u1", "x-auth-token": "expired" },
    });
    expect(response.statusCode, "a rejected sign-in does not tip the configuration").toBe(200);
    expect(response.json().language).toBe("de");
    await app.close();
  });

  it("falls back to the setting on an unknown account language", async () => {
    const { app } = build(async () => ({
      userId: "u1",
      username: "mira",
      roles: [],
      allowedRoomIds: new Set<string>(),
      language: "fr",
    }));
    const response = await app.inject({
      url: "/rc-search/api/client/config",
      headers: { "x-user-id": "u1", "x-auth-token": "t1" },
    });
    expect(response.json().language, "only de and en are maintained").toBe("de");
    await app.close();
  });
});

describe("Session check of the start path (K-023)", () => {
  it("answers 200 with the person when the sign-in holds, and passes the headers on", async () => {
    const { app, seen } = build();
    const response = await app.inject({
      method: "GET",
      url: "/rc-search/api/client/session",
      headers: { "x-user-id": "u1", "x-auth-token": "t1" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true, userId: "u1" });
    // The route decides nothing itself: it hands the headers unchanged to the
    // sign-in check, and the connection address belongs to that (limits
    // for rejected sign-ins).
    expect(seen).toHaveLength(1);
    expect(seen[0]?.headers).toMatchObject({ "x-user-id": "u1", "x-auth-token": "t1" });
    expect(seen[0]?.clientIp).toBe("127.0.0.1");
    // The answer is the state of exactly this second.
    expect(response.headers["cache-control"]).toBe("no-store");
    await app.close();
  });

  it("answers 401 when the sign-in is missing or expired — without caching", async () => {
    const { app } = build(denied);
    const response = await app.inject({ method: "GET", url: "/rc-search/api/client/session" });
    expect(response.statusCode).toBe(401);
    // No cache may hold on to the rejection either.
    expect(response.headers["cache-control"]).toBe("no-store");
    await app.close();
  });
});
