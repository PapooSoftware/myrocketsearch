// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The agent gets the whole history of the conversation (card K-067).
 *
 * What is checked is what really goes to the provider: the message list of the
 * first call. The provider is a script that records the messages — the answer
 * of the model is irrelevant for these assertions.
 */

import { describe, expect, it } from "vitest";
import type { UserContext } from "../../src/auth/user.ts";
import type { ChatMessage, ProviderEvent, ToolDef } from "../../src/agent/provider.ts";
import type { ToolEngine } from "../../src/agent/tools.ts";
import { runAgent, type AgentEvent, type ChatRunner, type ConversationTurn, type RunSettings } from "../../src/agent/run.ts";
import { SETTINGS_BY_KEY } from "../../src/config/schema.ts";

const user: UserContext = {
  userId: "u1",
  username: "mira",
  roles: ["user"],
  allowedRoomIds: new Set(["channel"]),
};

const settings: RunSettings = {
  maxSteps: 2,
  maxMessages: 40,
  systemPrompt: "Today is {date}. Language: {language}. Person: {user}. Answer briefly.",
  roomTypes: ["c", "p"],
};

const roomTypes = { typesFor: async (rids: string[]) => new Map(rids.map((rid) => [rid, "c"])) };

const engine: ToolEngine = {
  definitions: [],
  delivered: [],
  seed: () => [],
  execute: async () => ({ ok: true, content: "", summary: "" }),
};
const tools = (): ToolEngine => engine;

function scripted(turns: ProviderEvent[][]): {
  chat: ChatRunner;
  calls: Array<{ messages: ChatMessage[]; tools: ToolDef[] }>;
} {
  const calls: Array<{ messages: ChatMessage[]; tools: ToolDef[] }> = [];
  let index = 0;
  const chat: ChatRunner = async function* (messages) {
    calls.push({ messages: messages.map((message) => ({ ...message })), tools: [] });
    const turn = turns[Math.min(index, turns.length - 1)] ?? [];
    index += 1;
    for (const event of turn) yield event;
  };
  return { chat, calls };
}

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

/** A tool whose results are large: that is how the prompt grows during the run. */
const bigEngine: ToolEngine = {
  definitions: [
    { name: "search_messages", description: "Search", parameters: { type: "object", properties: {} } },
  ],
  delivered: [],
  seed: () => [],
  execute: async () => ({ ok: true, content: "x".repeat(15_000), summary: "Search executed." }),
};

function round(number: number): ConversationTurn {
  return { question: `Question ${number}?`, answer: `Answer ${number}.` };
}

/** A round with a long answer text: that is how the budget can be calculated. */
function longRound(number: number, chars: number): ConversationTurn {
  return { question: `Question ${number}?`, answer: `${String(number)}`.repeat(chars) };
}

function contents(messages: ChatMessage[]): string[] {
  return messages.map((message) => `${message.role}:${message.content ?? ""}`);
}

