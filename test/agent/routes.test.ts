// SPDX-License-Identifier: AGPL-3.0-only

/**
 * HTTP route of the agent (Plan Task 7.2): output as server-sent events.
 *
 * What is checked is the layer in front of the model: login, role, agent
 * switched on, daily limit and the event format. The loop itself is
 * replaced — what it does stands in run.test.ts.
 */

import { request, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { AuthService, type FetchLike } from "../../src/auth/user.ts";
import { MemoryStore } from "../../src/config/store.ts";
import { ProviderStore } from "../../src/admin/providers.ts";
import { memoryPendingAgents, type PendingAgents } from "../../src/saved/pending.ts";
import { registerAgentRoutes, type AgentRouteSettings } from "../../src/agent/routes.ts";
import { frame } from "../../src/agent/runs.ts";
import type { AgentEvent, RunOptions } from "../../src/agent/run.ts";
import type { SearchClient } from "../../src/search/query.ts";

const fetchImpl: FetchLike = async (_url, init) => {
  const token = (init?.headers ?? {})["X-Auth-Token"];
  if (token === "user") {
    return { status: 200, json: async () => ({ success: true, _id: "u-user", username: "mira", roles: ["user"] }) };
  }
  if (token === "guest") {
    return { status: 200, json: async () => ({ success: true, _id: "u-guest", username: "guest", roles: ["guest"] }) };
  }
  if (token === "eng") {
    // A person whose Rocket.Chat account speaks English (K-096): the prompt and
    // the search words follow this, not the installation default.
    return {
      status: 200,
      json: async () => ({ success: true, _id: "u-eng", username: "eve", roles: ["user"], language: "en" }),
    };
  }
  return { status: 401, json: async () => ({ success: false }) };
};

const settings: AgentRouteSettings = {
  enabled: true,
  allowedRoles: ["user"],
  roomTypes: ["c", "p"],
  maxSteps: 3,
  maxMessages: 20,
  maxRunSeconds: 90,
  systemPrompt: "Answer briefly.",
  requestsPerDay: 2,
  warnExternal: true,
  uiLanguage: "de",
};

function headers(who: "user" | "guest" | "eng" | "none"): Record<string, string> {
  return who === "none" ? {} : { "x-user-id": `u-${who}`, "x-auth-token": who };
}

function build(
  options: {
    settings?: Partial<AgentRouteSettings>;
    script?: AgentEvent[];
    profile?: { external?: boolean; apiKey?: string; contextWindow?: number; maxTokens?: number };
    state?: MemoryStore;
    now?: () => Date;
    run?: Parameters<typeof registerAgentRoutes>[1]["run"];
    /** The slot of the last run; the route fills it, the click moves it (2.0.0 point 1). */
    pending?: PendingAgents;
    messages?: Parameters<typeof registerAgentRoutes>[1]["messages"];
  } = {},
) {
  const state = options.state ?? new MemoryStore();
  const providers = new ProviderStore(state, { secretKey: "test-secret" });
  providers.save({
    id: "privat",
    name: "PrivateBob",
    baseUrl: "https://llm.invalid/v1",
    model: "privateBob",
    ...(options.profile?.apiKey !== undefined ? { apiKey: options.profile.apiKey } : { apiKey: "sk-test" }),
    ...(options.profile?.contextWindow !== undefined ? { contextWindow: options.profile.contextWindow } : {}),
    ...(options.profile?.maxTokens !== undefined ? { maxTokens: options.profile.maxTokens } : {}),
    external: options.profile?.external === true,
  });
  providers.setDefault("privat");
  const seen: RunOptions[] = [];
  const app = Fastify();
  registerAgentRoutes(app, {
    basePath: "/rc-search",
    auth: new AuthService({
      rcApiUrl: "http://rc.invalid",
      subscriptions: { roomsFor: async () => new Set(["channel"]) },
      cacheSeconds: 0,
      fetchImpl,
    }),
    settings: () => ({ ...settings, ...(options.settings ?? {}) }),
    providers,
    state,
    search: {} as SearchClient,
    alias: "rcsearch-messages",
    searchConfig: { pageSize: 25, recencyWeight: 0.2, recencyHalfLifeDays: 180 },
    messages: options.messages ?? {
      // The context is checked against the store (K-031): identifier and room
      // have to match. "ctx-foreign" delivers a different room than claimed,
      // "unknown" does not exist.
      findMessage: async (id: string) =>
        id === "unknown"
          ? undefined
          : {
              id,
              rid: id === "ctx-foreign" ? "other" : "channel",
              ts: "2026-11-28T10:00:00.000Z",
              text: "From the store",
              author: { username: "mira" },
            },
      neighbours: async () => ({ before: [], after: [] }),
    },
    rooms: {
      listFor: async () => [],
      listByIds: async (_user, ids) => ids.map((id) => ({ id, name: `Name ${id}`, type: "c" })),
    },
    threads: { thread: async () => [] },
    roomTypes: { typesFor: async (rids: string[]) => new Map(rids.map((rid) => [rid, "c"])) },
    now: options.now ?? (() => new Date("2026-12-02T09:00:00Z")),
    ...(options.pending !== undefined ? { pending: options.pending } : {}),
    run:
      options.run ??
      (async function* (input: RunOptions) {
        seen.push(input);
        for (const event of options.script ?? [{ type: "done", steps: 0, delivered: 0, citations: [] }]) {
          yield event;
        }
      }),
  });
  return { app, state, seen };
}

describe("SSE frame", () => {
  it("a message text with line breaks does not split the frame", () => {
    const text = frame({
      type: "text",
      text: 'a\n\nevent: error\ndata: {"code":"x"}',
    });
    // Exactly one data line: the JSON masks the line breaks.
    expect(text.split("\n").filter((line) => line.startsWith("data:"))).toHaveLength(1);
    expect(text.startsWith("event: text\n")).toBe(true);
    expect(text.endsWith("\n\n")).toBe(true);
  });

  it("carries the sequence number in front of the event, so a lost client can resume", () => {
    const text = frame({ type: "text", text: "hello" }, 7);
    expect(text.split("\n")[0]).toBe("id: 7");
    expect(text).toContain("event: text\n");
    // Without a number the frame stays what it was: nothing to resume from.
    expect(frame({ type: "text", text: "hello" }).startsWith("event: text")).toBe(true);
  });
});

describe("POST /api/agent: access", () => {
  it("without a login the route answers 401", async () => {
    const { app } = build();
    const response = await app.inject({ method: "POST", url: "/rc-search/api/agent", payload: { question: "Invoice?" } });
    expect(response.statusCode).toBe(401);
    expect(response.body).not.toContain("event:");
    await app.close();
  });

  it("without a permitted role the route answers 403", async () => {
    const { app } = build();
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("guest"),
      payload: { question: "Invoice?" },
    });
    expect(response.statusCode).toBe(403);
    await app.close();
  });

  it("if the agent is switched off, the route answers 404", async () => {
    const { app, seen } = build({ settings: { enabled: false } });
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: { question: "Invoice?" },
    });
    expect(response.statusCode).toBe(404);
    expect(seen).toHaveLength(0);
    await app.close();
  });

  it("if the question is missing, the route answers 400", async () => {
    const { app } = build();
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: { question: "   " },
    });
    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it("after the daily limit the route answers 429 without calling the provider", async () => {
    const state = new MemoryStore();
    state.set("agent.daily.2026-12-02.u-user", "2");
    const { app, seen } = build({ state });
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: { question: "Invoice?" },
    });
    expect(response.statusCode).toBe(429);
    expect((response.json() as { message: string }).message).toMatch(/daily limit/i);
    expect(seen).toHaveLength(0);
    await app.close();
  });

  it("a run without readable rooms does not use up the daily limit", async () => {
    const state = new MemoryStore();
    const { app } = build({
      state,
      script: [{ type: "error", code: "no_rooms", message: "direct conversations only" }],
    });
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: { question: "Invoice?" },
    });
    expect(response.body).toContain("no_rooms");
    expect(state.get("agent.daily.2026-12-02.u-user")).toBeUndefined();
    await app.close();
  });
});

