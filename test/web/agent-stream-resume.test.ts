// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A stream that survives a lost connection (2.0.0).
 *
 * In production the answer broke with net::ERR_NETWORK_CHANGED as soon as the
 * network was gone for a moment. `askAgent` therefore does not report an error
 * for a lost connection any more: it reports a pause, waits, and continues the
 * same run after the last sequence number it has seen. Double text is the failure
 * this file is built to catch.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { askAgent, frameOf, type AgentEvent } from "../../web/app/agent/stream.ts";

const URL_ASK = "/rc-search/api/agent";

interface Call {
  url: string;
  method: string;
}

let calls: Call[] = [];

/** An answer that delivers its parts and then dies like a cut network. */
function failingStream(parts: string[], runId?: string): Response {
  const encoder = new TextEncoder();
  let index = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      // Pull, not start: the parts have to be delivered before the error, the way
      // a cut connection loses only what came after.
      pull(controller) {
        if (index < parts.length) {
          controller.enqueue(encoder.encode(parts[index]));
          index += 1;
          return;
        }
        controller.error(new TypeError("Failed to fetch"));
      },
    }),
    {
      status: 200,
      headers: runId === undefined ? {} : { "content-type": "text/event-stream", "x-agent-run": runId },
    },
  );
}

function streamOf(parts: string[]): Response {
  const encoder = new TextEncoder();
  let index = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index < parts.length) {
          controller.enqueue(encoder.encode(parts[index]));
          index += 1;
          return;
        }
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

function status(code: number): Response {
  return new Response(JSON.stringify({ message: "gone" }), { status: code, headers: { "content-type": "application/json" } });
}

/** Serves the given answers one by one; a thrown value fails like an offline fetch. */
function serve(answers: Array<Response | Error>): void {
  calls = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method ?? "GET" });
    const next = answers.shift();
    if (next === undefined) throw new TypeError("Failed to fetch");
    if (next instanceof Error) throw next;
    return next;
  });
}

interface Collect {
  events: AgentEvent[];
  runs: Array<string | undefined>;
  waits: number[];
  calls: Call[];
}

