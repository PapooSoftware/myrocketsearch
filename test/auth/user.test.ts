// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { AuthService, requireAdmin, type FetchLike, type SubscriptionSource } from "../../src/auth/user.ts";
import { HttpError } from "../../src/http/errors.ts";

/** Answer of a modelled /api/v1/me. */
function meResponse(body: unknown, status = 200): Awaited<ReturnType<FetchLike>> {
  return { status, json: async () => body };
}

function fakeFetch(answer: () => Promise<Awaited<ReturnType<FetchLike>>>): {
  fetchImpl: FetchLike;
  calls: Array<{ url: string; headers: Record<string, string> }>;
} {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
    return await answer();
  };
  return { fetchImpl, calls };
}

function fixedSource(rooms: Record<string, string[]>): SubscriptionSource {
  return {
    async roomsFor(userId) {
      return new Set(rooms[userId] ?? []);
    },
  };
}

/** HTTP status of the thrown exception; fails when none is thrown. */
async function statusOf(promise: Promise<unknown>): Promise<number> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(HttpError);
    return (error as HttpError).statusCode;
  }
  throw new Error("expected an exception, none was thrown");
}

const validMe = {
  success: true,
  _id: "user-1",
  username: "mira",
  roles: ["user"],
};

type ServiceOptions = ConstructorParameters<typeof AuthService>[0];

function service(overrides: Partial<ServiceOptions> = {}): AuthService {
  const { fetchImpl } = fakeFetch(() => Promise.resolve(meResponse(validMe)));
  return new AuthService({
    rcApiUrl: "http://rc.invalid",
    subscriptions: fixedSource({ "user-1": ["room-a", "room-b"] }),
    cacheSeconds: 60,
    fetchImpl,
    ...overrides,
  });
}

describe("resolveUser (Task 3.1)", () => {
  it("without sign-in headers the service answers 401", async () => {
    expect(await statusOf(service().resolveUser({}))).toBe(401);
  });

  it("an invalid token yields 401", async () => {
    const { fetchImpl, calls } = fakeFetch(() => Promise.resolve(meResponse({ status: "error" }, 401)));
    const auth = service({ fetchImpl });
    expect(await statusOf(auth.resolveUser({ "x-user-id": "user-1", "x-auth-token": "broken" }))).toBe(401);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://rc.invalid/api/v1/me");
    expect(calls[0]?.headers["X-User-Id"]).toBe("user-1");
    expect(calls[0]?.headers["X-Auth-Token"]).toBe("broken");
  });

  it("a valid token returns id, name, roles and the rooms of the memberships", async () => {
    const ctx = await service().resolveUser({ "x-user-id": "user-1", "x-auth-token": "good" });
    expect(ctx.userId).toBe("user-1");
    expect(ctx.username).toBe("mira");
    expect(ctx.roles).toEqual(["user"]);
    expect([...ctx.allowedRoomIds].sort()).toEqual(["room-a", "room-b"]);
  });

  it("headers are recognised regardless of their spelling", async () => {
    const ctx = await service().resolveUser({ "X-User-Id": "user-1", "X-Auth-Token": "good" });
    expect(ctx.userId).toBe("user-1");
  });

  it("takes the account language from /me and leaves it empty when the account has none", async () => {
    const { fetchImpl } = fakeFetch(() =>
      Promise.resolve(meResponse({ ...validMe, language: "en" })),
    );
    const withLanguage = await service({ fetchImpl }).resolveUser({ "x-user-id": "user-1", "x-auth-token": "good" });
    expect(withLanguage.language, "account language").toBe("en");

    const { fetchImpl: emptyFetch } = fakeFetch(() =>
      Promise.resolve(meResponse({ ...validMe, language: "" })),
    );
    const withoutLanguage = await service({ fetchImpl: emptyFetch }).resolveUser({
      "x-user-id": "user-1",
      "x-auth-token": "good",
    });
    expect(withoutLanguage.language, "an empty account language is not a choice").toBeUndefined();
  });

  it("an unreachable Rocket.Chat yields 503, not 401", async () => {
    // 401 would mean "your sign-in is wrong" — and that would be a lie about
    // the cause: the sign-in can be fine, the service just does not answer.
    const { fetchImpl } = fakeFetch(() => Promise.reject(new Error("ECONNREFUSED")));
    expect(await statusOf(service({ fetchImpl }).resolveUser({ "x-user-id": "user-1", "x-auth-token": "good" }))).toBe(
      503,
    );
  });

  it("an answer without an id counts as an invalid sign-in", async () => {
    const { fetchImpl } = fakeFetch(() => Promise.resolve(meResponse({ success: true })));
    expect(await statusOf(service({ fetchImpl }).resolveUser({ "x-user-id": "user-1", "x-auth-token": "good" }))).toBe(
      401,
    );
  });

  it("when the roles are missing in the answer, the role list stays empty", async () => {
    const { fetchImpl } = fakeFetch(() => Promise.resolve(meResponse({ success: true, _id: "user-1", username: "mira" })));
    const ctx = await service({ fetchImpl }).resolveUser({ "x-user-id": "user-1", "x-auth-token": "good" });
    expect(ctx.roles).toEqual([]);
  });
});