describe("POST /api/agent: events", () => {
  it("delivers status, text, citation and end as server-sent events", async () => {
    const { app } = build({
      script: [
        { type: "status", text: "Search for “invoice”: 1 hit" },
        { type: "text", text: "The invoice is paid " },
        { type: "citation", n: 1, id: "m1", room: "Channel" },
        { type: "text", text: "[1]." },
        { type: "done", steps: 1, delivered: 1, citations: [1] },
      ],
    });
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: { question: "Is the invoice paid?" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toMatch(/text\/event-stream/);
    expect(response.headers["cache-control"]).toContain("no-cache");
    expect(response.body).toContain("event: status");
    expect(response.body).toContain("event: text");
    expect(response.body).toContain("event: citation");
    expect(response.body).toContain("event: done");
    expect(response.body).toContain('"id":"m1"');
    await app.close();
  });

  it("a provider failure ends as event error, and the service keeps answering", async () => {
    const { app } = build({
      script: [{ type: "error", code: "provider_unreachable", message: "The provider is not reachable." }],
    });
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: { question: "Invoice?" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain("event: error");
    expect(response.body).toContain("provider_unreachable");

    const again = await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: { question: "Once more?" },
    });
    expect(again.statusCode).toBe(200);
    await app.close();
  });

  it("the loop gets the profile, the default profile and the settings", async () => {
    const { app, seen } = build();
    await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: { question: "Invoice?" },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.settings).toMatchObject({ maxSteps: 3, maxMessages: 20, roomTypes: ["c", "p"] });
    expect(seen[0]?.user.userId).toBe("u-user");
    expect(seen[0]?.language).toBe("Deutsch");
    await app.close();
  });

  it("the run gets its total time from agent.maxRunSeconds (2.0.0)", async () => {
    const { app, seen } = build({ settings: { maxRunSeconds: 600 } });
    await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: { question: "Invoice?" },
    });
    expect(seen[0]?.maxRunMs).toBe(600_000);
    await app.close();
  });

  it("bounds the total time to 10 s … 3600 s", async () => {
    for (const [value, expected] of [
      [0, 10_000],
      [5, 10_000],
      [90, 90_000],
      [7200, 3_600_000],
    ] as const) {
      const { app, seen } = build({ settings: { maxRunSeconds: value } });
      await app.inject({
        method: "POST",
        url: "/rc-search/api/agent",
        headers: headers("user"),
        payload: { question: "Invoice?" },
      });
      expect(seen[0]?.maxRunMs, `agent.maxRunSeconds = ${value}`).toBe(expected);
      await app.close();
    }
  });

  it("the prompt language follows the account, not the installation (K-096)", async () => {
    // One index serves everybody, but the words a person reads are their own:
    // the answer language and the search operators follow the account language.
    const { app, seen } = build();
    await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("eng"),
      payload: { question: "invoice?" },
    });
    expect(seen[0]?.language).toBe("English");
    // The tool description the run receives names the English operators.
    const engine = seen[0]?.tools({ userId: "u-eng", username: "eve", roles: ["user"], allowedRoomIds: new Set(["channel"]) });
    const search = engine?.definitions.find((tool) => tool.name === "search_messages");
    expect(search?.description, "English person, English words").toContain("author:");
    expect(search?.description, "English person, English words").not.toContain("autor:");
    await app.close();
  });

  it("falls back to the installation language when the account names none", async () => {
    const { app, seen } = build({ settings: { uiLanguage: "en" } });
    await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: { question: "Invoice?" },
    });
    expect(seen[0]?.language).toBe("English");
    await app.close();
  });

  it("the request cannot choose a profile — the administration decides", async () => {
    const { app, seen } = build();
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: { question: "Invoice?", profile: "doesnotexist" },
    });
    // A modified client may not force an external profile; the body ignores the
    // field instead of rejecting or obeying it.
    expect(response.statusCode).toBe(200);
    expect(seen).toHaveLength(1);
    await app.close();
  });

  it("an empty agent.defaultProvider falls back to the profile of the administration", async () => {
    // The field in the administration can be cleared; a stored empty value then
    // must not shadow the profile that is set as default.
    const { app, seen } = build({ settings: { defaultProvider: "" } });
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: { question: "Invoice?" },
    });
    expect(response.statusCode).toBe(200);
    expect(seen).toHaveLength(1);
    await app.close();
  });

  it("rejects a question over 1000 characters", async () => {
    const { app, seen } = build();
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: { question: "x".repeat(1001) },
    });
    expect(response.statusCode).toBe(400);
    expect(seen).toHaveLength(0);
    await app.close();
  });

  it("allows only one request per person at a time", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const state = new MemoryStore();
    const providers = new ProviderStore(state, { secretKey: "test-secret" });
    providers.save({ id: "privat", name: "P", baseUrl: "https://llm.invalid/v1", model: "m", apiKey: "sk" });
    providers.setDefault("privat");
    const app = Fastify();
    registerAgentRoutes(app, {
      basePath: "/rc-search",
      auth: new AuthService({
        rcApiUrl: "http://rc.invalid",
        subscriptions: { roomsFor: async () => new Set(["channel"]) },
        cacheSeconds: 0,
        fetchImpl,
      }),
      settings: () => settings,
      providers,
      state,
      search: {} as SearchClient,
      alias: "rcsearch-messages",
      searchConfig: { pageSize: 25, recencyWeight: 0.2, recencyHalfLifeDays: 180 },
      messages: { findMessage: async () => undefined, neighbours: async () => ({ before: [], after: [] }) },
      rooms: { listFor: async () => [], listByIds: async () => [] },
      threads: { thread: async () => [] },
      roomTypes: { typesFor: async (rids: string[]) => new Map(rids.map((rid) => [rid, "c"])) },
      run: async function* () {
        yield { type: "status", text: "working" };
        await gate;
        yield { type: "done", steps: 0, delivered: 0, citations: [] };
      },
    });

    const first = app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: { question: "First?" },
    });
    // Wait until the stream is open, then the second request.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const second = await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: { question: "Second?" },
    });
    expect(second.statusCode).toBe(429);
    expect((second.json() as { message: string }).message).toMatch(/already running/i);
    release();
    expect((await first).statusCode).toBe(200);
    await app.close();
  });
});

