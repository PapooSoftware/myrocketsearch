// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German multibyte fixture 'Grüße' drives the byte boundary.

/**
 * Evaluation of the agent search's event stream (docs/agent-backend.md,
 * section 3). What is checked are the pure functions and the way that reads the
 * stream: assembling frames, reading events, mapping errors, aborting. The
 * rendering is checked by Playwright.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SseParser,
  askAgent,
  frameOf,
  httpErrorCode,
  parseFrame,
  serviceErrorCode,
  type AgentEvent,
} from "../../web/app/agent/stream.ts";

function parseAll(chunks: string[]): AgentEvent[] {
  const parser = new SseParser();
  const events: AgentEvent[] = [];
  for (const chunk of chunks) events.push(...parser.push(chunk));
  events.push(...parser.end());
  return events;
}

/** An answer with a readable stream, the way the service delivers it. */
function streamResponse(parts: Array<string | Uint8Array>, status = 200): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(typeof part === "string" ? encoder.encode(part) : part);
      controller.close();
    },
  });
  return new Response(body, { status, headers: { "content-type": "text/event-stream" } });
}

/** Calls askAgent against a modelled answer and collects the events. */
async function drain(response: Response | Error, signal?: AbortSignal): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  vi.stubGlobal("fetch", async () => {
    if (response instanceof Error) throw response;
    return response;
  });
  await askAgent({
    url: "/rc-search/api/agent",
    tokens: { userId: "u1", token: "t1" },
    question: "What is on?",
    ...(signal ? { signal } : {}),
    onEvent: (event) => events.push(event),
  });
  return events;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Event stream of the agent search", () => {
  it("reads a named event with a JSON body", () => {
    expect(parseFrame('event: status\ndata: {"text":"searching for invoice"}')).toEqual({
      type: "status",
      text: "searching for invoice",
    });
  });

  it("reads text pieces, citations, the end and errors", () => {
    const events = parseAll([
      frameOf({ type: "text", text: "According to " }),
      frameOf({ type: "text", text: "the message" }),
      frameOf({ type: "citation", n: 1, id: "m1", room: "Accounting", ts: "2026-11-28T10:00:00.000Z", author: "mira" }),
      frameOf({ type: "done", steps: 1, delivered: 12, citations: [1] }),
      frameOf({ type: "error", code: "timeout", message: "The run exceeded 90 seconds." }),
    ]);
    expect(events).toEqual([
      { type: "text", text: "According to " },
      { type: "text", text: "the message" },
      { type: "citation", n: 1, id: "m1", room: "Accounting", ts: "2026-11-28T10:00:00.000Z", author: "mira" },
      { type: "done", steps: 1, delivered: 12, citations: [1] },
      { type: "error", code: "timeout", message: "The run exceeded 90 seconds." },
    ]);
  });

  it("takes the effective number of context hits from the end", () => {
    // K-031: the service can take hits out through rights and budget; the
    // question line reports the number that really stood in the prompt.
    const events = parseAll([frameOf({ type: "done", steps: 0, delivered: 12, citations: [1], context: 12 })]);
    expect(events).toEqual([{ type: "done", steps: 0, delivered: 12, citations: [1], context: 12 }]);
  });

  it("leaves an end without context without the number", () => {
    const events = parseAll([frameOf({ type: "done", steps: 0, delivered: 2, citations: [] })]);
    expect(events).toEqual([{ type: "done", steps: 0, delivered: 2, citations: [] }]);
  });

  it("takes the signal 'cut off at the output limit' from the end (K-091)", () => {
    const events = parseAll([
      frameOf({ type: "done", steps: 0, delivered: 2, citations: [], truncatedByLimit: true }),
    ]);
    expect(events).toEqual([{ type: "done", steps: 0, delivered: 2, citations: [], truncatedByLimit: true }]);
  });

  it("does not take on a signal that is not true", () => {
    const events = parseAll([
      // A foreign stream can send any value; only `true` counts.
      frameOf({ type: "done", steps: 0, delivered: 2, citations: [], truncatedByLimit: "yes" } as unknown as AgentEvent),
    ]);
    expect(events).toEqual([{ type: "done", steps: 0, delivered: 2, citations: [] }]);
  });

  it("assembles frames that arrive spread over several pieces", () => {
    // Split in the middle of the event name, in the body and between two frames.
    const events = parseAll([
      "eve",
      "nt: te",
      'xt\ndata: {"te',
      'xt":"Hello"}\n',
      "\nevent: status\ndata:",
      ' {"text":"almost done"}\n\n',
    ]);
    expect(events).toEqual([
      { type: "text", text: "Hello" },
      { type: "status", text: "almost done" },
    ]);
  });

  it("holds started frames back at the end instead of guessing them", () => {
    const parser = new SseParser();
    expect(parser.push('event: text\ndata: {"text":"half')).toEqual([]);
    expect(parser.push('"}')).toEqual([]);
    expect(parser.push("\n\n")).toEqual([{ type: "text", text: "half" }]);
  });

  it("skips comment lines of the server", () => {
    expect(parseAll([": keep-alive\n\n", "event: status\ndata: {}\n\n"])).toEqual([]);
  });

  it("joins several data lines of a frame with a line break", () => {
    // By the rule of server-sent events several data lines belong to one
    // body; JSON stays invalid there, so the event is a protocol error and is
    // reported instead of being swallowed silently.
    const events = parseAll(['event: text\ndata: {"text":"a"}\ndata: {"text":"b"}\n\n']);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", code: "protocol" });
  });

  it("reports unusable JSON as a protocol error without tearing off the run", () => {
    const events = parseAll(["event: text\ndata: {broken\n\n", frameOf({ type: "text", text: "on" })]);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ type: "error", code: "protocol" });
    expect(events[1]).toEqual({ type: "text", text: "on" });
  });

  it("ignores unknown event names and frames without a body", () => {
    expect(parseAll(["event: ping\ndata: {}\n\n", "event: status\n\n"])).toEqual([]);
  });

  it("gives up when a stream without a separator blows the buffer", () => {
    const parser = new SseParser();
    const events = parser.push("x".repeat(1_000_001));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", code: "protocol" });
    // After the report the buffer is empty: the next frame counts again.
    expect(parser.push(frameOf({ type: "text", text: "on" }))).toEqual([{ type: "text", text: "on" }]);
  });

  it("maps an error status before the stream to a code", () => {
    expect(httpErrorCode(401)).toBe("auth");
    expect(httpErrorCode(403)).toBe("forbidden");
    expect(httpErrorCode(404)).toBe("unavailable");
    expect(httpErrorCode(409)).toBe("no_provider");
    expect(httpErrorCode(429)).toBe("limit");
    expect(httpErrorCode(413)).toBe("too_large");
    expect(httpErrorCode(500)).toBe("internal");
    expect(httpErrorCode(418)).toBe("internal");
  });
});

