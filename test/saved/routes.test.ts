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
import { memoryPendingAgents, type PendingAgents } from "../../src/saved/pending.ts";
import type { CountClient } from "../../src/saved/counts.ts";
import type { MessageSource } from "../../src/search/context.ts";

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
  /** The slot of the last agent run (2.0.0 point 1). */
  pending?: PendingAgents;
  /** The message store the check on open asks; without it no answer is delivered. */
  messages?: MessageSource;
  /** The period after which a history is dropped; absent means "keep". */
  agentRetentionDays?: () => number;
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
    ...(extra.pending !== undefined ? { pending: extra.pending } : {}),
    ...(extra.messages !== undefined ? { messages: extra.messages } : {}),
    ...(extra.agentRetentionDays !== undefined ? { agentRetentionDays: extra.agentRetentionDays } : {}),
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

/* --------------------------------- the last agent run and the click (2.0.0) */

/** The history the agent panel would show after a run. */
const run = {
  question: "How high was the invoice?",
  answer: "120 euros [1].",
  citations: [{ n: 1, id: "mrs-message-1", author: "Test person", room: "mrs-channel" }],
};

/** Clock of the cases: the click stamps the history, not the run. */
const clock = (): number => Date.parse("2026-12-09T10:00:00.000Z");

/* --------------------------------- retention of the agent history (2.0.0) */

/** An entry with a history of a certain age; `at` is the stored moment. */
function withHistory(store: SavedStore, at: string): string {
  const entry = store.save("u-one", state);
  store.attachAgent("u-one", state, { ...run, at });
  return entry.id;
}

describe("retention of the agent history", () => {
  it("hides a history past its period in the list and on open", async () => {
    const store = memorySavedStore();
    const id = withHistory(store, "2026-10-01T00:00:00.000Z");
    const app = build(store, { now: clock, agentRetentionDays: () => 30 });
    const listed = (await app.inject({ method: "GET", url: "/rc-search/api/saved", headers: headers("one") })).json() as {
      entries: Array<{ agent?: unknown }>;
    };
    expect(listed.entries[0]?.agent, "the list promises no answer").toBeUndefined();
    const detail = (await app.inject({ method: "GET", url: `/rc-search/api/saved/${id}`, headers: headers("one") })).json() as {
      entry: { agent?: unknown; q: string };
    };
    expect(detail.entry.agent, "and the entry delivers none").toBeUndefined();
    // The search itself stays: the period concerns the history only.
    expect(detail.entry.q).toBe("Invoice");
    await app.close();
  });

  it("delivers a history inside its period", async () => {
    const store = memorySavedStore();
    const id = withHistory(store, "2026-11-15T00:00:00.000Z");
    const app = build(store, {
      now: clock,
      agentRetentionDays: () => 30,
      // The source must still be readable, otherwise the text stays withheld
      // (2.0.0 point 3) — that is checked in its own block.
      messages: messageStock([{ id: "mrs-message-1", rid: "r1" }]),
    });
    const listed = (await app.inject({ method: "GET", url: "/rc-search/api/saved", headers: headers("one") })).json() as {
      entries: Array<{ agent?: { question: string } }>;
    };
    expect(listed.entries[0]?.agent?.question).toBe(run.question);
    const detail = (await app.inject({ method: "GET", url: `/rc-search/api/saved/${id}`, headers: headers("one") })).json() as {
      entry: { agent?: { answer?: string } };
    };
    expect(detail.entry.agent?.answer).toBe(run.answer);
    await app.close();
  });

  it("reads the period on every request instead of once", async () => {
    const store = memorySavedStore();
    withHistory(store, "2026-10-01T00:00:00.000Z");
    let days = 30;
    const app = build(store, { now: clock, agentRetentionDays: () => days });
    const before = (await app.inject({ method: "GET", url: "/rc-search/api/saved", headers: headers("one") })).json() as {
      entries: Array<{ agent?: unknown }>;
    };
    expect(before.entries[0]?.agent).toBeUndefined();
    days = 0;
    const after = (await app.inject({ method: "GET", url: "/rc-search/api/saved", headers: headers("one") })).json() as {
      entries: Array<{ agent?: unknown }>;
    };
    expect(after.entries[0]?.agent, "0 lifts the period at once").toBeDefined();
    await app.close();
  });

  it("keeps every history while no period is configured", async () => {
    const store = memorySavedStore();
    withHistory(store, "2020-01-01T00:00:00.000Z");
    const app = build(store, { now: clock });
    const listed = (await app.inject({ method: "GET", url: "/rc-search/api/saved", headers: headers("one") })).json() as {
      entries: Array<{ agent?: unknown }>;
    };
    expect(listed.entries[0]?.agent).toBeDefined();
    await app.close();
  });
});