describe("GET /api/agent/config", () => {
  it("reports the profile and the warning about external providers to those entitled", async () => {
    const { app } = build({ profile: { external: true } });
    const response = await app.inject({ url: "/rc-search/api/agent/config", headers: headers("user") });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      enabled: true,
      external: true,
      warnExternal: true,
      provider: { id: "privat", name: "PrivateBob", model: "privateBob" },
    });
    // No key, no base address in the answer.
    expect(response.body).not.toContain("sk-test");
    expect(response.body).not.toContain("llm.invalid");
    await app.close();
  });

  it("for those not entitled the agent stays off, without giving anything away", async () => {
    const { app } = build();
    const response = await app.inject({ url: "/rc-search/api/agent/config", headers: headers("guest") });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ enabled: false });
    await app.close();
  });
});

describe("POST /api/agent: abort", () => {
  it("an explicit stop reaches the run and releases the lock immediately", async () => {
    let sawAbort = false;
    const { app } = build({
      run: async function* (input: RunOptions) {
        yield { type: "status", text: "Search running" };
        await new Promise<void>((resolve) => {
          input.signal?.addEventListener("abort", () => resolve(), { once: true });
          setTimeout(resolve, 5000);
        });
        if (!input.signal?.aborted) throw new Error("The run was not aborted");
        sawAbort = true;
      },
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    try {
      const { port } = app.server.address() as AddressInfo;
      const first = request({
        host: "127.0.0.1",
        port,
        method: "POST",
        path: "/rc-search/api/agent",
        headers: { ...headers("user"), "content-type": "application/json" },
      });
      const opened = new Promise<IncomingMessage>((resolve) => first.on("response", resolve));
      first.end(JSON.stringify({ question: "Very slowly please" }));
      const response = await opened;
      const runId = String(response.headers["x-agent-run"]);
      response.resume();
      await new Promise((resolve) => setTimeout(resolve, 200));

      // Since 2.0.0 a lost connection no longer ends the run: the person's stop
      // says so itself, in the request that carries no body.
      const stopped = await app.inject({
        method: "DELETE",
        url: `/rc-search/api/agent/runs/${runId}`,
        headers: { "x-user-id": "u-user", "x-auth-token": "user" },
      });
      expect(stopped.statusCode).toBe(200);
      first.socket!.end();
      for (let i = 0; i < 40 && !sawAbort; i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
      expect(sawAbort, "the stop reaches the running agent run").toBe(true);

      const second = await app.inject({
        method: "POST",
        url: "/rc-search/api/agent",
        headers: headers("user"),
        payload: { question: "Once more" },
      });
      expect(second.statusCode, "the lock is free after the stop").toBe(200);
    } finally {
      await app.close();
    }
  });
});

describe("history of a run and the click (2.0.0 point 1)", () => {
  const state = { q: "Invoice", rooms: [] as string[], authors: [] as string[], hasFile: false };
  /** The same state as the route reads it: the slot is keyed by these values. */
  const scope = { ...state, authorsFree: [], after: "", before: "", threads: "include" as const, sort: "newest" as const };

  it("keeps the finished run in the slot for the click on 'Save search'", async () => {
    const pending = memoryPendingAgents();
    const { app } = build({
      pending,
      script: [
        { type: "text", text: "The invoice came to 120 euros [1]." },
        { type: "citation", n: 1, id: "mrs-message-1", author: "Test person", room: "mrs-channel" },
        { type: "done", steps: 1, delivered: 1, citations: [1] },
      ],
    });
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: { question: "Invoice?", state },
    });
    expect(response.statusCode).toBe(200);
    // Question, answer and sources wait for the click — nothing is stored yet.
    expect(pending.take("u-user", scope)).toEqual({
      question: "Invoice?",
      answer: "The invoice came to 120 euros [1].",
      citations: [{ n: 1, id: "mrs-message-1", author: "Test person", room: "mrs-channel" }],
    });
    await app.close();
  });

  it("keeps nothing without state in the body", async () => {
    const pending = memoryPendingAgents();
    const { app } = build({ pending });
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: { question: "Invoice?" },
    });
    expect(response.statusCode).toBe(200);
    expect(pending.take("u-user", scope), "without a scope nobody can claim it").toBeUndefined();
    await app.close();
  });

  it("keeps nothing when the answer stayed empty", async () => {
    const pending = memoryPendingAgents();
    const { app } = build({
      pending,
      script: [{ type: "done", steps: 0, delivered: 0, citations: [] }],
    });
    await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: { question: "Invoice?", state },
    });
    expect(pending.take("u-user", scope), "an empty answer is no history").toBeUndefined();
    await app.close();
  });

  it("keeps nothing when the answer names no source", async () => {
    const pending = memoryPendingAgents();
    const { app } = build({
      pending,
      script: [
        { type: "text", text: "The channel is called test-channel." },
        { type: "done", steps: 1, delivered: 0, citations: [] },
      ],
    });
    await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: { question: "What is the channel called?", state },
    });
    // Without a source the answer text can never be checked again (2.0.0 point
    // 3), so it does not become a stored history: the click then stores the
    // search alone.
    expect(pending.take("u-user", scope), "an unsourced answer is not history").toBeUndefined();
    await app.close();
  });

  it("rejects an invalid state with 400 before the provider runs", async () => {
    const pending = memoryPendingAgents();
    const { app, seen } = build({ pending });
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: { question: "Invoice?", state: { ...state, sort: "random" } },
    });
    expect(response.statusCode).toBe(400);
    expect(seen).toHaveLength(0);
    await app.close();
  });
});

