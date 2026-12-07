// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Failures (Plan Task 7.3): the provider is not reachable, answers too
 * late, aborts — or a tool fails unexpectedly. In every case the run ends
 * with an event `error` and without an exception; the manual hit list stays
 * untouched by that because it is its own request.
 */

import { describe, expect, it } from "vitest";
import { ProviderError } from "../../src/agent/provider.ts";
import { runAgent, type AgentEvent, type ChatRunner, type RunSettings } from "../../src/agent/run.ts";
import { createTools } from "../../src/agent/tools.ts";
import type { UserContext } from "../../src/auth/user.ts";
import type { SearchResponse } from "../../src/search/query.ts";

const user: UserContext = { userId: "u1", username: "mira", roles: ["user"], allowedRoomIds: new Set(["channel"]) };
const settings: RunSettings = {
  maxSteps: 3,
  maxMessages: 20,
  systemPrompt: "Answer briefly.",
  roomTypes: ["c", "p"],
};
const roomTypes = { typesFor: async (rids: string[]) => new Map(rids.map((rid) => [rid, "c"])) };

function empty(): SearchResponse {
  return { total: 0, hits: [], facets: { rooms: [], authors: [] }, warnings: [], tookMs: 1 };
}

const tools = (scoped: UserContext) =>
  createTools({
    user: scoped,
    perform: async () => empty(),
    context: async () => {
      throw new Error("not used");
    },
    thread: async () => [],
    rooms: async () => [],
    maxMessages: 5,
  });

const explodingTools = (scoped: UserContext) => {
  const engine = tools(scoped);
  return {
    ...engine,
    async execute() {
      throw new Error("database gone");
    },
  };
};

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

function failing(error: unknown): ChatRunner {
  return async function* () {
    throw error;
  };
}

describe("Agent loop: failures", () => {
  it("an unreachable provider yields an error event with an understandable message", async () => {
    const events = await collect(
      runAgent({
        question: "Invoice?",
        user,
        settings,
        tools,
        roomTypes,
        chat: failing(new ProviderError("unreachable", "The provider is not reachable.")),
      }),
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", code: "provider_unreachable" });
    expect((events[0] as { message: string }).message).toMatch(/not reachable/i);
  });

  it("a provider timeout is reported as a timeout", async () => {
    const events = await collect(
      runAgent({
        question: "Invoice?",
        user,
        settings,
        tools,
        roomTypes,
        chat: failing(new ProviderError("timeout", "too late")),
      }),
    );
    expect(events[0]).toMatchObject({ type: "error", code: "timeout" });
  });

  it("an error answer from the provider names the status, not the gateway's message", async () => {
    const events = await collect(
      runAgent({
        question: "Invoice?",
        user,
        settings,
        tools,
        roomTypes,
        chat: failing(new ProviderError("status", "The provider answers with status 429: rate limited", { status: 429 })),
      }),
    );
    expect(events[0]).toMatchObject({ type: "error", code: "provider_status" });
    expect((events[0] as { message: string }).message).toContain("429");
  });

  it("the total time ends the run even if the provider stays open", async () => {
    let aborted = false;
    const chat: ChatRunner = async function* (_messages, _tools, options) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2_000);
        options.signal.addEventListener("abort", () => {
          aborted = true;
          clearTimeout(timer);
          resolve();
        });
      });
      throw new ProviderError("aborted", "aborted");
    };
    const started = Date.now();
    const events = await collect(
      runAgent({ question: "Invoice?", user, settings, tools, roomTypes, chat, maxRunMs: 100 }),
    );
    expect(aborted).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: "error", code: "timeout" });
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it("a failing tool becomes an error event, not an exception", async () => {
    const chat: ChatRunner = async function* () {
      yield { type: "tool_call", id: "c1", name: "search_messages", arguments: '{"q":"x"}' };
      yield { type: "done" };
    };
    const events = await collect(
      runAgent({ question: "Invoice?", user, settings, tools: explodingTools, roomTypes, chat }),
    );
    expect(events.at(-1)).toMatchObject({ type: "error", code: "tool_failed" });
  });

  it("an abort from outside ends as aborted without an error message to a closed window", async () => {
    const controller = new AbortController();
    const chat: ChatRunner = async function* (_messages, _tools, options) {
      await new Promise<void>((resolve) => {
        options.signal.addEventListener("abort", () => resolve(), { once: true });
        // The browser closes the page while the request is open.
        controller.abort();
      });
      throw new ProviderError("aborted", "aborted");
    };
    const events = await collect(
      runAgent({ question: "Invoice?", user, settings, tools, roomTypes, chat, signal: controller.signal }),
    );
    expect(events.at(-1)).toMatchObject({ type: "error", code: "aborted" });
  });
});