async function drain(
  options: {
    wait?: (ms: number) => Promise<void>;
    online?: (listener: () => void) => () => void;
    signal?: AbortSignal;
  } = {},
): Promise<Collect> {
  const collected: Collect = { events: [], runs: [], waits: [], calls: [] };
  await askAgent({
    url: URL_ASK,
    tokens: { userId: "u1", token: "t1" },
    question: "What is on?",
    ...(options.signal ? { signal: options.signal } : {}),
    wait: async (ms) => {
      collected.waits.push(ms);
      if (options.wait !== undefined) await options.wait(ms);
    },
    ...(options.online !== undefined ? { online: options.online } : {}),
    onRun: (id) => collected.runs.push(id),
    onEvent: (event) => collected.events.push(event),
  });
  collected.calls = calls;
  return collected;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("askAgent: a lost connection pauses the run", () => {
  it("resumes after the last seen sequence number instead of reporting an error", async () => {
    serve([
      failingStream([frameOf({ type: "text", text: "a" }, 1), frameOf({ type: "text", text: "b" }, 2)], "r-1"),
      streamOf([frameOf({ type: "text", text: "c" }, 3), frameOf({ type: "done", steps: 0, delivered: 0, citations: [] }, 4)]),
    ]);
    const collected = await drain({ wait: async () => undefined });

    expect(collected.events.map((event) => event.type)).toEqual(["text", "text", "paused", "resumed", "text", "done"]);
    expect(collected.events.filter((event) => event.type === "text").map((event) => event.text)).toEqual([
      "a",
      "b",
      "c",
    ]);
    expect(collected.calls.map((call) => call.url)).toEqual([
      `${URL_ASK}`,
      `${URL_ASK}/runs/r-1/events?after=2`,
    ]);
    expect(collected.runs).toEqual(["r-1", undefined]);
  });

  it("asks for the whole run when no frame had arrived yet", async () => {
    serve([
      failingStream([], "r-1"),
      streamOf([frameOf({ type: "text", text: "a" }, 1), frameOf({ type: "done", steps: 0, delivered: 0, citations: [] }, 2)]),
    ]);
    const collected = await drain({ wait: async () => undefined });
    expect(collected.calls[1]?.url).toBe(`${URL_ASK}/runs/r-1/events?after=0`);
    expect(collected.events.map((event) => event.type)).toEqual(["paused", "resumed", "text", "done"]);
  });

  it("does not repeat a text piece whose frame was cut in the middle", async () => {
    const cut = `${frameOf({ type: "text", text: "a" }, 1)}id: 2\nevent: te`;
    serve([
      failingStream([cut], "r-1"),
      streamOf([frameOf({ type: "text", text: "b" }, 2), frameOf({ type: "done", steps: 0, delivered: 0, citations: [] }, 3)]),
    ]);
    const collected = await drain({ wait: async () => undefined });
    const texts = collected.events.filter((event) => event.type === "text").map((event) => event.text);
    expect(texts).toEqual(["a", "b"]);
    expect(collected.calls[1]?.url).toBe(`${URL_ASK}/runs/r-1/events?after=1`);
  });

  it("retries at once when the browser reports that it is online again", async () => {
    let onlineListener: (() => void) | undefined;
    serve([
      failingStream([frameOf({ type: "text", text: "a" }, 1)], "r-1"),
      streamOf([frameOf({ type: "done", steps: 0, delivered: 0, citations: [] }, 2)]),
    ]);
    const pending = drain({
      // The timer never fires: only the browser's own signal can bring the run back.
      wait: () => new Promise<void>(() => undefined),
      online: (listener) => {
        onlineListener = listener;
        return () => undefined;
      },
    });
    for (let i = 0; i < 40 && onlineListener === undefined; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(onlineListener, "the browser signal is listened to").toBeTypeOf("function");
    onlineListener?.();
    const collected = await pending;
    expect(collected.events.map((event) => event.type)).toEqual(["text", "paused", "resumed", "done"]);
  });

  it("gives up when the service says the run is gone", async () => {
    serve([failingStream([frameOf({ type: "text", text: "a" }, 1)], "r-1"), status(410)]);
    const collected = await drain({ wait: async () => undefined });
    expect(collected.calls).toHaveLength(2);
    expect(collected.events.at(-1)).toEqual({ type: "error", code: "truncated" });
  });

  it("gives up when the run is unknown to the service", async () => {
    serve([failingStream([], "r-1"), status(404)]);
    const collected = await drain({ wait: async () => undefined });
    expect(collected.events.at(-1)).toEqual({ type: "error", code: "truncated" });
  });

  it("keeps trying with a growing wait while the service is unreachable", async () => {
    const answers: Array<Response | Error> = [
      failingStream([frameOf({ type: "text", text: "a" }, 1)], "r-1"),
      new TypeError("Failed to fetch"),
      new TypeError("Failed to fetch"),
      new TypeError("Failed to fetch"),
      streamOf([frameOf({ type: "done", steps: 0, delivered: 0, citations: [] }, 2)]),
    ];
    serve(answers);
    const collected = await drain({
      wait: async () => undefined,
      online: () => () => undefined,
    });
    expect(collected.waits).toEqual([1_000, 2_000, 4_000, 8_000]);
    expect(collected.events.at(-1)).toEqual({ type: "done", steps: 0, delivered: 0, citations: [] });
  });

  it("ends with the network error when the network never comes back", async () => {
    serve([failingStream([frameOf({ type: "text", text: "a" }, 1)], "r-1")]);
    const collected = await drain({ wait: async () => undefined, online: () => () => undefined });
    // The attempts stop; the last wait is the capped one.
    expect(collected.waits.length).toBeGreaterThan(10);
    expect(collected.waits.at(-1)).toBe(15_000);
    expect(collected.events.at(-1)).toEqual({ type: "error", code: "network" });
  });

  it("without a run id a lost connection stays a plain network error", async () => {
    serve([failingStream([frameOf({ type: "text", text: "a" }, 1)])]);
    const collected = await drain({ wait: async () => undefined });
    expect(collected.calls).toHaveLength(1);
    expect(collected.events.at(-1)).toEqual({ type: "error", code: "network" });
  });

  it("an abort by the person still ends the run as aborted, not as paused", async () => {
    const controller = new AbortController();
    controller.abort();
    serve([new TypeError("Failed to fetch")]);
    const collected = await drain({ wait: async () => undefined, signal: controller.signal });
    expect(collected.events).toEqual([{ type: "error", code: "aborted" }]);
    expect(collected.calls).toHaveLength(1);
  });

  it("names the pause at every interruption, not only at the first", async () => {
    // Otherwise a second outage would leave the panel showing the old status
    // line while nothing arrives.
    serve([
      failingStream([frameOf({ type: "text", text: "a" }, 1)], "r-1"),
      failingStream([], "r-1"),
      streamOf([frameOf({ type: "done", steps: 0, delivered: 0, citations: [] }, 2)]),
    ]);
    const collected = await drain({ wait: async () => undefined, online: () => () => undefined });
    expect(collected.events.map((event) => event.type)).toEqual([
      "text",
      "paused",
      "resumed",
      "paused",
      "resumed",
      "done",
    ]);
  });
});