/* ------------------------------- the sources checked on open (2.0.0 point 3) */

/** A message store with a fixed stock; what is not in it is gone. */
function messageStock(stock: Array<{ id: string; rid: string }>): MessageSource {
  return {
    findMessage: async (id) => {
      const found = stock.find((message) => message.id === id);
      if (found === undefined) return undefined;
      return { id: found.id, rid: found.rid, ts: "2026-12-01T10:00:00.000Z", text: "Text", author: { username: "mira" } };
    },
    neighbours: async () => ({ before: [], after: [] }),
  };
}

/** An entry whose answer cites two messages. */
function withTwoSources(store: SavedStore): string {
  const entry = store.save("u-one", state);
  store.attachAgent("u-one", state, {
    question: run.question,
    answer: "The invoice was 120 euros [1], the reminder 80 [2].",
    citations: [
      { n: 1, id: "mrs-message-1", room: "mrs-channel" },
      { n: 2, id: "mrs-message-2", room: "mrs-channel" },
    ],
    at: "2026-12-08T10:00:00.000Z",
  });
  return entry.id;
}

interface DetailBody {
  entry: { agent?: { question: string; answer?: string; citations: unknown[]; sourcesUnavailable?: true } };
}

describe("check of the sources on open", () => {
  it("delivers the answer while every source is readable", async () => {
    const store = memorySavedStore();
    const id = withTwoSources(store);
    const app = build(store, {
      now: clock,
      messages: messageStock([
        { id: "mrs-message-1", rid: "r1" },
        { id: "mrs-message-2", rid: "r1" },
      ]),
    });
    const body = (await app.inject({ method: "GET", url: `/rc-search/api/saved/${id}`, headers: headers("one") })).json() as DetailBody;
    expect(body.entry.agent?.answer).toContain("120 euros");
    expect(body.entry.agent?.citations).toHaveLength(2);
    expect(body.entry.agent?.sourcesUnavailable).toBeUndefined();
    await app.close();
  });

  it("withholds the text when a cited message is gone", async () => {
    const store = memorySavedStore();
    const id = withTwoSources(store);
    const app = build(store, {
      now: clock,
      messages: messageStock([{ id: "mrs-message-1", rid: "r1" }]),
    });
    const body = (await app.inject({ method: "GET", url: `/rc-search/api/saved/${id}`, headers: headers("one") })).json() as DetailBody;
    // The text may repeat what the vanished message said: it stays in the store
    // but is not delivered.
    expect(body.entry.agent?.answer).toBeUndefined();
    expect(body.entry.agent?.sourcesUnavailable).toBe(true);
    // The question stays, and the source that is still readable stays as well.
    expect(body.entry.agent?.question).toBe(run.question);
    expect(body.entry.agent?.citations).toEqual([{ n: 1, id: "mrs-message-1", room: "mrs-channel" }]);
    await app.close();
  });

  it("withholds the text when the room is no longer readable", async () => {
    const store = memorySavedStore();
    const id = withTwoSources(store);
    // Both messages exist, but one hangs in a room the person is not subscribed
    // to any more — the withdrawn right or the removed DM participant.
    const app = build(store, {
      now: clock,
      messages: messageStock([
        { id: "mrs-message-1", rid: "r1" },
        { id: "mrs-message-2", rid: "r-foreign" },
      ]),
    });
    const body = (await app.inject({ method: "GET", url: `/rc-search/api/saved/${id}`, headers: headers("one") })).json() as DetailBody;
    expect(body.entry.agent?.answer).toBeUndefined();
    expect(body.entry.agent?.sourcesUnavailable).toBe(true);
    expect(body.entry.agent?.citations).toEqual([{ n: 1, id: "mrs-message-1", room: "mrs-channel" }]);
    await app.close();
  });

  it("withholds the text when no check is possible at all", async () => {
    const store = memorySavedStore();
    const id = withTwoSources(store);
    // Without a message source nothing can be proven, so nothing is delivered.
    const app = build(store, { now: clock, messages: undefined });
    const body = (await app.inject({ method: "GET", url: `/rc-search/api/saved/${id}`, headers: headers("one") })).json() as DetailBody;
    expect(body.entry.agent?.answer).toBeUndefined();
    expect(body.entry.agent?.sourcesUnavailable).toBe(true);
    await app.close();
  });

  it("asks no source store for a history that is past its period", async () => {
    const store = memorySavedStore();
    const asked: string[] = [];
    withHistory(store, "2026-10-01T00:00:00.000Z");
    const app = build(store, {
      now: clock,
      agentRetentionDays: () => 30,
      messages: {
        findMessage: async (id) => {
          asked.push(id);
          return { id, rid: "r1", ts: "2026-12-01T10:00:00.000Z", text: "Text", author: { username: "mira" } };
        },
        neighbours: async () => ({ before: [], after: [] }),
      },
    });
    await app.inject({ method: "GET", url: "/rc-search/api/saved", headers: headers("one") });
    const listed = (await app.inject({ method: "GET", url: "/rc-search/api/saved", headers: headers("one") })).json() as {
      entries: Array<{ id: string }>;
    };
    await app.inject({ method: "GET", url: `/rc-search/api/saved/${listed.entries[0]!.id}`, headers: headers("one") });
    // A history that is gone needs no check: the period decides before the
    // sources are asked.
    expect(asked).toEqual([]);
    await app.close();
  });

  it("keeps the run when the write fails so that a retry can save it", async () => {
    const inner = memorySavedStore();
    const failing: SavedStore = {
      list: (userId, limit) => inner.list(userId, limit),
      get: (userId, id) => inner.get(userId, id),
      save: (userId, scope) => inner.save(userId, scope),
      attachAgent: () => {
        throw new Error("database is locked");
      },
      markSeen: (userId, id) => inner.markSeen(userId, id),
      remove: (userId, id) => inner.remove(userId, id),
      clearAgent: (userId, id) => inner.clearAgent(userId, id),
      clear: (userId) => inner.clear(userId),
      sweepAgents: (days, now) => inner.sweepAgents(days, now),
      close: () => inner.close(),
    };
    const pending = memoryPendingAgents();
    pending.put("u-one", state, run);
    const app = build(failing, { pending, now: clock });
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/saved",
      headers: headers("one"),
      payload: { state, agent: true },
    });
    expect(response.statusCode, "the write failed").toBe(500);
    expect(pending.take("u-one", state), "the run is back in the slot").toEqual(run);
    await app.close();
  });

  it("withholds the text of an answer that names no source", async () => {
    const store = memorySavedStore();
    const entry = store.save("u-one", state);
    // A history without a citation cannot be checked — the text could repeat a
    // message nobody can look up any more (2.0.0 point 3).
    store.attachAgent("u-one", state, {
      question: "What is the channel called?",
      answer: "The channel is called test-channel.",
      citations: [],
      at: "2026-12-08T10:00:00.000Z",
    });
    const app = build(store, { now: clock, messages: messageStock([{ id: "mrs-message-1", rid: "r1" }]) });
    const body = (await app.inject({ method: "GET", url: `/rc-search/api/saved/${entry.id}`, headers: headers("one") })).json() as DetailBody;
    expect(body.entry.agent?.answer).toBeUndefined();
    expect(body.entry.agent?.sourcesUnavailable).toBe(true);
    await app.close();
  });

  it("reports a failing source store instead of only withholding", async () => {
    const store = memorySavedStore();
    const id = withTwoSources(store);
    const reported: string[] = [];
    const app = build(store, {
      now: clock,
      report: (message) => reported.push(message),
      messages: {
        findMessage: async () => {
          throw new Error("index not reachable");
        },
        neighbours: async () => ({ before: [], after: [] }),
      },
    });
    await app.inject({ method: "GET", url: `/rc-search/api/saved/${id}`, headers: headers("one") });
    // The person sees the notice either way; the operation has to see the cause.
    expect(reported, "one report per request, not one per source").toHaveLength(1);
    await app.close();
  });

  it("asks the source store once per message, not once per citation", async () => {
    const store = memorySavedStore();
    const entry = store.save("u-one", state);
    store.attachAgent("u-one", state, {
      question: run.question,
      answer: "The same source twice [1] and once more [2].",
      citations: [
        { n: 1, id: "mrs-message-1" },
        { n: 2, id: "mrs-message-1" },
        { n: 3, id: "mrs-message-1" },
      ],
      at: "2026-12-08T10:00:00.000Z",
    });
    const asked: string[] = [];
    const app = build(store, {
      now: clock,
      messages: {
        findMessage: async (id) => {
          asked.push(id);
          return { id, rid: "r1", ts: "2026-12-01T10:00:00.000Z", text: "Text", author: { username: "mira" } };
        },
        neighbours: async () => ({ before: [], after: [] }),
      },
    });
    const body = (await app.inject({ method: "GET", url: `/rc-search/api/saved/${entry.id}`, headers: headers("one") })).json() as DetailBody;
    expect(asked, "the same id is looked up once").toEqual(["mrs-message-1"]);
    expect(body.entry.agent?.answer, "all three citations point at a readable message").toContain("same source twice");
    await app.close();
  });

});

