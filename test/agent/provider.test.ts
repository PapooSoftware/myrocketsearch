// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Provider connection (Plan Task 7.1): stream, tool calls, headers,
 * time limit and the connection test — against a simulated
 * OpenAI-compatible server on 127.0.0.1, without network.
 */

import { describe, expect, it } from "vitest";
import {
  chat,
  ProviderError,
  testProfile,
  type ProviderConnection,
  type ProviderEvent,
} from "../../src/agent/provider.ts";
import { chunk, frame, startMockProvider, streamFrames } from "./support/mockProvider.ts";

function connection(baseUrl: string, overrides: Partial<ProviderConnection> = {}): ProviderConnection {
  return {
    id: "mock",
    name: "Mock",
    baseUrl,
    model: "test-model",
    apiKey: "sk-test-secret",
    timeoutMs: 2_000,
    external: false,
    ...overrides,
  };
}

async function collect(events: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

const tools = [
  {
    name: "search_messages",
    description: "Search messages",
    parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
  },
];

describe("chat: evaluating the stream", () => {
  it("an answer of pure reasoning phase delivers no text and names the reason", async () => {
    const mock = await startMockProvider((_request, response) => {
      streamFrames(response, [
        // A model with a reasoning phase: the text comes as reasoning_content,
        // the output limit is used up after that.
        frame({
          id: "chatcmpl-mock",
          choices: [{ index: 0, delta: { reasoning_content: "I think for a long time …" }, finish_reason: "length" }],
        }),
        frame("[DONE]"),
      ]);
    });
    try {
      const events = await collect(chat(connection(mock.baseUrl), [{ role: "user", content: "Hi" }], [], {}));
      expect(events.filter((event) => event.type === "text")).toEqual([]);
      expect(events.at(-1)).toEqual({ type: "done", finishReason: "length" });
    } finally {
      await mock.close();
    }
  });

  it("returns the text parts in the order in which they arrive", async () => {
    const mock = await startMockProvider((_request, response) => {
      streamFrames(response, [
        frame(chunk({ content: "Hello " })),
        frame(chunk({ content: "World" })),
        frame(chunk({ finishReason: "stop" })),
        frame("[DONE]"),
      ]);
    });
    try {
      const events = await collect(chat(connection(mock.baseUrl), [{ role: "user", content: "Hi" }], tools, {}));
      const text = events.flatMap((event) => (event.type === "text" ? [event.text] : [])).join("");
      expect(text).toBe("Hello World");
      expect(events.at(-1)?.type).toBe("done");
    } finally {
      await mock.close();
    }
  });

  it("assembles a tool call spread over several chunks into one call", async () => {
    const mock = await startMockProvider((_request, response) => {
      streamFrames(response, [
        frame(chunk({ toolCalls: [{ index: 0, id: "call_1", name: "search_", arguments: "" }] })),
        frame(chunk({ toolCalls: [{ index: 0, name: "messages", arguments: '{"q":' }] })),
        frame(chunk({ toolCalls: [{ index: 0, arguments: '"Invoice"}' }] })),
        frame(chunk({ finishReason: "tool_calls" })),
        frame("[DONE]"),
      ]);
    });
    try {
      const events = await collect(chat(connection(mock.baseUrl), [{ role: "user", content: "Search" }], tools, {}));
      const calls = events.filter((event) => event.type === "tool_call");
      expect(calls).toHaveLength(1);
      const call = calls[0];
      if (call === undefined || call.type !== "tool_call") throw new Error("wrong event type");
      expect(call.name).toBe("search_messages");
      expect(JSON.parse(call.arguments)).toEqual({ q: "Invoice" });
      expect(call.id).toBe("call_1");
    } finally {
      await mock.close();
    }
  });

  it("if a gateway repeats the tool name in every chunk, it stays once", async () => {
    const mock = await startMockProvider((_request, response) => {
      streamFrames(response, [
        frame(chunk({ toolCalls: [{ index: 0, id: "call_1", name: "search_messages", arguments: '{"q"' }] })),
        frame(chunk({ toolCalls: [{ index: 0, name: "search_messages", arguments: ':"x"}' }] })),
        frame(chunk({ toolCalls: [{ index: 0, name: "search_messages", arguments: "" }] })),
        frame(chunk({ finishReason: "tool_calls" })),
        frame("[DONE]"),
      ]);
    });
    try {
      const events = await collect(chat(connection(mock.baseUrl), [{ role: "user", content: "Search" }], tools, {}));
      const call = events.find((event) => event.type === "tool_call");
      if (call?.type !== "tool_call") throw new Error("no tool call");
      expect(call.name).toBe("search_messages");
      expect(JSON.parse(call.arguments)).toEqual({ q: "x" });
    } finally {
      await mock.close();
    }
  });

  it("assembles frames that arrive in the middle of an event", async () => {
    const mock = await startMockProvider((_request, response) => {
      streamFrames(
        response,
        [frame(chunk({ content: "spl" })), frame(chunk({ content: "it" })), frame("[DONE]")],
        3,
      );
    });
    try {
      const events = await collect(chat(connection(mock.baseUrl), [{ role: "user", content: "Hi" }], [], {}));
      expect(events.flatMap((event) => (event.type === "text" ? [event.text] : [])).join("")).toBe("split");
    } finally {
      await mock.close();
    }
  });

  it("sends the key, extra headers, model and tools along", async () => {
    const mock = await startMockProvider((_request, response) => {
      streamFrames(response, [frame(chunk({ content: "ok", finishReason: "stop" })), frame("[DONE]")]);
    });
    try {
      await collect(
        chat(connection(mock.baseUrl, { extraHeaders: { "X-Team": "mrs", "X-Virtual-Key": "vk-1" } }), [
          { role: "system", content: "System" },
          { role: "user", content: "Question" },
        ], tools, {}),
      );
      const request = mock.requests[0];
      expect(request?.url).toBe("/v1/chat/completions");
      expect(request?.headers.authorization).toBe("Bearer sk-test-secret");
      expect(request?.headers["x-team"]).toBe("mrs");
      expect(request?.headers["x-virtual-key"]).toBe("vk-1");
      const body = request?.body as { model?: string; stream?: boolean; tools?: unknown[] };
      expect(body.model).toBe("test-model");
      expect(body.stream).toBe(true);
      expect(body.tools).toHaveLength(1);
    } finally {
      await mock.close();
    }
  });
  it("an overridden output limit goes on the wire as max_tokens (K-091)", async () => {
    const mock = await startMockProvider((_request, response) => {
      streamFrames(response, [frame(chunk({ content: "ok", finishReason: "stop" })), frame("[DONE]")]);
    });
    try {
      const profile = connection(mock.baseUrl, { maxTokens: 8_192 });
      await collect(chat(profile, [{ role: "user", content: "Hi" }], [], { maxTokens: 16_384 }));
      expect((mock.requests[0]?.body as { max_tokens?: number }).max_tokens).toBe(16_384);
    } finally {
      await mock.close();
    }
  });

  it("without an override the call sends the profile's limit", async () => {
    const mock = await startMockProvider((_request, response) => {
      streamFrames(response, [frame(chunk({ content: "ok", finishReason: "stop" })), frame("[DONE]")]);
    });
    try {
      const profile = connection(mock.baseUrl, { maxTokens: 8_192 });
      await collect(chat(profile, [{ role: "user", content: "Hi" }], [], {}));
      expect((mock.requests[0]?.body as { max_tokens?: number }).max_tokens).toBe(8_192);
    } finally {
      await mock.close();
    }
  });

  it("reads usage from a frame without choices and reports the numbers in the finish (K-091)", async () => {
    const mock = await startMockProvider((_request, response) => {
      streamFrames(response, [
        frame(chunk({ content: "The answer." })),
        frame(chunk({ finishReason: "length" })),
        // Some gateways send the billing as their own frame at the end.
        frame({
          id: "chatcmpl-mock",
          choices: [],
          usage: { prompt_tokens: 900, completion_tokens: 8_192, completion_tokens_details: { reasoning_tokens: 8_100 } },
        }),
        frame("[DONE]"),
      ]);
    });
    try {
      const events = await collect(chat(connection(mock.baseUrl), [{ role: "user", content: "Hi" }], [], {}));
      expect(events.at(-1)).toMatchObject({
        type: "done",
        finishReason: "length",
        usage: { completionTokens: 8_192, reasoningTokens: 8_100 },
      });
    } finally {
      await mock.close();
    }
  });

  it("a later usage frame extends the earlier one instead of replacing it", async () => {
    const mock = await startMockProvider((_request, response) => {
      streamFrames(response, [
        frame(chunk({ content: "The answer.", finishReason: "length" })),
        frame({ id: "chatcmpl-mock", choices: [], usage: { completion_tokens: 8_192 } }),
        frame({ id: "chatcmpl-mock", choices: [], usage: { completion_tokens_details: { reasoning_tokens: 8_100 } } }),
        frame("[DONE]"),
      ]);
    });
    try {
      const events = await collect(chat(connection(mock.baseUrl), [{ role: "user", content: "Hi" }], [], {}));
      expect(events.at(-1)).toMatchObject({
        type: "done",
        usage: { completionTokens: 8_192, reasoningTokens: 8_100 },
      });
    } finally {
      await mock.close();
    }
  });

  it("the character budget of the answer follows the overridden limit", async () => {
    // 8 characters per token, lower bound 100 000 characters: the profile limit 8 192
    // allows 100 000 characters, the doubled limit 16 384 allows 131 072.
    const text = "x".repeat(120_000);
    const mock = await startMockProvider((_request, response) => {
      streamFrames(response, [frame(chunk({ content: text, finishReason: "stop" })), frame("[DONE]")]);
    });
    try {
      const profile = connection(mock.baseUrl, { maxTokens: 8_192 });
      // With the profile limit the same text is a protocol error.
      await expect(
        collect(chat(profile, [{ role: "user", content: "Hi" }], [], {})),
      ).rejects.toThrow(/more text/);
      const events = await collect(chat(profile, [{ role: "user", content: "Hi" }], [], { maxTokens: 16_384 }));
      expect(events.at(-1)).toMatchObject({ type: "done", finishReason: "stop" });
    } finally {
      await mock.close();
    }
  });

  it("unusable usage numbers are not taken over", async () => {
    const mock = await startMockProvider((_request, response) => {
      streamFrames(response, [
        frame(chunk({ content: "The answer.", finishReason: "stop" })),
        frame({
          id: "chatcmpl-mock",
          choices: [],
          usage: { completion_tokens: -5, completion_tokens_details: { reasoning_tokens: "much" } },
        }),
        frame("[DONE]"),
      ]);
    });
    try {
      const events = await collect(chat(connection(mock.baseUrl), [{ role: "user", content: "Hi" }], [], {}));
      const done = events.at(-1);
      expect(done?.type).toBe("done");
      expect(done !== undefined && done.type === "done" ? done.usage : undefined).toBeUndefined();
    } finally {
      await mock.close();
    }
  });
});

describe("chat: errors and limits", () => {
  it("aborts on a timeout and names the reason", async () => {
    const mock = await startMockProvider((_request, response) => {
      // The answer stays open: the provider sends nothing more.
      response.writeHead(200, { "content-type": "text/event-stream" });
    });
    try {
      const failure = await collect(
        chat(connection(mock.baseUrl, { timeoutMs: 150 }), [{ role: "user", content: "Hi" }], [], {}),
      ).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ProviderError);
      expect((failure as ProviderError).kind).toBe("timeout");
    } finally {
      await mock.close();
    }
  });

  it("reports an error status with the status code, without repeating the key", async () => {
    const mock = await startMockProvider((_request, response) => {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "invalid key sk-test-secret" } }));
    });
    try {
      const failure = await collect(
        chat(connection(mock.baseUrl), [{ role: "user", content: "Hi" }], [], {}),
      ).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ProviderError);
      const error = failure as ProviderError;
      expect(error.kind).toBe("status");
      expect(error.status).toBe(401);
      expect(error.message).toMatch(/401/);
      expect(error.message).not.toContain("sk-test-secret");
    } finally {
      await mock.close();
    }
  });

  it("a healthy, slowly streaming provider is not cut off", async () => {
    const mock = await startMockProvider(async (_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      // Six text parts with 60 ms pause each: in sum longer than the time limit,
      // but each one always within. The limit is a wait time, not a total budget.
      for (let index = 0; index < 6; index += 1) {
        response.write(frame(chunk({ content: `t${index} ` })));
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
      response.write(frame("[DONE]"));
      response.end();
    });
    try {
      const events = await collect(
        chat(connection(mock.baseUrl, { timeoutMs: 150 }), [{ role: "user", content: "Hi" }], [], {}),
      );
      expect(events.flatMap((event) => (event.type === "text" ? [event.text] : [])).join("")).toBe(
        "t0 t1 t2 t3 t4 t5 ",
      );
      expect(events.at(-1)?.type).toBe("done");
    } finally {
      await mock.close();
    }
  });

  it("a slow consumer side does not let the provider call run out", async () => {
    const mock = await startMockProvider(async (_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (let index = 0; index < 4; index += 1) {
        response.write(frame(chunk({ content: `t${index} ` })));
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      response.write(frame("[DONE]"));
      response.end();
    });
    try {
      const events: ProviderEvent[] = [];
      for await (const event of chat(
        connection(mock.baseUrl, { timeoutMs: 150 }),
        [{ role: "user", content: "Hi" }],
        [],
        {},
      )) {
        events.push(event);
        // The consumer takes longer than the deadline; that is no standstill
        // of the provider and must not end the call.
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      expect(events.filter((event) => event.type === "text")).toHaveLength(4);
      expect(events.at(-1)?.type).toBe("done");
    } finally {
      await mock.close();
    }
  });

  it("a 200 without a readable event stream is an error, not a success", async () => {
    const mock = await startMockProvider((_request, response) => {
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<html>No event stream</html>");
    });
    try {
      const failure = await collect(
        chat(connection(mock.baseUrl), [{ role: "user", content: "Hi" }], [], {}),
      ).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ProviderError);
      expect((failure as ProviderError).kind).toBe("protocol");
    } finally {
      await mock.close();
    }
  });

  it("an oversized event stream is aborted instead of buffered", async () => {
    const mock = await startMockProvider((_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      // A single event without a separator: the buffer grows until the
      // limit applies. No valid stream, but a valid case.
      response.write(`data: {"choices":[{"delta":{"content":"${"x".repeat(1_200_000)}"}}]}`);
    });
    try {
      const failure = await collect(
        chat(connection(mock.baseUrl), [{ role: "user", content: "Hi" }], [], {}),
      ).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ProviderError);
      expect((failure as ProviderError).kind).toBe("protocol");
    } finally {
      await mock.close();
    }
  });

  it("an abort from outside ends as aborted, not as a timeout", async () => {
    const mock = await startMockProvider((_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
    });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    try {
      const failure = await collect(
        chat(connection(mock.baseUrl, { timeoutMs: 5_000 }), [{ role: "user", content: "Hi" }], [], {
          signal: controller.signal,
        }),
      ).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ProviderError);
      expect((failure as ProviderError).kind).toBe("aborted");
    } finally {
      await mock.close();
    }
  });
});