describe("POST /api/agent: context of the search (K-031)", () => {
  const hit = (index: number, overrides: Record<string, unknown> = {}) => ({
    id: `ctx-${index}`,
    rid: "channel",
    author: "mira",
    ts: "2026-11-28T10:00:00.000Z",
    text: `Message ${index}`,
    ...overrides,
  });

  it("passes the context on to the run", async () => {
    const { app, seen } = build();
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: { question: "And what was that?", context: [hit(1), hit(2)] },
    });
    expect(response.statusCode).toBe(200);
    expect(seen[0]?.context?.map((entry) => [entry.id, entry.rid])).toEqual([
      ["ctx-1", "channel"],
      ["ctx-2", "channel"],
    ]);
    await app.close();
  });

  it("shortens the text of a hit to 500 characters", async () => {
    const { app, seen } = build();
    await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: { question: "And what was that?", context: [hit(1, { text: "x".repeat(900) })] },
    });

    expect(seen[0]?.context?.[0]?.text).toHaveLength(500);
    await app.close();
  });

  it("accepts at most 30 hits", async () => {
    const { app, seen } = build();
    await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: { question: "And what was that?", context: Array.from({ length: 35 }, (_, index) => hit(index)) },
    });

    expect(seen[0]?.context).toHaveLength(30);
    await app.close();
  });

  it("skips unusable entries instead of rejecting the question", async () => {
    const { app, seen } = build();
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: {
        question: "And what was that?",
        context: [
          null,
          { id: "", rid: "channel", text: "without identifier" },
          { id: "ctx-1", rid: "", text: "without room" },
          { id: "ctx-2", rid: "channel" },
          hit(3, { author: 42 }),
        ],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(seen[0]?.context?.map((entry) => entry.id)).toEqual(["ctx-3"]);
    await app.close();
  });

  it("without context the run stays without context", async () => {
    const { app, seen } = build();
    await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: { question: "Invoice?" },
    });

    expect(seen[0]?.context).toBeUndefined();
    await app.close();
  });

  it("takes identifier, room, time and person from the store, not from the request", async () => {
    const { app, seen } = build();
    await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: {
        question: "And what was that?",
        context: [hit(1, { ts: "1999-01-01T00:00:00.000Z", author: "claim", text: "The snippet" })],
      },
    });

    expect(seen[0]?.context?.[0]).toEqual({
      id: "ctx-1",
      rid: "channel",
      author: "mira",
      ts: "2026-11-28T10:00:00.000Z",
      room: "Name channel",
      text: "The snippet",
    });
    await app.close();
  });

  it("discards a hit whose identifier belongs to another room", async () => {
    const { app, seen } = build();
    await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: { question: "And what was that?", context: [hit(1, { id: "ctx-foreign", rid: "channel" })] },
    });

    expect(seen[0]?.context).toBeUndefined();
    await app.close();
  });

  it("discards a hit from a room the person does not read", async () => {
    const { app, seen } = build();
    await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: { question: "And what was that?", context: [hit(1, { rid: "other" })] },
    });

    expect(seen[0]?.context).toBeUndefined();
    await app.close();
  });

  it("discards an identifier that does not exist in the store", async () => {
    const { app, seen } = build();
    await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: { question: "And what was that?", context: [hit(1, { id: "unknown" })] },
    });

    expect(seen[0]?.context).toBeUndefined();
    await app.close();
  });

  it("continues without context when the store does not answer", async () => {
    const { app, seen } = build({
      messages: {
        findMessage: async () => {
          throw new Error("Mongo gone");
        },
        neighbours: async () => ({ before: [], after: [] }),
      },
    });
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: { question: "And what was that?", context: [hit(1)] },
    });

    expect(response.statusCode).toBe(200);
    expect(seen[0]?.context).toBeUndefined();
    expect(response.body).toContain("event: done");
    await app.close();
  });

  it("a context that is not a list is rejected", async () => {
    const { app, seen } = build();
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: { question: "Invoice?", context: "all" },
    });

    expect(response.statusCode).toBe(400);
    expect(seen).toHaveLength(0);
    await app.close();
  });

  it("a rejected context does not use up a daily allowance", async () => {
    // The body check stands before the daily limit: a client error must not
    // cost the person the question.
    const { app, state } = build();
    const rejected = await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: { question: "Invoice?", context: "all" },
    });

    expect(rejected.statusCode).toBe(400);
    expect(state.get("agent.daily.2026-12-02.u-user")).toBeUndefined();
    await app.close();
  });
});