describe("POST /api/saved with the agent slot", () => {
  it("moves the waiting run into the entry when the click asks for it", async () => {
    const store = memorySavedStore();
    const pending = memoryPendingAgents();
    pending.put("u-one", state, run);
    const app = build(store, { pending, now: clock });
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/saved",
      headers: headers("one"),
      payload: { state, agent: true },
    });
    expect(response.statusCode, "the click is accepted").toBe(200);
    const entries = (await app.inject({ method: "GET", url: "/rc-search/api/saved", headers: headers("one") })).json() as {
      entries: Array<{ id: string; agent?: { question: string; at: string } }>;
    };
    expect(entries.entries, "one entry").toHaveLength(1);
    // The list carries the question as the mark; the period starts with the click.
    expect(entries.entries[0]?.agent).toEqual({ question: run.question, at: "2026-12-09T10:00:00.000Z" });
    // And the slot is consumed: a second click does not attach it again.
    expect(pending.take("u-one", state), "the slot is empty afterwards").toBeUndefined();
    await app.close();
  });

  it("leaves the run waiting when the click does not ask for it", async () => {
    const pending = memoryPendingAgents();
    pending.put("u-one", state, run);
    const app = build(memorySavedStore(), { pending, now: clock });
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/saved",
      headers: headers("one"),
      payload: { state },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { entry: { agent?: unknown } };
    expect(body.entry.agent, "the entry carries no history").toBeUndefined();
    expect(pending.take("u-one", state), "the run is still waiting").toEqual(run);
    await app.close();
  });

  it("stores the search alone when no run is waiting", async () => {
    const app = build(memorySavedStore(), { pending: memoryPendingAgents(), now: clock });
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/saved",
      headers: headers("one"),
      payload: { state, agent: true },
    });
    expect(response.statusCode, "nothing to attach is no error").toBe(200);
    expect((response.json() as { entry: { agent?: unknown } }).entry.agent).toBeUndefined();
    await app.close();
  });

  it("takes the run of another scope into no entry", async () => {
    const pending = memoryPendingAgents();
    pending.put("u-one", { ...state, q: "Cancellation" }, run);
    const app = build(memorySavedStore(), { pending, now: clock });
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/saved",
      headers: headers("one"),
      payload: { state, agent: true },
    });
    expect((response.json() as { entry: { agent?: unknown } }).entry.agent, "the question belongs elsewhere").toBeUndefined();
    expect(pending.take("u-one", { ...state, q: "Cancellation" }), "and stays in its own scope").toEqual(run);
    await app.close();
  });

  it("rejects a flag that is not a boolean with 400", async () => {
    const app = build(memorySavedStore(), { pending: memoryPendingAgents(), now: clock });
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/saved",
      headers: headers("one"),
      payload: { state, agent: "yes" },
    });
    expect(response.statusCode).toBe(400);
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
    // A readable source: without one the text stays withheld (2.0.0 point 3).
    const app = build(store, { messages: messageStock([{ id: "mrs-message-1", rid: "r1" }]) });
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