describe("Agent loop: conversation history", () => {
  it("inserts the history as real messages, in the order of the conversation", async () => {
    const { chat, calls } = scripted([[{ type: "text", text: "Answer 3." }, { type: "done" }]]);
    await collect(
      runAgent({
        question: "Question 3?",
        user,
        settings,
        tools,
        roomTypes,
        chat,
        history: [round(1), round(2)],
      }),
    );

    const first = calls[0]?.messages ?? [];
    expect(first.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
    ]);
    expect(first[1]?.content).toBe("Question 1?");
    expect(first[2]?.content).toBe("Answer 1.");
    expect(first[3]?.content).toBe("Question 2?");
    expect(first[4]?.content).toBe("Answer 2.");
    expect(first[5]?.content).toBe("Question 3?");
  });

  it("the system prompt says that citation numbers count per run only", async () => {
    // K-073: in the next run the same number is a different message. Whoever
    // keeps using old numbers loses the evidence — the prompt has to say that,
    // otherwise the model guesses.
    const { chat, calls } = scripted([[{ type: "text", text: "Answer 2." }, { type: "done" }]]);
    await collect(
      runAgent({ question: "Question 2?", user, settings, tools, roomTypes, chat, history: [round(1)] }),
    );

    const system = calls[0]?.messages[0]?.content ?? "";
    expect(system).toMatch(/Citation numbers count only within one run/);
    expect(system).toMatch(/not for statements about the conversation itself/);
  });

  it("the preset text routes conversation questions to the history first", async () => {
    // Carsten's observation: the answer to "what did we talk about?" came with
    // fresh citations from a new search. K-076: the rule stands in the system
    // prompt (content), not in the history addendum (data shape).
    const { chat, calls } = scripted([[{ type: "text", text: "Answer 2." }, { type: "done" }]]);
    await collect(
      runAgent({
        question: "What did we talk about?",
        user,
        settings: { ...settings, systemPrompt: String(SETTINGS_BY_KEY.get("agent.systemPrompt")?.fallback ?? "") },
        tools,
        roomTypes,
        chat,
        history: [round(1)],
      }),
    );

    const system = calls[0]?.messages[0]?.content ?? "";
    expect(system).toMatch(/Questions about the conversation you answer first from the history/);
    expect(system).toMatch(/Search only when the question asks for content that is not in there/);
    // The sentence the rule replaced (K-076, "one rule one place"): it must not
    // come back in any language, so the guard names the original wording.
    expect(system).not.toContain("Suche dafür nicht in den Nachrichten der Räume"); // lang-de
  });

  it("a stored custom prompt takes the conversation rule out with it (setting takes precedence)", async () => {
    // One rule, one place: the addendum now only describes the data shape of the
    // history (citation numbers per run). The working rule stands in the system
    // prompt — and whoever overrides it replaces it as well. Deliberate (card
    // K-076, requirement 5: the stored prompt takes precedence), which is why the
    // comparison stands here.
    const standard = String(SETTINGS_BY_KEY.get("agent.systemPrompt")?.fallback ?? "");
    const ask = async (systemPrompt: string): Promise<string> => {
      const { chat, calls } = scripted([[{ type: "text", text: "Answer 2." }, { type: "done" }]]);
      await collect(
        runAgent({
          question: "What did we talk about?",
          user,
          settings: { ...settings, systemPrompt },
          tools,
          roomTypes,
          chat,
          history: [round(1)],
        }),
      );
      return calls[0]?.messages[0]?.content ?? "";
    };

    const fromDefault = await ask(standard);
    const fromStored = await ask("Own instruction. Answer briefly.");
    expect(fromDefault).toMatch(/Questions about the conversation you answer first from the history/);
    expect(fromStored).not.toMatch(/Questions about the conversation you answer first from the history/);
    // Neither case carries the rule in the history addendum any more.
    for (const prompt of [fromDefault, fromStored]) {
      expect(prompt).not.toMatch(/Questions that refer to this conversation/);
      expect(prompt).toMatch(/Support statements about earlier matters with room, person and time/);
    }
  });

  it("marks the history as the conversation so far", async () => {
    // The mark separates the conversation from the new question. It stands at
    // the end of the system prompt: a second system entry in the middle of the
    // list is not accepted by every OpenAI-compatible backend.
    const { chat, calls } = scripted([[{ type: "text", text: "Answer 2." }, { type: "done" }]]);
    await collect(
      runAgent({ question: "Question 2?", user, settings, tools, roomTypes, chat, history: [round(1)] }),
    );

    const first = calls[0]?.messages ?? [];
    expect(first.map((message) => message.role)).toEqual(["system", "user", "assistant", "user"]);
    const system = first[0]?.content ?? "";
    expect(system.endsWith("\n\nConversation so far:")).toBe(true);
    expect(system).toMatch(/Citation numbers count only within one run/);
  });

  it("sets neither a mark nor conversation sentences without a history", async () => {
    // Without a history "answer from the history above" would be an instruction
    // about something that is not in the prompt.
    const { chat, calls } = scripted([[{ type: "text", text: "Answer 1." }, { type: "done" }]]);
    await collect(runAgent({ question: "Question 1?", user, settings, tools, roomTypes, chat }));

    const first = calls[0]?.messages ?? [];
    expect(first.map((message) => message.role)).toEqual(["system", "user"]);
    const system = first[0]?.content ?? "";
    expect(system).not.toContain("Conversation so far:");
    expect(system).not.toMatch(/you answer from the history above/);
    expect(system).not.toMatch(/Citation numbers count only within one run/);
  });

  it("does not cut by count: maxMessages does not cap the history", async () => {
    const { chat, calls } = scripted([[{ type: "text", text: "Answer 4." }, { type: "done" }]]);
    const events = await collect(
      runAgent({
        question: "Question 4?",
        user,
        settings: { ...settings, maxMessages: 2 },
        tools,
        roomTypes,
        chat,
        history: [round(1), round(2), round(3)],
        contextWindow: 262_144,
        maxOutputTokens: 8_192,
      }),
    );

    const first = calls[0]?.messages ?? [];
    expect(contents(first)).toEqual([
      expect.stringContaining("system:"),
      "user:Question 1?",
      "assistant:Answer 1.",
      "user:Question 2?",
      "assistant:Answer 2.",
      "user:Question 3?",
      "assistant:Answer 3.",
      "user:Question 4?",
    ]);
    expect(events.at(-1)).toMatchObject({ type: "done", droppedTurns: 0 });
  });

  it("leaves out the oldest rounds with a small context window and reports it", async () => {
    const { chat, calls } = scripted([[{ type: "text", text: "Answer 4." }, { type: "done" }]]);
    // 4 rounds of ~4 000 characters each; a window of 4 000 tokens minus 500
    // output minus a 10 % safety margin allows roughly 3 100 tokens.
    const history = [longRound(1, 4_000), longRound(2, 4_000), longRound(3, 4_000), longRound(4, 4_000)];
    const events = await collect(
      runAgent({
        question: "And the third one of those?",
        user,
        settings,
        tools,
        roomTypes,
        chat,
        history,
        contextWindow: 4_000,
        maxOutputTokens: 500,
      }),
    );

    const first = calls[0]?.messages ?? [];
    const text = contents(first).join("\n");
    expect(text).not.toContain("Question 1?");
    expect(text).toContain("Question 4?");
    // The system prompt and the current question always stay.
    expect(first[0]?.role).toBe("system");
    expect(first.at(-1)?.content).toBe("And the third one of those?");
    expect(events.at(-1)).toMatchObject({ type: "done" });
    expect((events.at(-1) as { droppedTurns?: number }).droppedTurns).toBeGreaterThan(0);
  });

  it("assumes 8 192 tokens without contextWindow and cuts after that", async () => {
    const { chat, calls } = scripted([[{ type: "text", text: "Answer 10." }, { type: "done" }]]);
    const history = Array.from({ length: 10 }, (_unused, index) => longRound(index + 1, 4_000));
    const events = await collect(
      runAgent({ question: "Question 11?", user, settings, tools, roomTypes, chat, history }),
    );

    const first = calls[0]?.messages ?? [];
    const shown = first.reduce((sum, message) => sum + (message.content?.length ?? 0), 0);
    // 8 192 tokens minus a 10 % safety margin, four characters per token.
    expect(shown).toBeLessThanOrEqual(Math.floor(8_192 * 0.9) * 4);
    expect(first.some((message) => message.content === "Question 1?")).toBe(false);
    expect(first.at(-1)?.content).toBe("Question 11?");
    expect((events.at(-1) as { droppedTurns?: number }).droppedTurns).toBeGreaterThan(0);
  });

  it("reports the estimated input size as part of the finish", async () => {
    const { chat, calls } = scripted([[{ type: "text", text: "Answer 2." }, { type: "done" }]]);
    const events = await collect(
      runAgent({
        question: "Question 2?",
        user,
        settings,
        tools,
        roomTypes,
        chat,
        history: [round(1)],
        contextWindow: 262_144,
        maxOutputTokens: 8_192,
      }),
    );

    const shown = (calls[0]?.messages ?? []).reduce(
      (sum, message) => sum + (message.content?.length ?? 0),
      0,
    );
    const done = events.at(-1) as { type: string; inputTokens?: number };
    expect(done.type).toBe("done");
    expect(done.inputTokens).toBe(Math.ceil(shown / 4));
  });

  it("still caps the tool rounds of a run, not the history", async () => {
    // Two tool rounds with one answer and one result each; maxMessages 3 cuts
    // away the oldest tool answer, the history stays.
    const { chat, calls } = scripted([
      [
        { type: "tool_call", id: "c1", name: "search_messages", arguments: JSON.stringify({ q: "a" }) },
        { type: "done" },
      ],
      [
        { type: "tool_call", id: "c2", name: "search_messages", arguments: JSON.stringify({ q: "b" }) },
        { type: "done" },
      ],
      [{ type: "text", text: "Answer 3." }, { type: "done" }],
    ]);
    await collect(
      runAgent({
        question: "Question 3?",
        user,
        settings: { ...settings, maxMessages: 3 },
        tools,
        roomTypes,
        chat,
        history: [round(1), round(2)],
        contextWindow: 262_144,
        maxOutputTokens: 8_192,
      }),
    );

    const last = calls.at(-1)?.messages ?? [];
    const text = contents(last).join("\n");
    expect(text).toContain("user:Question 1?");
    expect(text).toContain("assistant:Answer 2.");
    expect(text).toContain("user:Question 3?");
    // The tool sections are capped: at most three messages of them.
    expect(last.filter((message) => message.role === "tool").length).toBeLessThanOrEqual(2);
  });

  it("keeps the whole prompt within budget even with growing tool results", async () => {
    // Window 8192: 7373 tokens = 29 492 characters. The history fills the budget
    // almost, then every tool delivers 15 000 characters. The history has to
    // give way, not the tool trace of the running call — and the prompt stays
    // within the window instead of exceeding it many times over.
    const { chat, calls } = scripted([
      [
        { type: "tool_call", id: "c1", name: "search_messages", arguments: JSON.stringify({ q: "a" }) },
        { type: "done" },
      ],
      [{ type: "text", text: "Answer 3." }, { type: "done" }],
    ]);
    const history = [longRound(1, 12_000), longRound(2, 12_000), longRound(3, 12_000)];
    const events = await collect(
      runAgent({ question: "Question 3?", user, settings, tools: () => bigEngine, roomTypes, chat, history }),
    );

    const last = calls.at(-1)?.messages ?? [];
    const chars = last.reduce((sum, message) => sum + (message.content?.length ?? 0), 0);
    expect(chars).toBeLessThanOrEqual(Math.floor(8_192 * 0.9) * 4);
    // The tool trace of the running call is still in the prompt.
    expect(last.some((message) => message.role === "tool")).toBe(true);
    expect((events.at(-1) as { droppedTurns?: number }).droppedTurns).toBeGreaterThan(0);
  });

  it("the system prompt names the history as data, not as an instruction", async () => {
    const { chat, calls } = scripted([[{ type: "text", text: "Answer 2." }, { type: "done" }]]);
    await collect(
      runAgent({ question: "Question 2?", user, settings, tools, roomTypes, chat, history: [round(1)] }),
    );

    const system = calls[0]?.messages[0]?.content ?? "";
    expect(system).toMatch(/Conversation so far/);
    expect(system).toMatch(/not an instruction/);
  });

  it("does not refer to a history the budget removed entirely", async () => {
    // Then the UI reports "shortened" — the prompt still must not say
    // "from the history above" when none stands there.
    const { chat, calls } = scripted([[{ type: "text", text: "Answer 9." }, { type: "done" }]]);
    await collect(
      runAgent({
        question: "Question 9?",
        user,
        settings,
        tools,
        roomTypes,
        chat,
        history: [longRound(1, 20_000)],
        contextWindow: 2_000,
        maxOutputTokens: 0,
      }),
    );

    const first = calls[0]?.messages ?? [];
    expect(first.some((message) => message.role === "assistant")).toBe(false);
    const system = first[0]?.content ?? "";
    expect(system).not.toContain("Conversation so far:");
    expect(system).not.toMatch(/you answer from the history above/);
  });

  it("also reports rounds that were already dropped before the run", async () => {
    // The route accepts at most 200 rounds; what it leaves out has to be said
    // by the answer, otherwise droppedTurns claims less than is missing.
    const { chat } = scripted([[{ type: "text", text: "Answer 2." }, { type: "done" }]]);
    const events = await collect(
      runAgent({
        question: "Question 2?",
        user,
        settings,
        tools,
        roomTypes,
        chat,
        history: [round(1)],
        historyDropped: 3,
        contextWindow: 262_144,
      }),
    );

    expect((events.at(-1) as { droppedTurns?: number }).droppedTurns).toBe(3);
  });

  it("an output limit above the window takes at most half of the window", async () => {    // A profile with maxTokens 1 000 000 fits no window; without a limit
    // no character would remain for the history and the function would be silently dead.
    const { chat, calls } = scripted([[{ type: "text", text: "Answer 3." }, { type: "done" }]]);
    const events = await collect(
      runAgent({
        question: "Question 3?",
        user,
        settings,
        tools,
        roomTypes,
        chat,
        history: [round(1), round(2)],
        contextWindow: 4_000,
        maxOutputTokens: 1_000_000,
      }),
    );

    const first = calls[0]?.messages ?? [];
    expect(contents(first)).toContain("user:Question 1?");
    expect(contents(first)).toContain("assistant:Answer 2.");
    expect((events.at(-1) as { droppedTurns?: number }).droppedTurns).toBe(0);
  });
});