describe("Cache (Task 3.2)", () => {
  it("within cacheSeconds /api/v1/me is not asked again", async () => {
    const { fetchImpl, calls } = fakeFetch(() => Promise.resolve(meResponse(validMe)));
    const auth = service({ fetchImpl });
    await auth.resolveUser({ "x-user-id": "user-1", "x-auth-token": "good" });
    await auth.resolveUser({ "x-user-id": "user-1", "x-auth-token": "good" });
    expect(calls).toHaveLength(1);
  });

  it("after cacheSeconds expires it is asked again", async () => {
    let clock = 1_000;
    const { fetchImpl, calls } = fakeFetch(() => Promise.resolve(meResponse(validMe)));
    const auth = service({ fetchImpl, cacheSeconds: 2, now: () => clock });
    await auth.resolveUser({ "x-user-id": "user-1", "x-auth-token": "good" });
    clock += 2_500;
    await auth.resolveUser({ "x-user-id": "user-1", "x-auth-token": "good" });
    expect(calls).toHaveLength(2);
  });

  it("another token of the same person is not served from the cache", async () => {
    // Otherwise a revoked token would survive until the entry created by a
    // valid token expires.
    const { fetchImpl, calls } = fakeFetch(() => Promise.resolve(meResponse(validMe)));
    const auth = service({ fetchImpl });
    await auth.resolveUser({ "x-user-id": "user-1", "x-auth-token": "good" });
    await auth.resolveUser({ "x-user-id": "user-1", "x-auth-token": "other" });
    expect(calls).toHaveLength(2);
  });

  it("cacheSeconds 0 switches the cache off", async () => {
    const { fetchImpl, calls } = fakeFetch(() => Promise.resolve(meResponse(validMe)));
    const auth = service({ fetchImpl, cacheSeconds: 0 });
    await auth.resolveUser({ "x-user-id": "user-1", "x-auth-token": "good" });
    await auth.resolveUser({ "x-user-id": "user-1", "x-auth-token": "good" });
    expect(calls).toHaveLength(2);
  });
});

describe("requireAdmin (Task 3.1)", () => {
  it("lets a person with the matching role through", () => {
    expect(() =>
      requireAdmin({ userId: "u", username: "mira", roles: ["admin", "user"], allowedRoomIds: new Set() }, ["admin"]),
    ).not.toThrow();
  });

  it("throws 403 without the matching role", () => {
    expect(() =>
      requireAdmin({ userId: "u", username: "mira", roles: ["user"], allowedRoomIds: new Set() }, ["admin"]),
    ).toThrow(HttpError);
  });
});

describe("Blocklist in the user context (K-016 L7)", () => {
  const blockedSource = (ids: string[]): { blockedUserIds: (userId: string) => Promise<Set<string>>; calls: string[] } => {
    const calls: string[] = [];
    return {
      calls,
      async blockedUserIds(userId: string) {
        calls.push(userId);
        return new Set(ids);
      },
    };
  };

  it("takes over the blocklist of the person", async () => {
    const source = blockedSource(["blocked-1"]);
    const user = await service({ blocks: source }).resolveUser({ "x-user-id": "user-1", "x-auth-token": "good" });
    expect([...(user.blockedUserIds ?? [])]).toEqual(["blocked-1"]);
    expect(source.calls).toEqual(["user-1"]);
  });

  it("without a source the field stays empty instead of throwing", async () => {
    const user = await service().resolveUser({ "x-user-id": "user-1", "x-auth-token": "good" });
    expect(user.blockedUserIds).toBeUndefined();
  });

  it("the setting switches the query off", async () => {
    const source = blockedSource(["blocked-1"]);
    const user = await service({ blocks: source, blocksEnabled: () => false }).resolveUser({
      "x-user-id": "user-1",
      "x-auth-token": "good",
    });
    expect(user.blockedUserIds).toBeUndefined();
    expect(source.calls).toEqual([]);
  });
});