describe("Reading the stream", () => {
  it("delivers the events in the order in which they arrive", async () => {
    const events = await drain(
      streamResponse([
        frameOf({ type: "status", text: "Search ..." }),
        frameOf({ type: "text", text: "A" }),
        frameOf({ type: "text", text: "B" }),
        frameOf({ type: "done", steps: 1, delivered: 2, citations: [] }),
      ]),
    );
    expect(events.map((event) => event.type)).toEqual(["status", "text", "text", "done"]);
  });

  it("assembles characters that are spread over a byte boundary", async () => {
    // "Grüße" as UTF-8, cut in the middle of the umlaut.
    const frame =
      frameOf({ type: "text", text: "Grüße" }) + frameOf({ type: "done", steps: 1, delivered: 0, citations: [] });
    const bytes = new TextEncoder().encode(frame);
    const cut = bytes.indexOf(0xc3) + 1;
    const events = await drain(streamResponse([bytes.slice(0, cut), bytes.slice(cut)]));
    expect(events[0]).toEqual({ type: "text", text: "Grüße" });
    expect(events.at(-1)).toMatchObject({ type: "done" });
  });

  it("reports a stream that breaks off without an end", async () => {
    const events = await drain(streamResponse([frameOf({ type: "text", text: "half" })]));
    expect(events.at(-1)).toMatchObject({ type: "error", code: "truncated" });
  });

  it("takes the reason of an error status from the body", async () => {
    const response = new Response(JSON.stringify({ message: "The daily limit is reached." }), { status: 429 });
    const events = await drain(response);
    expect(events).toEqual([{ type: "error", code: "limit", message: "The daily limit is reached." }]);
  });

  it("reports an abort as such, not as a network error", async () => {
    const controller = new AbortController();
    controller.abort();
    const events = await drain(new Error("aborted"), controller.signal);
    expect(events).toEqual([{ type: "error", code: "aborted" }]);
  });

  it("reports a network error without an abort", async () => {
    const events = await drain(new Error("broken"));
    expect(events).toEqual([{ type: "error", code: "network" }]);
  });
});