describe("testProfile: honest connection test", () => {
  it("recognises a model that masters tool calls and measures the latency", async () => {
    const mock = await startMockProvider((_request, response) => {
      streamFrames(response, [
        frame(chunk({ toolCalls: [{ index: 0, id: "call_1", name: "ping", arguments: '{"value":"1"}' }] })),
        frame(chunk({ finishReason: "tool_calls" })),
        frame("[DONE]"),
      ]);
    });
    try {
      const result = await testProfile(connection(mock.baseUrl));
      expect(result.ok).toBe(true);
      expect(result.supportsTools).toBe(true);
      expect(typeof result.latencyMs).toBe("number");
      expect(result.latencyMs).toBeGreaterThanOrEqual(0);
      expect(result.latencyMs).toBeLessThan(2_000);
    } finally {
      await mock.close();
    }
  });

  it("recognises a model without tool calls without reporting the test red", async () => {
    const mock = await startMockProvider((_request, response) => {
      streamFrames(response, [frame(chunk({ content: "I can only answer." })), frame("[DONE]")]);
    });
    try {
      const result = await testProfile(connection(mock.baseUrl));
      expect(result.ok).toBe(true);
      expect(result.supportsTools).toBe(false);
    } finally {
      await mock.close();
    }
  });

  it("falls back to a call without tools when the provider rejects them with 400", async () => {
    let calls = 0;
    const mock = await startMockProvider((request, response) => {
      calls += 1;
      const body = request.body as { tools?: unknown };
      if (body.tools !== undefined) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "tools are not supported" } }));
        return;
      }
      streamFrames(response, [frame(chunk({ content: "ok", finishReason: "stop" })), frame("[DONE]")]);
    });
    try {
      const result = await testProfile(connection(mock.baseUrl));
      expect(result.ok).toBe(true);
      expect(result.supportsTools).toBe(false);
      expect(calls).toBe(2);
      expect((mock.requests[1]?.body as { tools?: unknown }).tools).toBeUndefined();
    } finally {
      await mock.close();
    }
  });

  it("reports an unreachable provider as an error, not as a success", async () => {
    const mock = await startMockProvider((_request, response) => {
      response.end();
    });
    const baseUrl = mock.baseUrl;
    await mock.close();
    const result = await testProfile(connection(baseUrl, { timeoutMs: 1_000 }));
    expect(result.ok).toBe(false);
    expect(result.supportsTools).toBe(false);
    expect(result.error).toBeTruthy();
  });

  it("a gateway that only trickles comment lines does not hold up the connection test", async () => {
    const mock = await startMockProvider(async (_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      // Only comments, no events: the wait time without data never applies.
      for (;;) {
        if (response.destroyed) return;
        response.write(": keep-alive\n\n");
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
    });
    try {
      const started = Date.now();
      const result = await testProfile(connection(mock.baseUrl, { timeoutMs: 5_000 }), { overallTimeoutMs: 300 });
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/did not answer/);
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      await mock.close();
    }
  });

  it("an oversized answer text is aborted", async () => {
    const mock = await startMockProvider((_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      // 60 parts of 2 000 characters: together over the budget of one answer.
      for (let index = 0; index < 60; index += 1) {
        response.write(frame(chunk({ content: "x".repeat(2_000) })));
      }
      response.write(frame("[DONE]"));
      response.end();
    });
    try {
      const failure = await collect(
        chat(connection(mock.baseUrl), [{ role: "user", content: "Hi" }], [], {}),
      ).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ProviderError);
      expect((failure as ProviderError).kind).toBe("protocol");
    } finally {
      await mock.close();
    }
  });
});
