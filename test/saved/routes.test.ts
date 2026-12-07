// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Endpoint of the saved searches (card K-024).
 *
 * What is checked is the layer in front of the store: login, throttle, check of
 * the state, and that a person sees and deletes only their own entries. The
 * rules of the store (replacing, the limit of 20) are in store.test.ts.
 */

import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { AuthService, type FetchLike } from "../../src/auth/user.ts";
import { memorySavedStore, type SavedScope, type SavedStore } from "../../src/saved/store.ts";
import { registerSavedRoutes } from "../../src/saved/routes.ts";
import type { CountClient } from "../../src/saved/counts.ts";

const authFetch: FetchLike = async (_url, init) => {
  const token = (init?.headers ?? {})["X-Auth-Token"];
  const known: Record<string, { id: string; username: string }> = {
    one: { id: "u-one", username: "mira" },
    two: { id: "u-two", username: "jan" },
  };
  const user = token !== undefined ? known[token] : undefined;
  if (user === undefined) return { status: 401, json: async () => ({ success: false }) };
  return { status: 200, json: async () => ({ success: true, _id: user.id, username: user.username, roles: ["user"] }) };
};

function headers(token: "one" | "two"): Record<string, string> {
  return { "x-user-id": token === "one" ? "u-one" : "u-two", "x-auth-token": token };
}

/** Addition for the counter cases: stand-in client, clock and report. */
interface BuildExtra {
  counts?: CountClient;
  now?: () => number;
  report?: (message: string, error: unknown) => void;
  /** The person's rooms; changeable for the permission withdrawal in the cache window. */
  rooms?: () => Set<string>;
}

function build(store: SavedStore = memorySavedStore(), extra: BuildExtra = {}) {
  const app = Fastify();
  registerSavedRoutes(app, {
    basePath: "/rc-search",
    auth: new AuthService({
      rcApiUrl: "http://rc.invalid",
      subscriptions: { roomsFor: async () => extra.rooms?.() ?? new Set(["r1"]) },
      cacheSeconds: 0,
      fetchImpl: authFetch,
    }),
    store,
    ...(extra.counts !== undefined ? { counts: { client: extra.counts, alias: "rcsearch-test" } } : {}),
    ...(extra.now !== undefined ? { now: extra.now } : {}),
    ...(extra.report !== undefined ? { report: extra.report } : {}),
  });
  return app;
}

const state: SavedScope = {
  q: "Invoice",
  rooms: ["r1"],
  authors: [],
  authorsFree: [],
  after: "",
  before: "",
  hasFile: false,
  threads: "include",
  sort: "newest",
};