describe("Search state in the body of the agent request (K-024)", () => {
  const state = {
    q: "invoice",
    rooms: ["r-mrs-1"],
    authors: [] as string[],
    authorsFree: [] as string[],
    after: "",
    before: "",
    hasFile: false,
    threads: "include" as const,
    sort: "newest" as const,
  };

  /** Runs a request and returns the body the interface sends. */
  async function bodyOf(withState: boolean): Promise<string> {
    let seen = "";
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      seen = String(init.body);
      return streamResponse(['event: done\ndata: {"steps":0,"delivered":0,"citations":[]}\n\n']);
    });
    await askAgent({
      url: "/rc-search/api/agent",
      tokens: { userId: "u1", token: "t1" },
      question: "How high was the invoice?",
      ...(withState ? { state } : {}),
      onEvent: () => undefined,
    });
    return seen;
  }

  it("sends the search state with the question", async () => {
    const body = JSON.parse(await bodyOf(true)) as { question: string; state: unknown };
    expect(body.question).toBe("How high was the invoice?");
    expect(body.state).toEqual(state);
  });

  it("sends only the question without a state", async () => {
    const body = JSON.parse(await bodyOf(false)) as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(["question"]);
  });
});

describe("The code from the body takes precedence over the status (K-101a)", () => {
  it("tells a running request apart from the daily limit", () => {
    // Both are 429; only the service's code says which case applies.
    expect(serviceErrorCode("agent_busy", 429)).toBe("busy");
    expect(serviceErrorCode("daily_limit_reached", 429)).toBe("limit");
    expect(serviceErrorCode("rate_limited", 429)).toBe("limit");
  });

  it("maps the other service codes onto the codes of the band", () => {
    expect(serviceErrorCode("provider_not_found", 404)).toBe("no_provider");
    expect(serviceErrorCode("agent_disabled", 404)).toBe("unavailable");
    expect(serviceErrorCode("body_too_large", 413)).toBe("too_large");
    expect(serviceErrorCode("unauthorized", 401)).toBe("auth");
  });

  it("falls back on the status without a code", () => {
    expect(serviceErrorCode(undefined, 429)).toBe(httpErrorCode(429));
    // A code this version does not know changes nothing on the status path.
    expect(serviceErrorCode("from_tomorrow", 500)).toBe("internal");
  });
});

describe("The URLs of the messages delivered in this run (DSFA R5)", () => {
  it("reads the addresses the service reports", () => {
    // The panel keeps every other link as text; the set has to reach the client
    // without the model having a say in it.
    expect(parseFrame('event: links\ndata: {"urls":["https://intranet.example/plan"]}')).toEqual({
      type: "links",
      urls: ["https://intranet.example/plan"],
    });
  });

  it("drops a frame without a usable address", () => {
    expect(parseFrame('event: links\ndata: {"urls":[]}')).toBeUndefined();
    expect(parseFrame('event: links\ndata: {"urls":[3,"",null]}')).toBeUndefined();
    expect(parseFrame('event: links\ndata: {"urls":"https://a.example/x"}')).toBeUndefined();
  });

  it("keeps the usable addresses of a mixed frame", () => {
    expect(parseFrame('event: links\ndata: {"urls":["https://a.example/1",7,""]}')).toEqual({
      type: "links",
      urls: ["https://a.example/1"],
    });
  });
});
