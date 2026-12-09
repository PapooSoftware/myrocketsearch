// SPDX-License-Identifier: AGPL-3.0-only

import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { AuthService, type FetchLike } from "../../src/auth/user.ts";
import { escapeRegExp, rankRoomRows, registerRoomRoutes, type RoomSource } from "../../src/rooms/routes.ts";

const fetchImpl: FetchLike = async () => ({
  status: 200,
  json: async () => ({ success: true, _id: "u1", username: "mira", roles: ["user"] }),
});

const auth = new AuthService({
  rcApiUrl: "http://rc.invalid",
  subscriptions: { roomsFor: async () => new Set(["r1"]) },
  cacheSeconds: 0,
  fetchImpl,
});

const rooms: RoomSource = {
  listFor: async (_user, query, limit) => {
    const all = [
      { id: "r1", name: "Marketing", type: "c" },
      { id: "r2", name: "Marketing-Team", type: "p" },
      { id: "r3", name: "Direct", type: "d" },
    ];
    return all.filter((room) => room.name.toLowerCase().includes(query.toLowerCase())).slice(0, limit);
  },
  // Like the Mongo source: only rooms the person is a member of.
  listByIds: async (user, ids) => {
    const all = [
      { id: "r1", name: "Marketing", type: "c" },
      { id: "r2", name: "Marketing-Team", type: "p" },
      { id: "r3", name: "Direct", type: "d" },
    ];
    return all.filter((room) => ids.includes(room.id) && user.allowedRoomIds.has(room.id));
  },
};

function build(withRooms: boolean) {
  const app = Fastify();
  registerRoomRoutes(app, { basePath: "/rc-search", auth, ...(withRooms ? { rooms } : {}) });
  return app;
}

const headers = { "x-user-id": "u1", "x-auth-token": "good" };

describe("POST /api/rooms", () => {
  it("without login 401", async () => {
    const app = build(true);
    expect((await app.inject({ method: "POST", url: "/rc-search/api/rooms" })).statusCode).toBe(401);
    await app.close();
  });

  it("without a room source 503", async () => {
    const app = build(false);
    expect((await app.inject({ method: "POST", url: "/rc-search/api/rooms", headers })).statusCode).toBe(503);
    await app.close();
  });

  it("returns only the person's rooms and filters by substring", async () => {
    const app = build(true);
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/rooms",
      payload: { "q": "team" },
      headers,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ rooms: [{ id: "r2", name: "Marketing-Team", type: "p" }] });
    await app.close();
  });

  it("turns the search into a safe expression", () => {
    // A dot or a parenthesis in the search must not widen the expression.
    expect(escapeRegExp("a.b(c)")).toBe("a\\.b\\(c\\)");
  });

  it("resolves a fixed id list — also for rooms beyond the first fifty", async () => {
    // The chip must show the name the person may see; the list by search text
    // is capped at fifty entries and is no good for that.
    const app = build(true);
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/rooms",
      payload: { "ids": "r1" },
      headers,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ rooms: [{ id: "r1", name: "Marketing", type: "c" }] });
    await app.close();
  });

  it("a foreign id stays out", async () => {
    const app = build(true);
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/rooms",
      payload: { "ids": "r1,r2" },
      headers,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ rooms: [{ id: "r1", name: "Marketing", type: "c" }] });
    await app.close();
  });

  it("an empty id list returns no rooms", async () => {
    const app = build(true);
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/rooms",
      payload: { "ids": "" },
      headers,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ rooms: [] });
    await app.close();
  });

  it("too many ids are rejected", async () => {
    const app = build(true);
    const ids = Array.from({ length: 101 }, (_unused, index) => `r${index}`).join(",");
    const response = await app.inject({
      method: "POST",
      url: `/rc-search/api/rooms`,
      payload: { "ids": `${ids}` },
      headers,
    });
    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it("an overlong id is rejected", async () => {
    const app = build(true);
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/rooms",
      payload: { "ids": "r".repeat(65) },
      headers,
    });
    expect(response.statusCode).toBe(400);
    await app.close();
  });
});