describe("GET /api/saved", () => {
  it("without login the route answers 401", async () => {
    const app = build();
    const response = await app.inject({ method: "GET", url: "/rc-search/api/saved" });
    expect(response.statusCode).toBe(401);
    await app.close();
  });

  it("returns only the requesting person's entries", async () => {
    const app = build();
    await app.inject({ method: "POST", url: "/rc-search/api/saved", headers: headers("one"), payload: { state } });
    const response = await app.inject({
      method: "GET",
      url: "/rc-search/api/saved",
      headers: headers("two"),
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toEqual({ entries: [] });
    await app.close();
  });
});

describe("POST /api/saved", () => {
  it("stores the state and returns the entry", async () => {
    const app = build();
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/saved",
      headers: headers("one"),
      payload: { state },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { entry: { id: string; q: string; updatedAt: string } };
    expect(body.entry.id.length).toBeGreaterThan(0);
    expect(body.entry.q).toBe("Invoice");
    expect(body.entry.updatedAt.length).toBeGreaterThan(0);
    const listed = await app.inject({ method: "GET", url: "/rc-search/api/saved", headers: headers("one") });
    expect((listed.json() as { entries: unknown[] }).entries).toHaveLength(1);
    await app.close();
  });

  it("replaces the newest entry on the same search scope", async () => {
    const app = build();
    const first = await app.inject({
      method: "POST",
      url: "/rc-search/api/saved",
      headers: headers("one"),
      payload: { state },
    });
    const second = await app.inject({
      method: "POST",
      url: "/rc-search/api/saved",
      headers: headers("one"),
      payload: { state: { ...state, sort: "oldest" } },
    });
    const ids = [
      (first.json() as { entry: { id: string } }).entry.id,
      (second.json() as { entry: { id: string } }).entry.id,
    ];
    expect(ids[0]).toBe(ids[1]);
    const listed = await app.inject({ method: "GET", url: "/rc-search/api/saved", headers: headers("one") });
    expect((listed.json() as { entries: unknown[] }).entries).toHaveLength(1);
    await app.close();
  });

  it("rejects an invalid state with 400", async () => {
    const app = build();
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/saved",
      headers: headers("one"),
      payload: { state: { ...state, sort: "random" } },
    });
    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it("rejects a body without state with 400", async () => {
    const app = build();
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/saved",
      headers: headers("one"),
      payload: {},
    });
    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it("throttles more than 120 writes per person and minute", async () => {
    const app = build();
    let last = 0;
    for (let index = 0; index < 121; index += 1) {
      const response = await app.inject({
        method: "POST",
        url: "/rc-search/api/saved",
        headers: headers("one"),
        payload: { state: { ...state, q: `Term ${index}` } },
      });
      last = response.statusCode;
      if (last === 429) break;
    }
    expect(last).toBe(429);
    await app.close();
  });
});

describe("DELETE /api/saved/:id", () => {
  it("deletes one's own entry", async () => {
    const app = build();
    const created = await app.inject({
      method: "POST",
      url: "/rc-search/api/saved",
      headers: headers("one"),
      payload: { state },
    });
    const id = (created.json() as { entry: { id: string } }).entry.id;
    const response = await app.inject({
      method: "DELETE",
      url: `/rc-search/api/saved/${id}`,
      headers: headers("one"),
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ deleted: true });
    const listed = await app.inject({ method: "GET", url: "/rc-search/api/saved", headers: headers("one") });
    expect((listed.json() as { entries: unknown[] }).entries).toHaveLength(0);
    await app.close();
  });

  it("reports a foreign entry as not present", async () => {
    const app = build();
    const created = await app.inject({
      method: "POST",
      url: "/rc-search/api/saved",
      headers: headers("one"),
      payload: { state },
    });
    const id = (created.json() as { entry: { id: string } }).entry.id;
    const response = await app.inject({
      method: "DELETE",
      url: `/rc-search/api/saved/${id}`,
      headers: headers("two"),
    });
    expect(response.statusCode).toBe(404);
    await app.close();
  });

  it("does not delete without login but answers 401", async () => {
    const app = build();
    const response = await app.inject({ method: "DELETE", url: "/rc-search/api/saved/anything" });
    expect(response.statusCode).toBe(401);
    await app.close();
  });
});

describe("DELETE /api/saved/:id/agent", () => {
  it("removes the history and leaves the search in place", async () => {
    const store = memorySavedStore();
    const app = build(store);
    const entry = store.save("u-one", {
      q: state.q,
      rooms: ["r1"],
      authors: [],
      authorsFree: [],
      after: "",
      before: "",
      hasFile: false,
      threads: "include",
      sort: "newest",
    });
    store.attachAgent("u-one", entry, {
      question: "How high was the invoice?",
      answer: "120 euros [1].",
      citations: [{ n: 1, id: "mrs-message-1" }],
      at: "2026-12-03T02:10:00.000Z",
    });
    const response = await app.inject({
      method: "DELETE",
      url: `/rc-search/api/saved/${entry.id}/agent`,
      headers: headers("one"),
    });
    expect(response.statusCode).toBe(200);
    const listed = await app.inject({ method: "GET", url: "/rc-search/api/saved", headers: headers("one") });
    const entries = (listed.json() as { entries: Array<{ id: string; agent?: unknown }> }).entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]?.agent).toBeUndefined();
    await app.close();
  });

  it("reports a foreign entry as not present", async () => {
    const store = memorySavedStore();
    const app = build(store);
    const entry = store.save("u-one", {
      q: "Invoice",
      rooms: [],
      authors: [],
      authorsFree: [],
      after: "",
      before: "",
      hasFile: false,
      threads: "include",
      sort: "newest",
    });
    const response = await app.inject({
      method: "DELETE",
      url: `/rc-search/api/saved/${entry.id}/agent`,
      headers: headers("two"),
    });
    expect(response.statusCode).toBe(404);
    await app.close();
  });
});

