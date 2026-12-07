// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Permitting room types for the agent (Plan Section 6 and 8):
 * direct messages do not go to a model by default. What is checked here is
 * the pure selection; the database query for the types is covered below.
 */

import { describe, expect, it } from "vitest";
import { agentRoomIds, MongoRoomTypeSource } from "../../src/agent/rooms.ts";

describe("agentRoomIds: selection by room type", () => {
  it("takes only rooms whose type is permitted", () => {
    const allowed = new Set(["channel", "group", "direct"]);
    const types = new Map([
      ["channel", "c"],
      ["group", "p"],
      ["direct", "d"],
    ]);
    expect([...agentRoomIds(allowed, types, ["c", "p"])].sort()).toEqual(["channel", "group"]);
  });

  it("leaves out a room with an unknown type", () => {
    // Fail closed: if the type is missing, it is not proven that the room is allowed.
    const allowed = new Set(["unknown", "channel"]);
    const types = new Map([["channel", "c"]]);
    expect([...agentRoomIds(allowed, types, ["c", "p", "d"])]).toEqual(["channel"]);
  });

  it("with no permitted types nothing remains", () => {
    const allowed = new Set(["channel"]);
    const types = new Map([["channel", "c"]]);
    expect(agentRoomIds(allowed, types, []).size).toBe(0);
  });

  it("asks only for rooms the person is allowed at all", async () => {
    const asked: string[][] = [];
    const source = new MongoRoomTypeSource({
      collection: () => ({
        find: (filter: { _id?: { $in?: string[] } }) => ({
          toArray: async () => {
            asked.push(filter._id?.$in ?? []);
            return (filter._id?.$in ?? []).map((id) => ({ _id: id, t: "c" }));
          },
        }),
      }),
    } as never);
    const types = await source.typesFor(["a", "b"]);
    expect(asked).toEqual([["a", "b"]]);
    expect([...types.entries()].sort()).toEqual([
      ["a", "c"],
      ["b", "c"],
    ]);
    // An empty request does not reach the database.
    asked.length = 0;
    expect((await source.typesFor([])).size).toBe(0);
    expect(asked).toEqual([]);
  });
});
