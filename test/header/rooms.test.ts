// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Hit count per room for the header field menu (K-006, item 4).
 *
 * The query is narrow: only rooms of the requesting person, at most eight
 * groups, names from the room source. This check records the body of the
 * OpenSearch request and the mapping of the names — without network and without
 * database.
 */

import { describe, expect, it } from "vitest";
import type { UserContext } from "../../src/auth/user.ts";
import type { RoomSource } from "../../src/rooms/routes.ts";
import type { SearchClient } from "../../src/search/query.ts";
import { roomHits, ROOM_HIT_LIMIT } from "../../src/header/rooms.ts";

const user: UserContext = {
  userId: "u1",
  username: "mira",
  roles: ["user"],
  allowedRoomIds: new Set(["r1", "r2", "r3"]),
};

const rooms: RoomSource = {
  listFor: async () => [],
  listByIds: async (_user, ids) =>
    [
      { id: "r1", name: "Sales", type: "c" },
      { id: "r2", name: "Project North", type: "p" },
    ].filter((room) => ids.includes(room.id)),
};

function clientReturning(body: unknown, seen: Array<Record<string, unknown>> = []): SearchClient {
  return {
    async search(params) {
      seen.push(params.body);
      return { body };
    },
  };
}

const response = {
  hits: { total: { value: 7 } },
  aggregations: {
    rooms: {
      buckets: [
        { key: "r1", doc_count: 5 },
        { key: "r2", doc_count: 2 },
      ],
    },
  },
};

describe("roomHits", () => {
  it("returns name, type and hit count from the groups", async () => {
    const body = await roomHits(
      { client: clientReturning(response), alias: "alias", rooms },
      { user, q: "invoice", limit: 8 },
    );

    expect(body.total).toBe(7);
    expect(body.rooms).toEqual([
      { id: "r1", name: "Sales", type: "c", count: 5 },
      { id: "r2", name: "Project North", type: "p", count: 2 },
    ]);
  });

  it("asks only for allowed rooms and limits the groups to eight", async () => {
    const seen: Array<Record<string, unknown>> = [];
    await roomHits(
      { client: clientReturning(response, seen), alias: "alias", rooms },
      { user, q: "invoice", limit: 50 },
    );

    const body = seen[0] as {
      size: number;
      query: { bool: { filter: Array<Record<string, unknown>> } };
      aggs: { rooms: { terms: { field: string; size: number } } };
    };
    expect(body.size).toBe(0);
    expect(body.aggs.rooms.terms).toEqual({ field: "rid", size: ROOM_HIT_LIMIT });
    expect(body.aggs.rooms.terms.size).toBe(8);
    const allowed = body.query.bool.filter[0] as { terms?: { rid?: string[] } };
    expect([...(allowed.terms?.rid ?? [])].sort()).toEqual(["r1", "r2", "r3"]);
  });

  it("turns the term into a text query and leaves it out without text", async () => {
    const seen: Array<Record<string, unknown>> = [];
    await roomHits(
      { client: clientReturning(response, seen), alias: "alias", rooms },
      { user, q: "invoice", limit: 8 },
    );
    expect(JSON.stringify(seen[0])).toContain("invoice");

    const empty: Array<Record<string, unknown>> = [];
    await roomHits(
      { client: clientReturning({ hits: { total: { value: 0 } } }, empty), alias: "alias", rooms },
      { user, q: "", limit: 8 },
    );
    const body = empty[0] as { query: { bool: { must?: unknown } } };
    expect(body.query.bool.must).toBeUndefined();
  });

  it("does not ask at all without allowed rooms", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const result = await roomHits(
      { client: clientReturning(response, seen), alias: "alias", rooms },
      { user: { ...user, allowedRoomIds: new Set() }, q: "invoice", limit: 8 },
    );

    expect(result).toEqual({ total: 0, rooms: [] });
    expect(seen).toEqual([]);
  });

  it("silently drops groups without an allowed name", async () => {
    const body = await roomHits(
      { client: clientReturning(response), alias: "alias", rooms: { listFor: async () => [], listByIds: async () => [] } },
      { user, q: "invoice", limit: 8 },
    );
    expect(body.rooms).toEqual([]);
  });
});