describe("GET /api/saved/:id", () => {
  it("returns the complete entry including the history", async () => {
    const store = memorySavedStore();
    const app = build(store);
    const saved = store.save("u-one", {
      q: "Invoice",
      rooms: [],
      authors: [],
      authorsFree: [],
      after: "",
      before: "",
      hasFile: false,
      threads: "include",
      sort: "newest",
    });
    store.attachAgent("u-one", saved, {
      question: "How high was the invoice?",
      answer: "120 euros [1].",
      citations: [{ n: 1, id: "mrs-message-1" }],
      at: "2026-12-03T02:10:00.000Z",
    });
    const response = await app.inject({
      method: "GET",
      url: `/rc-search/api/saved/${saved.id}`,
      headers: headers("one"),
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { entry: { agent?: { answer?: string } } };
    expect(body.entry.agent?.answer).toBe("120 euros [1].");
    expect(response.headers["cache-control"]).toBe("no-store");
    await app.close();
  });

  it("reports a foreign entry as not present", async () => {
    const store = memorySavedStore();
    const app = build(store);
    const saved = store.save("u-one", {
      q: "Invoice",
      rooms: [],
      authors: [],
      authorsFree: [],
      after: "",
      before: "",
      hasFile: false,
      threads: "include",
      sort: "newest",
    });
    const response = await app.inject({
      method: "GET",
      url: `/rc-search/api/saved/${saved.id}`,
      headers: headers("two"),
    });
    expect(response.statusCode).toBe(404);
    await app.close();
  });
});

describe("DELETE /api/saved", () => {
  it("empties the person's list and leaves foreign entries alone", async () => {
    const store = memorySavedStore();
    const app = build(store);
    store.save("u-one", {
      q: "Invoice",
      rooms: [],
      authors: [],
      authorsFree: [],
      after: "",
      before: "",
      hasFile: false,
      threads: "include",
      sort: "newest",
    });
    store.save("u-two", {
      q: "Cancellation",
      rooms: [],
      authors: [],
      authorsFree: [],
      after: "",
      before: "",
      hasFile: false,
      threads: "include",
      sort: "newest",
    });
    const response = await app.inject({ method: "DELETE", url: "/rc-search/api/saved", headers: headers("one") });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ removed: 1 });
    expect(store.list("u-two")).toHaveLength(1);
    await app.close();
  });

  it("without login the route answers 401", async () => {
    const app = build();
    const response = await app.inject({ method: "DELETE", url: "/rc-search/api/saved" });
    expect(response.statusCode).toBe(401);
    await app.close();
  });
});

/* --------------------------------------------------- counters (card K-049) */

interface FakeMessage {
  rid: string;
  ts: string;
}

/**
 * Evaluates room list and time bound against a fixed message stock. Only that
 * way is it checked what the counter really asks; a client with fixed numbers
 * would not notice a missing permission filter.
 */