/**
 * Source with a fixed stock that applies limit and offset like the Mongo
 * source. It records the values with which the route calls it.
 */
interface PageCall {
  query: string;
  limit: number;
  offset: number;
}

function pagingSource(rows: Array<{ id: string; name: string; type: string }>, calls: PageCall[] = []): RoomSource {
  return {
    listFor: async (_user, query, limit, offset = 0) => {
      calls.push({ query, limit, offset });
      const needle = query.trim().toLowerCase();
      return rows.filter((room) => room.name.toLowerCase().includes(needle)).slice(offset, offset + limit);
    },
    listByIds: async () => [],
  };
}

/** Sixty rooms: more than one page so that the load point becomes visible. */
const manyRooms = Array.from({ length: 60 }, (_unused, index) => ({
  id: `r-${String(index).padStart(2, "0")}`,
  name: `room-${String(index).padStart(2, "0")}`,
  type: "c",
}));

function buildPaging(source: RoomSource) {
  const app = Fastify();
  registerRoomRoutes(app, { basePath: "/rc-search", auth, rooms: source });
  return app;
}

describe("POST /api/rooms: list for scrolling (K-065)", () => {
  it("returns the first page and the load point without search text", async () => {
    const calls: PageCall[] = [];
    const app = buildPaging(pagingSource(manyRooms, calls));
    const response = await app.inject({ method: "POST", url: "/rc-search/api/rooms", headers });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { rooms: Array<{ id: string }>; next?: number };
    expect(body.rooms).toHaveLength(50);
    expect(body.rooms[0]?.id).toBe("r-00");
    expect(body.next, "the next page starts at 50").toBe(50);
    // One row more than the page: only that way does the route know there is
    // more to come.
    expect(calls).toEqual([{ query: "", limit: 51, offset: 0 }]);
    await app.close();
  });

  it("fetches the next page via offset and leaves out the load point at the end", async () => {
    const calls: PageCall[] = [];
    const app = buildPaging(pagingSource(manyRooms, calls));
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/rooms",
      payload: { "offset": "50" },
      headers,
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { rooms: Array<{ id: string }>; next?: number };
    expect(body.rooms.map((room) => room.id)).toEqual(manyRooms.slice(50).map((room) => room.id));
    expect(body.next, "the list is exhausted").toBeUndefined();
    expect(calls).toEqual([{ query: "", limit: 51, offset: 50 }]);
    await app.close();
  });

  it("passes on a chosen page size", async () => {
    const calls: PageCall[] = [];
    const app = buildPaging(pagingSource(manyRooms, calls));
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/rooms",
      payload: { "limit": "10" },
      headers,
    });
    expect(response.statusCode).toBe(200);
    expect((response.json() as { rooms: unknown[] }).rooms).toHaveLength(10);
    expect(calls).toEqual([{ query: "", limit: 11, offset: 0 }]);
    await app.close();
  });

  it("offers no second page on a search", async () => {
    // The offset applies only to the alphabetical list; a ranking across
    // several pages would be a second, imprecise order.
    const calls: PageCall[] = [];
    const app = buildPaging(pagingSource(manyRooms, calls));
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/rooms",
      payload: { "q": "room" },
      headers,
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { rooms: unknown[]; next?: number };
    expect(body.rooms).toHaveLength(50);
    expect(body.next).toBeUndefined();
    expect(calls).toEqual([{ query: "room", limit: 50, offset: 0 }]);
    await app.close();
  });

  it("rejects an offset together with search text", async () => {
    const app = buildPaging(pagingSource(manyRooms));
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/rooms",
      payload: { "q": "room", offset: "50" },
      headers,
    });
    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it("rejects a page size outside 1 to 50", async () => {
    const app = buildPaging(pagingSource(manyRooms));
    for (const limit of ["0", "51", "many"]) {
      const response = await app.inject({
        method: "POST",
        url: `/rc-search/api/rooms`,
        payload: { "limit": `${limit}` },
        headers,
      });
      expect(response.statusCode, `limit=${limit}`).toBe(400);
    }
    await app.close();
  });

  it("rejects an unusable offset", async () => {
    const app = buildPaging(pagingSource(manyRooms));
    for (const offset of ["-1", "many", "10001"]) {
      const response = await app.inject({
        method: "POST",
        url: `/rc-search/api/rooms`,
        payload: { "offset": `${offset}` },
        headers,
      });
      expect(response.statusCode, `offset=${offset}`).toBe(400);
    }
    await app.close();
  });
  it("offers no page beyond the offset limit", async () => {
    // The source always delivers a full page: that way the arithmetic shows up
    // exactly at the limit (K-065).
    const endless: RoomSource = {
      listFor: async (_user, _query, limit, offset = 0) =>
        Array.from({ length: limit }, (_unused, index) => ({
          id: `x-${offset + index}`,
          name: `x-${offset + index}`,
          type: "c",
        })),
      listByIds: async () => [],
    };
    const app = buildPaging(endless);
    const capped = await app.inject({
      method: "POST",
      url: "/rc-search/api/rooms",
      payload: { "offset": "10000", limit: "50" },
      headers,
    });
    expect((capped.json() as { next?: number }).next, "no offset beyond the limit").toBeUndefined();
    const normal = await app.inject({
      method: "POST",
      url: "/rc-search/api/rooms",
      payload: { "offset": "9950", limit: "50" },
      headers,
    });
    expect((normal.json() as { next?: number }).next).toBe(10000);
    await app.close();
  });

  it("sets cache-control no-store", async () => {
    // The answer is personal (only the requesting person's rooms).
    const app = buildPaging(pagingSource(manyRooms));
    const response = await app.inject({ method: "POST", url: "/rc-search/api/rooms", headers });
    expect(response.headers["cache-control"]).toBe("no-store");
    await app.close();
  });
});

