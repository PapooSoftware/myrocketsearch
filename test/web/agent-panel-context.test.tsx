// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German dictionary text agent.contextBasis as data.

/**
 * The agent panel sends the context of the search along (card K-031).
 *
 * What is read is what really goes out and what the question line says: the body
 * of the request, the number on submitting and the effective number from the
 * `done` event. The browser test (own/e2e/agent-context.spec.ts) checks the same
 * path against the real service; this one pins down the wiring.
 */

import { h, render } from "preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Api, SearchHit, SearchResponse } from "../../web/app/api.ts";
import { AgentView } from "../../web/app/agent/panel.tsx";
import { frameOf } from "../../web/app/agent/stream.ts";
import { createTranslator } from "../../web/app/i18n.ts";

const t = createTranslator("de");

function hit(index: number, overrides: Partial<SearchHit> = {}): SearchHit {
  return {
    id: `mrs-message-${index}`,
    rid: "mrs-channel",
    roomName: "mrs-own-channel",
    author: { username: "testperson" },
    ts: "2026-11-28T10:00:00.000Z",
    snippet: `The <mark>invoice ${index}</mark> is paid.`,
    hasFile: false,
    isThreadReply: false,
    ...overrides,
  };
}

function result(hits: SearchHit[]): SearchResponse {
  return { total: hits.length, hits, facets: { rooms: [], authors: [] }, warnings: [], tookMs: 1 };
}

const api = { context: async () => Promise.reject(new Error("not needed")) } as unknown as Api;

let host: HTMLElement | undefined;
/** The body of the last request to the service. */
let sent: { question?: string; context?: Array<{ id: string; rid: string; text: string }> } | undefined;
/** The open answer stream; the tests push frames into it. */
let stream: ReadableStreamDefaultController<Uint8Array> | undefined;

/** Preact runs effects delayed in jsdom: without waiting one sees nothing. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 200));
}

function emit(frames: string[], close = true): void {
  const encoder = new TextEncoder();
  for (const frame of frames) stream?.enqueue(encoder.encode(frame));
  if (close) stream?.close();
}

/**
 * Shows the panel with this hit list. A second call draws into the same tree:
 * that way the hit count can change between two questions without the
 * conversation being lost (the search state stays the same).
 */
function show(hits: SearchHit[]): HTMLElement {
  if (host === undefined) {
    host = document.createElement("div");
    document.body.appendChild(host);
  }
  render(
    h(AgentView, {
      t,
      api,
      basePath: "",
      getTokens: () => ({ userId: "u1", token: "t1" }),
      config: { enabled: true },
      scope: {
        q: "",
        rooms: [],
        authors: [],
        after: "",
        before: "",
        hasFile: false,
        threads: "include",
        roomNames: new Map(),
        authorLabels: new Map(),
        count: { messages: hits.length, rooms: 0 },
      },
      result: result(hits),
      language: "de",
    }),
    host,
  );
  return host;
}

async function ask(element: HTMLElement, question: string): Promise<void> {
  const field = element.querySelector<HTMLTextAreaElement>("#rcs-agent-q");
  if (field === null) throw new Error("input field missing");
  field.value = question;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
  element.querySelector("form.rcs-agcompose")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await settle();
}

/** How often a text stands in the tree — the card demands exactly one occurrence. */
function occurrences(element: Element, text: string): number {
  return (element.textContent ?? "").split(text).length - 1;
}

/** The head line of the conversation: the search's basis, above the first post. */
function headerOf(element: HTMLElement): Element | undefined {
  return element.querySelector(".rcs-agconv")?.firstElementChild ?? undefined;
}

beforeEach(() => {
  sent = undefined;
  stream = undefined;
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    sent = JSON.parse(String(init.body)) as typeof sent;
    return {
      ok: true,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          stream = controller;
        },
      }),
      json: async () => ({}),
    };
  });
});

afterEach(() => {
  // Only `render(null, …)` tears the tree down; `host.remove()` would leave
  // effects and listeners standing on the window.
  if (host !== undefined) render(null, host);
  host?.remove();
  host = undefined;
  vi.unstubAllGlobals();
});