function countingClient(messages: FakeMessage[]): {
  client: CountClient;
  calls: Array<Array<Record<string, unknown>>>;
  fail: () => void;
} {
  const calls: Array<Array<Record<string, unknown>>> = [];
  let failing = false;
  const client: CountClient = {
    msearch: async ({ body }) => {
      calls.push(body);
      if (failing) throw new Error("index not reachable");
      const responses: Array<Record<string, unknown>> = [];
      for (let index = 1; index < body.length; index += 2) {
        const query = (body[index] ?? {}) as { query?: { bool?: { filter?: unknown[] } } };
        const filters = Array.isArray(query.query?.bool?.filter)
          ? (query.query?.bool?.filter as Array<Record<string, unknown>>)
          : [];
        let rooms: string[] | undefined;
        let after: string | undefined;
        for (const clause of filters) {
          const terms = clause.terms as { rid?: unknown } | undefined;
          if (Array.isArray(terms?.rid)) rooms = terms.rid as string[];
          const range = clause.range as { ts?: { gt?: unknown } } | undefined;
          if (typeof range?.ts?.gt === "string") after = range.ts.gt;
        }
        const total = messages.filter(
          (message) => (rooms === undefined || rooms.includes(message.rid)) && (after === undefined || message.ts > after),
        ).length;
        responses.push({ hits: { total: { value: total } } });
      }
      return { body: { responses } };
    },
  };
  return { client, calls, fail: () => (failing = true) };
}

/** A clock that can be set by hand. */
function movableClock(start = "2026-12-03T01:00:00.000Z"): { now: () => Date; set: (iso: string) => void } {
  let at = start;
  return { now: () => new Date(at), set: (iso) => (at = iso) };
}

const older: FakeMessage[] = [{ rid: "r1", ts: "2026-12-03T02:00:00.000Z" }];

