// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { AuthService, type FetchLike, type SubscriptionSource } from "../../src/auth/user.ts";

const me = { success: true, _id: "user-1", username: "mira", roles: ["user"] };

const fetchImpl: FetchLike = async () => ({ status: 200, json: async () => me });

/** Memberships the test may change during the run. */
function mutableSource(initial: string[]): SubscriptionSource & { remove(room: string): void } {
  const rooms = new Set(initial);
  return {
    async roomsFor() {
      return new Set(rooms);
    },
    remove(room: string) {
      rooms.delete(room);
    },
  };
}

describe("Permission revocation (task 3.2)", () => {
  it("after revocation and expiry of cacheSeconds resolveUser no longer returns the room", async () => {
    let clock = 0;
    const source = mutableSource(["room-private", "room-open"]);
    const auth = new AuthService({
      rcApiUrl: "http://rc.invalid",
      subscriptions: source,
      cacheSeconds: 2,
      fetchImpl,
      now: () => clock,
    });

    const before = await auth.resolveUser({ "x-user-id": "user-1", "x-auth-token": "good" });
    expect(before.allowedRoomIds.has("room-private")).toBe(true);

    source.remove("room-private");

    // Within the interval the old state is allowed — that is the compromise
    // knowingly accepted in plan section 6, not a bug.
    const during = await auth.resolveUser({ "x-user-id": "user-1", "x-auth-token": "good" });
    expect(during.allowedRoomIds.has("room-private")).toBe(true);

    clock += 2_000;
    const after = await auth.resolveUser({ "x-user-id": "user-1", "x-auth-token": "good" });
    expect(after.allowedRoomIds.has("room-private")).toBe(false);
    expect(after.allowedRoomIds.has("room-open")).toBe(true);
  });

  it("the revocation works even when the token stays the same in the meantime", async () => {
    // The cache hangs on the token, not on the room list: after expiry both
    // are fetched again. This test records that the room list does not stick to
    // the person entry for good.
    let clock = 0;
    const source = mutableSource(["room-private"]);
    const auth = new AuthService({
      rcApiUrl: "http://rc.invalid",
      subscriptions: source,
      cacheSeconds: 1,
      fetchImpl,
      now: () => clock,
    });

    await auth.resolveUser({ "x-user-id": "user-1", "x-auth-token": "good" });
    source.remove("room-private");
    clock += 1_000;
    const after = await auth.resolveUser({ "x-user-id": "user-1", "x-auth-token": "good" });
    expect(after.allowedRoomIds.size).toBe(0);
  });
});