describe("POST /api/agent: history of the conversation (K-067)", () => {
  it("accepts the history with question and answer and passes it to the run", async () => {
    const { app, seen } = build();
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: {
        question: "And the third one of those?",
        history: [
          { question: "Which invoices are open?", answer: "Three invoices, the first one is [1]." },
          { question: "Who raised the second?", answer: "The second comes from mira [2]." },
        ],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(seen[0]?.history).toEqual([
      { question: "Which invoices are open?", answer: "Three invoices, the first one is [1]." },
      { question: "Who raised the second?", answer: "The second comes from mira [2]." },
    ]);
    await app.close();
  });

  it("accepts a 3 MB history", async () => {
    const { app, seen } = build();
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: {
        question: "What is in the rest?",
        history: [{ question: "Read this.", answer: "a".repeat(3_000_000) }],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(seen[0]?.history?.[0]?.answer).toHaveLength(3_000_000);
    await app.close();
  });

  it("rejects a history that is too large without a login with 401, before it is read in", async () => {
    // The latch against memory load stands before parsing: an unknown caller
    // must not be able to write 8 MB into the service. The 401 (instead of
    // 413) proves that the login is checked before the body.
    const { app } = build();
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      payload: { question: "Invoice?", history: [{ question: "x", answer: "a".repeat(9_000_000) }] },
    });

    expect(response.statusCode).toBe(401);
    await app.close();
  });

  it("rejects 9 MB with a clear message", async () => {    const { app, seen } = build();
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: {
        question: "What is in the rest?",
        history: [{ question: "Read this.", answer: "a".repeat(9_000_000) }],
      },
    });

    expect(response.statusCode).toBe(413);
    expect((response.json() as { message: string }).message).toMatch(/too large/i);
    expect(seen).toHaveLength(0);
    await app.close();
  });

  it("says so when it leaves out older rounds because of the round count", async () => {
    const { app, seen } = build();
    const history = Array.from({ length: 250 }, (_unused, index) => ({
      question: `Question ${index}?`,
      answer: `Answer ${index}.`,
    }));
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: { question: "And further?", history },
    });

    expect(response.statusCode).toBe(200);
    expect(seen[0]?.history).toHaveLength(200);
    expect(seen[0]?.historyDropped).toBe(50);
    await app.close();
  });

  it("takes the limits of the provider profile into the run", async () => {
    const { app, seen } = build({ profile: { contextWindow: 262_144, maxTokens: 8_192 } });
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: { question: "Invoice?" },
    });

    expect(response.statusCode).toBe(200);
    expect(seen[0]?.contextWindow).toBe(262_144);
    expect(seen[0]?.maxOutputTokens).toBe(8_192);
    await app.close();
  });

  it("a history without usable rounds is skipped", async () => {
    const { app, seen } = build();
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/agent",
      headers: headers("user"),
      payload: { question: "Invoice?", history: [{ question: "", answer: "x" }, { question: "y" }, 7] },
    });

    expect(response.statusCode).toBe(200);
    expect(seen[0]?.history).toBeUndefined();
    await app.close();
  });
});