describe("Counter of new hits", () => {
  it("attaches the new hits to the first five entries of the list", async () => {
    const clock = movableClock();
    const store = memorySavedStore({ now: clock.now });
    for (let index = 0; index < 6; index += 1) store.save("u-one", { ...state, q: `Term ${index}` });
    const counting = countingClient(older);
    const app = build(store, { counts: counting.client });

    const response = await app.inject({ method: "GET", url: "/rc-search/api/saved", headers: headers("one") });
    expect(response.statusCode).toBe(200);
    const entries = (response.json() as { entries: Array<{ newCount?: number; lastSeen: string }> }).entries;
    expect(entries).toHaveLength(6);
    expect(entries.slice(0, 5).map((entry) => entry.newCount)).toEqual([1, 1, 1, 1, 1]);
    expect(entries[5]?.newCount).toBeUndefined();
    expect(entries[0]?.lastSeen).toBe(clock.now().toISOString());
    await app.close();
  });

  it("asks for at most five entries and holds the result for a minute", async () => {
    let now = Date.parse("2026-12-03T05:00:00.000Z");
    const store = memorySavedStore();
    for (let index = 0; index < 6; index += 1) store.save("u-one", { ...state, q: `Term ${index}` });
    const counting = countingClient(older);
    const app = build(store, { counts: counting.client, now: () => now });

    await app.inject({ method: "GET", url: "/rc-search/api/saved", headers: headers("one") });
    expect(counting.calls).toHaveLength(1);
    expect(counting.calls[0]).toHaveLength(10); // five entries, each with header and body

    await app.inject({ method: "GET", url: "/rc-search/api/saved", headers: headers("one") });
    expect(counting.calls).toHaveLength(1);

    now += 60_001;
    await app.inject({ method: "GET", url: "/rc-search/api/saved", headers: headers("one") });
    expect(counting.calls).toHaveLength(2);
    await app.close();
  });

  it("counts nothing more after looking and leaves the list sorted", async () => {
    const clock = movableClock();
    const store = memorySavedStore({ now: clock.now });
    const entry = store.save("u-one", { ...state });
    const counting = countingClient(older);
    const app = build(store, { counts: counting.client });

    const before = await app.inject({ method: "GET", url: "/rc-search/api/saved", headers: headers("one") });
    expect((before.json() as { entries: Array<{ newCount?: number }> }).entries[0]?.newCount).toBe(1);

    clock.set("2026-12-03T03:00:00.000Z");
    const seen = await app.inject({
      method: "POST",
      url: `/rc-search/api/saved/${entry.id}/seen`,
      headers: headers("one"),
    });
    expect(seen.statusCode).toBe(200);
    const body = seen.json() as { entry: { lastSeen: string; updatedAt: string } };
    expect(body.entry.lastSeen).toBe("2026-12-03T03:00:00.000Z");
    expect(body.entry.updatedAt).toBe(entry.updatedAt);

    const after = await app.inject({ method: "GET", url: "/rc-search/api/saved", headers: headers("one") });
    expect((after.json() as { entries: Array<{ newCount?: number }> }).entries[0]?.newCount).toBe(0);
    await app.close();
  });

  it("reports a foreign entry as not present when looking", async () => {
    const store = memorySavedStore();
    const entry = store.save("u-one", { ...state });
    const app = build(store, { counts: countingClient(older).client });
    const response = await app.inject({
      method: "POST",
      url: `/rc-search/api/saved/${entry.id}/seen`,
      headers: headers("two"),
    });
    expect(response.statusCode).toBe(404);
    await app.close();
  });

  it("leaves the list without numbers when there is no counting client", async () => {
    const store = memorySavedStore();
    store.save("u-one", { ...state });
    const app = build(store);
    const response = await app.inject({ method: "GET", url: "/rc-search/api/saved", headers: headers("one") });
    const entries = (response.json() as { entries: Array<{ newCount?: number; lastSeen: string }> }).entries;
    expect(entries[0]?.newCount).toBeUndefined();
    expect(entries[0]?.lastSeen.length).toBeGreaterThan(0);
    await app.close();
  });

  it("survives a failure of the counter with the list without numbers", async () => {
    const store = memorySavedStore();
    store.save("u-one", { ...state });
    const counting = countingClient(older);
    counting.fail();
    const reported: string[] = [];
    const app = build(store, { counts: counting.client, report: (message) => reported.push(message) });

    const response = await app.inject({ method: "GET", url: "/rc-search/api/saved", headers: headers("one") });
    expect(response.statusCode).toBe(200);
    expect((response.json() as { entries: Array<{ newCount?: number }> }).entries[0]?.newCount).toBeUndefined();
    expect(reported).toHaveLength(1);
    await app.close();
  });

  it("does not ask anew on every page build after a failure", async () => {
    // Without this marker every page build would count again against a dead
    // index and wait out the time limit each time.
    const store = memorySavedStore();
    store.save("u-one", { ...state });
    const counting = countingClient(older);
    counting.fail();
    const app = build(store, { counts: counting.client, report: () => undefined, now: () => 5_000_000 });

    for (let run = 0; run < 3; run += 1) {
      const response = await app.inject({ method: "GET", url: "/rc-search/api/saved", headers: headers("one") });
      expect(response.statusCode).toBe(200);
    }
    expect(counting.calls).toHaveLength(1);
    await app.close();
  });

  it("recalculates immediately after a permission withdrawal, also inside the cache window", async () => {
    const messages: FakeMessage[] = [
      { rid: "r1", ts: "2026-12-03T02:00:00.000Z" },
      { rid: "r2", ts: "2026-12-03T02:00:00.000Z" },
    ];
    let allowed = new Set(["r1", "r2"]);
    const store = memorySavedStore({ now: () => new Date("2026-12-03T01:00:00.000Z") });
    store.save("u-one", { ...state, rooms: [] });
    const counting = countingClient(messages);
    const app = build(store, { counts: counting.client, rooms: () => allowed, now: () => 5_000_000 });

    const before = await app.inject({ method: "GET", url: "/rc-search/api/saved", headers: headers("one") });
    expect((before.json() as { entries: Array<{ newCount?: number }> }).entries[0]?.newCount).toBe(2);

    allowed = new Set(["r1"]);
    const after = await app.inject({ method: "GET", url: "/rc-search/api/saved", headers: headers("one") });
    expect((after.json() as { entries: Array<{ newCount?: number }> }).entries[0]?.newCount).toBe(1);
    await app.close();
  });

  it("answers 401 without login when looking", async () => {
    const app = build();
    const response = await app.inject({ method: "POST", url: "/rc-search/api/saved/anything/seen" });
    expect(response.statusCode).toBe(401);
    await app.close();
  });
});
