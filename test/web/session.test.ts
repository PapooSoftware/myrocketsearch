// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Session token in the loader (K-016 L4).
 *
 * The loader exchanges the Rocket.Chat token exactly once for an own, short-lived
 * one and puts it into the sessionStorage. After that every request carries this
 * token; the Rocket.Chat token only serves the renewal. What is checked is the
 * exchange, the reuse, the renewal after 401 and the invalidation — with an
 * imitated interface, without a network.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionClient, SESSION_STORAGE_KEY } from "../../web/loader/session.ts";

interface Answer {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

function answer(status: number, body: unknown): Answer {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

describe("createSessionClient", () => {
  let calls: Array<{ url: string; method: string; headers: Record<string, string> }>;

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    calls = [];
  });

  function meteor(): void {
    window.localStorage.setItem("Meteor.userId", "u1");
    window.localStorage.setItem("Meteor.loginToken", "MeteorToken");
  }

  function client(handler: (call: { url: string; method: string }) => Answer) {
    return createSessionClient({
      basePath: "/rc-search",
      localStorage: window.localStorage,
      sessionStorage: window.sessionStorage,
      now: () => 1_000,
      fetchImpl: async (url, init) => {
        const call = { url, method: init?.method ?? "GET", headers: (init?.headers ?? {}) as Record<string, string> };
        calls.push(call);
        return handler(call);
      },
    });
  }

  it("exchanges the Rocket.Chat token once and sends it only on the exchange", async () => {
    meteor();
    const sessions = client((call) =>
      call.method === "POST"
        ? answer(200, { token: "rcs1.own", userId: "u1", expiresAt: 1_000_000 })
        : answer(200, { total: 0, rooms: [] }),
    );

    const first = await sessions.ensure();
    const second = await sessions.ensure();

    expect(first).toEqual({ userId: "u1", token: "rcs1.own" });
    expect(second).toEqual(first);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("/rc-search/api/session");
    expect(calls[0]?.headers["x-auth-token"]).toBe("MeteorToken");
    expect(JSON.parse(window.sessionStorage.getItem(SESSION_STORAGE_KEY) ?? "{}")).toMatchObject({
      userId: "u1",
      token: "rcs1.own",
    });
  });

  it("renews an expired own token", async () => {
    meteor();
    window.sessionStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({ userId: "u1", token: "rcs1.old", expiresAt: 500 }),
    );
    const sessions = client(() => answer(200, { token: "rcs1.new", userId: "u1", expiresAt: 2_000_000 }));

    expect(await sessions.ensure()).toEqual({ userId: "u1", token: "rcs1.new" });
    expect(calls).toHaveLength(1);
  });

  it("without a Rocket.Chat token the login stays empty and there is no call", async () => {
    const sessions = client(() => answer(200, {}));
    expect(await sessions.ensure()).toEqual({});
    expect(calls).toHaveLength(0);
  });


  it("invalidates the own token and clears the storage", async () => {
    meteor();
    const sessions = client((call) => {
      if (call.method === "POST") return answer(200, { token: "rcs1.own", userId: "u1", expiresAt: 2_000_000 });
      return answer(204, undefined);
    });
    await sessions.ensure();

    await sessions.revoke();

    const revoke = calls.find((call) => call.method === "DELETE");
    expect(revoke?.headers["x-auth-token"]).toBe("rcs1.own");
    expect(window.sessionStorage.getItem(SESSION_STORAGE_KEY)).toBeNull();
  });

  it("stays with the Rocket.Chat token when the exchange fails", async () => {
    meteor();
    const sessions = client(() => answer(503, {}));
    expect(await sessions.ensure()).toEqual({ userId: "u1", token: "MeteorToken" });
  });

  it("sends the current state without an own token", () => {
    const sessions = client(() => answer(200, {}));
    expect(sessions.current()).toEqual({});
  });

  it("shares concurrent exchange attempts", async () => {
    meteor();
    const sessions = client(() => answer(200, { token: "rcs1.own", userId: "u1", expiresAt: 2_000_000 }));

    const [a, b, c] = await Promise.all([sessions.ensure(), sessions.ensure(), sessions.ensure()]);

    expect(a).toEqual(b);
    expect(b).toEqual(c);
    expect(calls.filter((call) => call.method === "POST"), "exactly one exchange").toHaveLength(1);
  });

  it("discards the own token when the person is logged out", async () => {
    // Card K-016 L4: the token hangs on the login. Without Meteor.userId the
    // person is logged out; a token that keeps running would be access after the
    // logout (review finding 02.12.2026).
    meteor();
    const sessions = client((call) =>
      call.method === "POST"
        ? answer(200, { token: "rcs1.own", userId: "u1", expiresAt: 2_000_000 })
        : answer(204, undefined),
    );
    expect(await sessions.ensure()).toEqual({ userId: "u1", token: "rcs1.own" });

    window.localStorage.clear();

    expect(sessions.current(), "no token after the logout").toEqual({});
    expect(window.sessionStorage.getItem(SESSION_STORAGE_KEY)).toBeNull();
    const revoke = calls.find((call) => call.method === "DELETE");
    expect(revoke?.headers["x-auth-token"], "invalidated at the service").toBe("rcs1.own");
  });

  it("discards the own token when another person logs in", async () => {
    meteor();
    const sessions = client((call) =>
      call.method === "POST"
        ? answer(200, {
            token: `rcs1.${call.headers["x-user-id"]}`,
            userId: call.headers["x-user-id"],
            expiresAt: 2_000_000,
          })
        : answer(204, undefined),
    );
    await sessions.ensure();

    window.localStorage.setItem("Meteor.userId", "u2");
    window.localStorage.setItem("Meteor.loginToken", "MeteorTokenU2");

    expect(sessions.current().token, "no longer the token of the previous person").not.toBe("rcs1.u1");
    expect(calls.some((call) => call.method === "DELETE" && call.headers["x-auth-token"] === "rcs1.u1")).toBe(true);
    expect(await sessions.ensure(), "the new person gets their own").toEqual({ userId: "u2", token: "rcs1.u2" });
  });

  it("does not ask anew on every key press after a rejected exchange", async () => {
    meteor();
    const sessions = client(() => answer(401, { message: "rejected" }));

    expect(await sessions.ensure()).toEqual({ userId: "u1", token: "MeteorToken" });
    expect(await sessions.ensure()).toEqual({ userId: "u1", token: "MeteorToken" });

    expect(calls.filter((call) => call.method === "POST"), "a lock instead of a call per key press").toHaveLength(1);
  });

  it("names the expiry of the own token for the renewal", async () => {
    meteor();
    const sessions = client(() => answer(200, { token: "rcs1.own", userId: "u1", expiresAt: 901_000 }));
    expect(sessions.expiresAt(), "no expiry without a token").toBeUndefined();
    await sessions.ensure();
    expect(sessions.expiresAt()).toBe(901_000);
  });

  // Silent duty: the test run should see no unhandled errors.
});
