// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Short-lived session token of the search service (K-016 L4).
 *
 * What is checked is what the store decides on its own: issuing, resolving,
 * expiry, rejecting a token of another person and invalidation.
 * The facade next to it accepts both kinds of sign-in — the own token and
 * the one from Rocket.Chat — so that existing callers keep working.
 */

import { describe, expect, it } from "vitest";
import type { UserContext } from "../../src/auth/user.ts";
import {
  createSessionAuthorizer,
  isSessionToken,
  SESSION_TOKEN_PREFIX,
  SessionStore,
  type SessionResolver,
} from "../../src/header/session.ts";
import { HttpError } from "../../src/http/errors.ts";

const context = (userId: string): UserContext => ({
  userId,
  username: `name-${userId}`,
  roles: ["user"],
  allowedRoomIds: new Set([`room-${userId}`]),
});

describe("SessionStore", () => {
  it("issues a token with id, person and expiry", () => {
    const store = new SessionStore({ ttlSeconds: 900, now: () => 1_000 });
    const issued = store.issue(context("u1"));

    expect(issued.token.startsWith(SESSION_TOKEN_PREFIX)).toBe(true);
    expect(issued.userId).toBe("u1");
    expect(issued.expiresAt).toBe(1_000 + 900_000);
    expect(isSessionToken(issued.token)).toBe(true);
    expect(isSessionToken("MeteorLoginToken")).toBe(false);
  });

  it("returns the same context for person and token", () => {
    const store = new SessionStore({ ttlSeconds: 60, now: () => 0 });
    const issued = store.issue(context("u1"));
    const resolved = store.resolve("u1", issued.token);

    expect(resolved?.userId).toBe("u1");
    expect(resolved?.username).toBe("name-u1");
    expect([...(resolved?.allowedRoomIds ?? [])]).toEqual(["room-u1"]);
  });

  it("rejects the token of another person", () => {
    const store = new SessionStore({ ttlSeconds: 60, now: () => 0 });
    const issued = store.issue(context("u1"));

    expect(store.resolve("u2", issued.token)).toBeUndefined();
  });

  it("lets an expired token expire", () => {
    let now = 0;
    const store = new SessionStore({ ttlSeconds: 60, now: () => now });
    const issued = store.issue(context("u1"));

    now = 60_000;
    expect(store.resolve("u1", issued.token)).toBeUndefined();
  });

  it("invalidates a token", () => {
    const store = new SessionStore({ ttlSeconds: 60, now: () => 0 });
    const issued = store.issue(context("u1"));

    expect(store.revoke(issued.token)).toBe(true);
    expect(store.resolve("u1", issued.token)).toBeUndefined();
    expect(store.revoke(issued.token)).toBe(false);
  });

  it("does not know a foreign token", () => {
    const store = new SessionStore({ ttlSeconds: 60, now: () => 0 });
    expect(store.resolve("u1", `${SESSION_TOKEN_PREFIX}unknown`)).toBeUndefined();
  });

  it("clears expired entries before they evict a valid one", () => {
    // Without this clearing the oldest ENTRY would fall when the table is full,
    // even if it expired long ago — and a still valid token could go with it
    // (review finding 02.12.2026).
    let now = 0;
    const store = new SessionStore({ ttlSeconds: 10, now: () => now, maxEntries: 2 });
    const expired = store.issue(context("a"));
    now = 11_000;
    const valid = store.issue(context("b"));
    const another = store.issue(context("c"));

    expect(store.resolve("a", expired.token)).toBeUndefined();
    expect(store.resolve("b", valid.token)?.userId, "the valid one stays").toBe("b");
    expect(store.resolve("c", another.token)?.userId).toBe("c");
  });

  it("keeps the number of entries bounded", () => {
    const store = new SessionStore({ ttlSeconds: 60, now: () => 0, maxEntries: 2 });
    const first = store.issue(context("a"));
    const second = store.issue(context("b"));
    const third = store.issue(context("c"));

    // The oldest entry falls first; the two younger ones stay.
    expect(store.resolve("a", first.token)).toBeUndefined();
    expect(store.resolve("b", second.token)?.userId).toBe("b");
    expect(store.resolve("c", third.token)?.userId).toBe("c");
  });
});

describe("createSessionAuthorizer", () => {
  const base = (calls: string[], ips: Array<string | undefined> = []): SessionResolver => ({
    async resolveUser(headers, clientIp) {
      calls.push(String(headers["x-auth-token"]));
      ips.push(clientIp);
      return context("rc-token-person");
    },
  });

  it("accepts the own token without asking Rocket.Chat", async () => {
    const store = new SessionStore({ ttlSeconds: 60, now: () => 0 });
    const issued = store.issue(context("u1"));
    const calls: string[] = [];
    const authorize = createSessionAuthorizer(base(calls), store);

    const user = await authorize.resolveUser({ "x-user-id": "u1", "x-auth-token": issued.token });
    expect(user.userId).toBe("u1");
    expect(calls).toEqual([]);
  });

  it("passes a Rocket.Chat token on to the previous path", async () => {
    const store = new SessionStore({ ttlSeconds: 60, now: () => 0 });
    const calls: string[] = [];
    const authorize = createSessionAuthorizer(base(calls), store);

    const user = await authorize.resolveUser({ "x-user-id": "u1", "x-auth-token": "MeteorToken" });
    expect(user.userId).toBe("rc-token-person");
    expect(calls).toEqual(["MeteorToken"]);
  });

  it("passes the connection address on so that the limit for rejected sign-ins applies", async () => {
    // Without it both counters from src/auth/user.ts would be ineffective on all
    // routes of the facade: a stranger could use up the quota at Rocket.Chat
    // with changing tokens (review finding K-023).
    const store = new SessionStore({ ttlSeconds: 60, now: () => 0 });
    const calls: string[] = [];
    const ips: Array<string | undefined> = [];
    const authorize = createSessionAuthorizer(base(calls, ips), store);

    await authorize.resolveUser({ "x-user-id": "u1", "x-auth-token": "MeteorToken" }, "203.0.113.10");
    expect(ips).toEqual(["203.0.113.10"]);
  });

  it("rejects an unknown own token instead of passing it on", async () => {
    const store = new SessionStore({ ttlSeconds: 60, now: () => 0 });
    const calls: string[] = [];
    const authorize = createSessionAuthorizer(base(calls), store);

    await expect(
      authorize.resolveUser({ "x-user-id": "u1", "x-auth-token": `${SESSION_TOKEN_PREFIX}wrong` }),
    ).rejects.toBeInstanceOf(HttpError);
    expect(calls).toEqual([]);
  });

  it("rejects an expired own token", async () => {
    let now = 0;
    const store = new SessionStore({ ttlSeconds: 60, now: () => now });
    const issued = store.issue(context("u1"));
    now = 60_000;
    const authorize = createSessionAuthorizer(base([]), store);

    await expect(
      authorize.resolveUser({ "x-user-id": "u1", "x-auth-token": issued.token }),
    ).rejects.toMatchObject({ statusCode: 401 });
  });
});