describe("Rank of the room search (K-045)", () => {
  const rows = [
    { _id: "r-archiv", name: "generalarchiv", t: "c" },
    { _id: "r-zwei", name: "general-2", t: "c" },
    { _id: "r-exakt", name: "general", t: "c" },
  ];

  it("puts the exactly typed room before prefix and substring", () => {
    // The failure mechanism from #42861: alphabetically the partial hit stood
    // first, and the exactly typed room dropped out of the limited list.
    expect(rankRoomRows(rows, "general", 50).map((room) => room.id)).toEqual(["r-exakt", "r-zwei", "r-archiv"]);
  });

  it("finds a room via its display name even though the technical name differs", () => {
    const fname = [{ _id: "r-anzeige", name: "id-4711", fname: "Displayname", t: "p" }];
    expect(rankRoomRows(fname, "displayname", 50)).toEqual([
      { id: "r-anzeige", name: "Displayname", key: "id-4711", type: "p" },
    ]);
  });

  it("leaves out rooms without a match", () => {
    expect(rankRoomRows([{ _id: "r-other", name: "Other" }], "general", 50)).toEqual([]);
  });

  it("keeps the limit of the list and orders by name without search text", () => {
    expect(rankRoomRows(rows, "", 2).map((room) => room.id)).toEqual(["r-exakt", "r-zwei"]);
  });

  it("decides by the id on equal rank and equal name", () => {
    // A channel and a private group may carry the same name; the order must
    // still be fixed and not depend on the order of the query.
    const doppelt = [
      { _id: "r-b", name: "meeting", t: "p" },
      { _id: "r-a", name: "meeting", t: "c" },
    ];
    expect(rankRoomRows(doppelt, "meeting", 50).map((room) => room.id)).toEqual(["r-a", "r-b"]);
  });
});
