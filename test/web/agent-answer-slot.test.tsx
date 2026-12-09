// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A finished run is offered for saving, and only while it stands on screen
 * (2.0.0 point 1).
 *
 * The page keeps no agent history of its own: the service holds the last run in
 * a slot, and the click on "Save search" asks for it. What the panel has to get
 * right is the offer — it reports when an answer is there, and takes the offer
 * back as soon as the answer is no longer shown (new conversation, other search).
 */

import { h, render } from "preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// As in agent-panel-history: streamdown does not render in jsdom.
vi.mock("streamdown", () => ({
  Streamdown: (props: { children?: unknown }) => h("span", null, typeof props.children === "string" ? props.children : ""),
}));

import type { Api, SearchResponse } from "../../web/app/api.ts";
import { AgentView } from "../../web/app/agent/panel.tsx";
import { frameOf } from "../../web/app/agent/stream.ts";
import { createTranslator } from "../../web/app/i18n.ts";

const t = createTranslator("de");
const emptyResult: SearchResponse = { total: 0, hits: [], facets: { rooms: [], authors: [] }, warnings: [], tookMs: 1 };
const api = { context: async () => Promise.reject(new Error("not needed")) } as unknown as Api;

let host: HTMLElement | undefined;
let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
let offers: boolean[] = [];

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 200));
}

function emit(frames: string[]): void {
  const encoder = new TextEncoder();
  for (const frame of frames) stream?.enqueue(encoder.encode(frame));
  stream?.close();
}

function scopeWith(q: string): Parameters<typeof AgentView>[0]["scope"] {
  return {
    q,
    rooms: [],
    authors: [],
    after: "",
    before: "",
    hasFile: false,
    threads: "include",
    roomNames: new Map(),
    authorLabels: new Map(),
    count: { messages: 0, rooms: 0 },
  };
}

function show(q = ""): HTMLElement {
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
      scope: scopeWith(q),
      result: emptyResult,
      language: "de",
      onAnswer: (available: boolean) => offers.push(available),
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

/** The offer after the last event, not the list of all calls. */
function last(): boolean | undefined {
  return offers[offers.length - 1];
}

beforeEach(() => {
  stream = undefined;
  offers = [];
  vi.stubGlobal("fetch", async () => ({
    ok: true,
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller;
      },
    }),
    json: async () => ({}),
  }));
});

afterEach(() => {
  if (host !== undefined) render(null, host);
  host?.remove();
  host = undefined;
  vi.unstubAllGlobals();
});

describe("the offer to save a finished run", () => {
  it("offers nothing when the answer names no source", async () => {
    const element = show();
    await ask(element, "How high was the invoice?");
    // The service never stores an answer without a source (2.0.0 point 3): it
    // could not be checked again. Offering it would promise a save that the
    // click cannot deliver.
    emit([frameOf({ type: "text", text: "120 euros." }), frameOf({ type: "done", steps: 1, delivered: 0, citations: [] })]);
    await settle();
    expect(last()).toBe(false);
  });

  it("offers the answer once the run is done", async () => {
    const element = show();
    await ask(element, "How high was the invoice?");
    expect(last(), "nothing to offer while the run is open").not.toBe(true);
    emit([
      frameOf({ type: "text", text: "120 euros [1]." }),
      frameOf({ type: "citation", n: 1, id: "mrs-message-1" }),
      frameOf({ type: "done", steps: 1, delivered: 1, citations: [1] }),
    ]);
    await settle();
    expect(last()).toBe(true);
  });

  it("offers nothing when the answer stayed empty", async () => {
    const element = show();
    await ask(element, "How high was the invoice?");
    emit([frameOf({ type: "done", steps: 0, delivered: 0, citations: [] })]);
    await settle();
    expect(last()).toBe(false);
  });

  it("offers nothing for an error or an abort", async () => {
    const element = show();
    await ask(element, "How high was the invoice?");
    emit([frameOf({ type: "text", text: "Half an" }), frameOf({ type: "error", code: "internal", message: "kaputt" })]);
    await settle();
    expect(last(), "an unfinished answer is no history").toBe(false);
  });

  it("takes the offer back on 'new conversation'", async () => {
    const element = show();
    await ask(element, "How high was the invoice?");
    emit([
      frameOf({ type: "text", text: "120 euros [1]." }),
      frameOf({ type: "citation", n: 1, id: "mrs-message-1" }),
      frameOf({ type: "done", steps: 1, delivered: 1, citations: [1] }),
    ]);
    await settle();
    const fresh = [...element.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
      button.textContent?.includes(t("agent.newConversation")),
    );
    expect(fresh, "'new conversation' button").toBeDefined();
    fresh?.click();
    await settle();
    expect(last(), "the answer is no longer on screen").toBe(false);
  });

  it("takes the offer back when a stored entry is opened", async () => {
    const element = show();
    await ask(element, "How high was the invoice?");
    emit([
      frameOf({ type: "text", text: "120 euros [1]." }),
      frameOf({ type: "citation", n: 1, id: "mrs-message-1" }),
      frameOf({ type: "done", steps: 1, delivered: 1, citations: [1] }),
    ]);
    await settle();
    expect(last()).toBe(true);

    // Opening an entry puts the stored history on screen; a click then would
    // overwrite that entry with the run's answer instead of the one shown.
    render(
      h(AgentView, {
        t,
        api,
        basePath: "",
        getTokens: () => ({ userId: "u1", token: "t1" }),
        config: { enabled: true },
        scope: scopeWith(""),
        result: emptyResult,
        language: "de",
        restore: { question: "Old question", answer: "Old answer [1].", citations: [{ n: 1, id: "m-old" }], at: "2026-12-08T09:00:00.000Z" },
        restoreSignal: 1,
        onAnswer: (available: boolean) => offers.push(available),
      }),
      host as HTMLElement,
    );
    await settle();
    expect(last(), "nothing to offer for a stored history").toBe(false);
  });

  it("takes the offer back when the search beneath changes", async () => {
    const element = show();
    await ask(element, "How high was the invoice?");
    emit([
      frameOf({ type: "text", text: "120 euros [1]." }),
      frameOf({ type: "citation", n: 1, id: "mrs-message-1" }),
      frameOf({ type: "done", steps: 1, delivered: 1, citations: [1] }),
    ]);
    await settle();
    expect(last()).toBe(true);
    // A new search beneath ends the run and clears the conversation.
    show("Cancellation");
    await settle();
    expect(last(), "another search is another question").toBe(false);
  });
});