describe("Limit for rejected sign-ins (K-016)", () => {
  const deny: FetchLike = async () => meResponse({ status: "error" }, 401);
  /** Only id AND the right token are a sign-in; everything else is 401. */
  const userOf = (id: string, token: string): FetchLike => async (_url, init) => {
    const headers = init?.headers ?? {};
    return headers["X-User-Id"] === id && headers["X-Auth-Token"] === token
      ? meResponse({ success: true, _id: id, username: id, roles: ["user"] })
      : meResponse({ status: "error" }, 401);
  };

  it("blocks the token, not the person; a checked session keeps running", async () => {
    // Ids are public (u_id in hits, subscriptions). If the key were the id, a
    // stranger could lock out a named person for good. That is why the key is
    // the presented token.
    let now = 1_000_000;
    const auth = service({ fetchImpl: userOf("victim", "good"), cacheSeconds: 60, now: () => now });
    const valid = { "x-user-id": "victim", "x-auth-token": "good" };
    expect((await auth.resolveUser(valid, "203.0.113.10")).userId).toBe("victim");

    // The stranger repeats the same wrong token, as in a replay.
    for (let index = 0; index < 120; index += 1) {
      expect(
        await statusOf(auth.resolveUser({ "x-user-id": "victim", "x-auth-token": "stolen" }, "203.0.113.10")),
      ).toBe(401);
    }
    expect(
      await statusOf(auth.resolveUser({ "x-user-id": "victim", "x-auth-token": "stolen" }, "203.0.113.10")),
    ).toBe(429);

    // The person with their own, valid token is not affected — not even with a
    // cached session.
    expect((await auth.resolveUser(valid, "203.0.113.10")).userId).toBe("victim");
    // And another fresh token stays a normal rejection.
    expect(
      await statusOf(auth.resolveUser({ "x-user-id": "victim", "x-auth-token": "other" }, "203.0.113.10")),
    ).toBe(401);
  });

  it("the time window expires", async () => {
    let now = 1_000_000;
    const auth = service({ fetchImpl: deny, cacheSeconds: 0, now: () => now });
    for (let index = 0; index < 120; index += 1) {
      await statusOf(auth.resolveUser({ "x-user-id": "u", "x-auth-token": "f" }, "203.0.113.10"));
    }
    expect(await statusOf(auth.resolveUser({ "x-user-id": "u", "x-auth-token": "f" }, "203.0.113.10"))).toBe(429);
    now += 60_001;
    // New window, new chance (here 401 again instead of 429).
    expect(await statusOf(auth.resolveUser({ "x-user-id": "u", "x-auth-token": "f" }, "203.0.113.10"))).toBe(401);
  });

  it("also limits the change of token per connection", async () => {
    // The path the card names: a new token per request. The bucket per token
    // does not see that, the bucket per connection does.
    let now = 1_000_000;
    const inner = deny;
    const auth = service({ fetchImpl: inner, cacheSeconds: 0, now: () => now });
    for (let index = 0; index < 600; index += 1) {
      await statusOf(auth.resolveUser({ "x-user-id": "u", "x-auth-token": `switch-${index}` }, "203.0.113.10"));
    }
    expect(await statusOf(auth.resolveUser({ "x-user-id": "u", "x-auth-token": "one-more" }, "203.0.113.10"))).toBe(429);
    // Another connection is not affected.
    expect(await statusOf(auth.resolveUser({ "x-user-id": "u", "x-auth-token": "fresh" }, "203.0.113.11"))).toBe(401);
  });

  it("without a connection address the limit stays off (tests, internal callers)", async () => {
    const auth = service({ fetchImpl: deny, cacheSeconds: 0 });
    for (let index = 0; index < 130; index += 1) {
      expect(await statusOf(auth.resolveUser({ "x-user-id": "u", "x-auth-token": `f-${index}` }))).toBe(401);
    }
  });
});