describe("Agent panel: context of the search", () => {
  it("sends the shown hits along as plain text", async () => {
    const element = show([hit(1), hit(2)]);
    await ask(element, "And what was there?");
    emit([frameOf({ type: "done", steps: 0, delivered: 2, citations: [], context: 2 })]);
    await settle();

    expect(sent?.question).toBe("And what was there?");
    expect(sent?.context).toEqual([
      {
        id: "mrs-message-1",
        rid: "mrs-channel",
        author: "testperson",
        ts: "2026-11-28T10:00:00.000Z",
        text: "The invoice 1 is paid.",
      },
      {
        id: "mrs-message-2",
        rid: "mrs-channel",
        author: "testperson",
        ts: "2026-11-28T10:00:00.000Z",
        text: "The invoice 2 is paid.",
      },
    ]);
  });

  it("two rounds: the basis stands exactly once in the conversation, at the top", async () => {
    const element = show([hit(1), hit(2)]);
    await ask(element, "And what was there?");
    emit([frameOf({ type: "done", steps: 0, delivered: 2, citations: [], context: 2 })]);
    await settle();
    await ask(element, "And what was before that?");
    emit([frameOf({ type: "done", steps: 0, delivered: 2, citations: [], context: 2 })]);
    await settle();

    // Two question lines, but only one basis line: it hangs on the
    // conversation, not on the round.
    expect(element.querySelectorAll(".rcs-agq").length).toBe(2);
    expect(occurrences(element, "Grundlage:")).toBe(1);
    expect(element.querySelector(".rcs-agconv")?.querySelectorAll(".rcs-agref").length).toBe(1);
  });

  it("the head line carries the basis and the number of the last question", async () => {
    const element = show([hit(1), hit(2)]);
    await ask(element, "And what was there?");

    // On submitting, what the page passes counts; the `done` may name fewer
    // when the service discards hits (permissions, character budget).
    const header = headerOf(element);
    expect(header?.getAttribute("data-rcs-agent-context")).toBe("2");

    emit([frameOf({ type: "done", steps: 0, delivered: 2, citations: [], context: 1 })]);
    await settle();

    expect(header?.classList.contains("rcs-agref")).toBe(true);
    expect(header?.getAttribute("data-rcs-agent-context")).toBe("1");
    expect(header?.textContent).toContain("Grundlage: 1 Treffer aus der Suche");
    // role="note" takes its name from the author: the aria-label REPLACES the
    // content. The number therefore has to stand in the label, otherwise a
    // screen reader hears the basis without the figure.
    expect(header?.getAttribute("aria-label")).toBe("Grundlage: 1 Treffer aus der Suche");
  });

  it("the question line no longer carries the basis", async () => {
    const element = show([hit(1), hit(2)]);
    await ask(element, "And what was there?");
    emit([frameOf({ type: "done", steps: 0, delivered: 2, citations: [], context: 2 })]);
    await settle();

    const question = element.querySelector(".rcs-agq");
    expect(question?.textContent).toBe("And what was there?");
  });

  it("without hits the head stays empty", async () => {
    const element = show([]);
    await ask(element, "And what was there?");
    emit([frameOf({ type: "done", steps: 0, delivered: 0, citations: [] })]);
    await settle();

    expect(sent?.context).toBeUndefined();
    expect(element.querySelector(".rcs-agref")).toBeNull();
    expect(occurrences(element, "Grundlage:")).toBe(0);
  });

  it("when the number changes, the head line follows the last question without a second line", async () => {
    const element = show([hit(1), hit(2)]);
    await ask(element, "And what was there?");
    emit([frameOf({ type: "done", steps: 0, delivered: 2, citations: [], context: 2 })]);
    await settle();
    expect(occurrences(element, "Grundlage: 2 Treffer aus der Suche")).toBe(1);

    // The person searches anew: the list grows, the conversation stays. The
    // head line keeps showing the state of the last question (2), not that of
    // the new list (5) — otherwise it claimed something that never went along.
    show([hit(1), hit(2), hit(3), hit(4), hit(5)]);
    await settle();
    expect(element.querySelectorAll(".rcs-agq").length).toBe(1);
    expect(occurrences(element, "Grundlage: 2 Treffer aus der Suche")).toBe(1);

    await ask(element, "And now?");
    emit([frameOf({ type: "done", steps: 0, delivered: 5, citations: [], context: 5 })]);
    await settle();

    const conv = element.querySelector(".rcs-agconv");
    expect(element.querySelectorAll(".rcs-agq").length).toBe(2);
    expect(conv?.querySelectorAll(".rcs-agref").length).toBe(1);
    expect(conv?.querySelector(".rcs-agref")?.getAttribute("data-rcs-agent-context")).toBe("5");
    expect(occurrences(element, "Grundlage: 5 Treffer aus der Suche")).toBe(1);
    expect(occurrences(element, "Grundlage:")).toBe(1);
  });
});
