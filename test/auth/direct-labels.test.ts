// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The person's own names for direct rooms (release 1.1.0, point 9).
 *
 * The label list is part of the login context, not of the search: it is read
 * once per login from the same collection as the memberships and cached with
 * them. This test pins the wiring — with a source that can deliver labels, the
 * context carries them; without one, nothing changes.
 */

import { describe, expect, it } from "vitest";
import {
  AuthService,
  type DirectRoomLabel,
  type FetchLike,
  type SubscriptionSource,
} from "../../src/auth/user.ts";

function meResponse(body: unknown): Awaited<ReturnType<FetchLike>> {
  return { status: 200, json: async () => body };
}

const validMe = { success: true, _id: "user-1", username: "mira", roles: ["user"] };

function service(subscriptions: SubscriptionSource): AuthService {
  return new AuthService({
    rcApiUrl: "http://rc.invalid",
    subscriptions,
    cacheSeconds: 60,
    fetchImpl: async () => meResponse(validMe),
  });
}

const headers = { "x-user-id": "user-1", "x-auth-token": "good" };

describe("the login context carries the direct-room names", () => {
  it("delivers the labels of the person's subscriptions", async () => {
    const labels: Array<[string, DirectRoomLabel]> = [["dm-1", { name: "sam", fname: "Sam Beispiel" }]];
    const source: SubscriptionSource = {
      async roomsFor() {
        return new Set(["dm-1"]);
      },
      async directLabelsFor(userId) {
        expect(userId).toBe("user-1");
        return new Map(labels);
      },
    };
    const context = await service(source).resolveUser(headers);
    expect(context.directRoomLabels).toEqual(new Map(labels));
  });

  it("leaves an empty map as a map — 'no direct rooms' is not 'read failed'", async () => {
    const source: SubscriptionSource = {
      async roomsFor() {
        return new Set(["room-a"]);
      },
      async directLabelsFor() {
        return new Map();
      },
    };
    const context = await service(source).resolveUser(headers);
    expect(context.directRoomLabels).toEqual(new Map());
  });

  it("leaves the field away when the source has no such method", async () => {
    const context = await service({ roomsFor: async () => new Set(["room-a"]) }).resolveUser(headers);
    expect(context.directRoomLabels).toBeUndefined();
  });

  it("reads rooms and labels in one call when the source can", async () => {
    let roomsCalls = 0;
    let labelCalls = 0;
    let memberCalls = 0;
    const source: SubscriptionSource = {
      async roomsFor() {
        roomsCalls += 1;
        return new Set();
      },
      async directLabelsFor() {
        labelCalls += 1;
        return new Map();
      },
      async membershipsFor() {
        memberCalls += 1;
        return { rooms: new Set(["dm-1"]), direct: new Map([["dm-1", { name: "sam" }]]) };
      },
    };
    const context = await service(source).resolveUser(headers);
    expect(context.allowedRoomIds).toEqual(new Set(["dm-1"]));
    expect(context.directRoomLabels).toEqual(new Map([["dm-1", { name: "sam" }]]));
    // One read instead of two walks over the same subscription range.
    expect([roomsCalls, labelCalls, memberCalls]).toEqual([0, 0, 1]);
  });

  it("keeps the login when the label read fails, and reports it", async () => {
    const reports: string[] = [];
    const auth = new AuthService({
      rcApiUrl: "http://rc.invalid",
      subscriptions: {
        async roomsFor() {
          return new Set(["room-a"]);
        },
        async directLabelsFor() {
          throw new Error("setting not read after 5000 ms");
        },
      },
      cacheSeconds: 60,
      fetchImpl: async () => meResponse(validMe),
      report: (message) => reports.push(message),
    });
    const context = await auth.resolveUser(headers);
    // The rooms are the access control and stay; the labels are display only.
    expect(context.allowedRoomIds).toEqual(new Set(["room-a"]));
    expect(context.directRoomLabels).toBeUndefined();
    expect(reports).toEqual(["direct room labels not readable"]);
  });

  it("caches the labels with the context", async () => {
    let reads = 0;
    const auth = service({
      async roomsFor() {
        return new Set(["dm-1"]);
      },
      async directLabelsFor() {
        reads += 1;
        return new Map([["dm-1", { name: "sam" }]]);
      },
    });
    await auth.resolveUser(headers);
    await auth.resolveUser(headers);
    expect(reads).toBe(1);
  });
});
