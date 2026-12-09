// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: the German dictionary text of agent.paused as data.

/**
 * The panel while the connection is gone (2.0.0).
 *
 * A lost connection is no error any more: the turn stays open with a quiet note,
 * and the answer continues where it stopped. The person's own stop says so
 * itself — the panel ends the run at the service, because a closed connection no
 * longer does that.
 */

import { h, render } from "preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The answer rendering depends on streamdown, which does not render in jsdom.
vi.mock("streamdown", () => ({
  Streamdown: (props: { children?: unknown }) => h("span", null, typeof props.children === "string" ? props.children : ""),
}));

import type { Api, SearchResponse } from "../../web/app/api.ts";
import { AgentView, type AgentScope } from "../../web/app/agent/panel.tsx";
import { frameOf } from "../../web/app/agent/stream.ts";
import { createTranslator } from "../../web/app/i18n.ts";

const t = createTranslator("de");
const pausedText = t("agent.paused");

const emptyResult: SearchResponse = { total: 0, hits: [], facets: { rooms: [], authors: [] }, warnings: [], tookMs: 1 };
const api = { context: async () => Promise.reject(new Error("not needed")) } as unknown as Api;

interface Call {
  url: string;
  method: string;
  keepalive: boolean;
}

let host: HTMLElement | undefined;
let calls: Call[] = [];
let askStream: ReadableStreamDefaultController<Uint8Array> | undefined;
let resumeStream: ReadableStreamDefaultController<Uint8Array> | undefined;
/** The run id the stub hands out; every question gets its own. */
let runs = 0;

function chunks(): { enqueue(parts: string[]): void; fail(): void; close(parts?: string[]): void } {
  const encoder = new TextEncoder();
  return {
    enqueue: (parts) => {
      for (const part of parts) askStream?.enqueue(encoder.encode(part));
    },
    fail: () => askStream?.error(new TypeError("Failed to fetch")),
    close: (parts = []) => {
      for (const part of parts) askStream?.enqueue(encoder.encode(part));
      askStream?.close();
    },
  };
}

function resumeChunks(): { close(parts: string[]): void } {
  const encoder = new TextEncoder();
  return {
    close: (parts) => {
      for (const part of parts) resumeStream?.enqueue(encoder.encode(part));
      resumeStream?.close();
    },
  };
}

async function settle(ms = 60): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error("condition not reached");
    await settle(20);
  }
}

function show(scopeOverride: Partial<AgentScope> = {}): HTMLElement {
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
        count: { messages: 0, rooms: 0 },
        ...scopeOverride,
      },
      result: emptyResult,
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

beforeEach(() => {
  calls = [];
  askStream = undefined;
  resumeStream = undefined;
  runs = 0;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const target = String(url);
    calls.push({
      url: target,
      method: init?.method ?? "GET",
      keepalive: (init as { keepalive?: boolean } | undefined)?.keepalive === true,
    });
    if (init?.method === "DELETE") {
      return { ok: true, status: 200, json: async () => ({ stopped: true }), body: null };
    }
    if (target.includes("/runs/")) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "text/event-stream" }),
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            resumeStream = controller;
          },
        }),
      };
    }
    runs += 1;
    return {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "text/event-stream", "x-agent-run": `r-${String(runs)}` }),
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          askStream = controller;
        },
      }),
    };
  });
});

afterEach(() => {
  if (host !== undefined) render(null, host);
  host?.remove();
  host = undefined;
  vi.unstubAllGlobals();
});

describe("AgentView while the connection is gone", () => {
  it("keeps the turn open with a quiet note instead of an error", async () => {
    const element = show();
    await ask(element, "Was steht zur Ablage an?");
    chunks().enqueue([frameOf({ type: "text", text: "Die Ablage ist " }, 1)]);
    await settle();
    chunks().fail();
    await until(() => element.querySelector("[data-rcs-agent-paused]") !== null);

    const note = element.querySelector("[data-rcs-agent-paused]");
    expect(note?.textContent, "the pause is named in the language of the interface").toBe(pausedText);
    expect(element.querySelector("[data-rcs-agent-error]"), "no error while the run is alive").toBeNull();
    // The visible text does not double and does not vanish.
    expect(element.querySelector(".rcs-agturn")?.textContent).toContain("Die Ablage ist ");
  });

  it("continues the answer when the browser reports the network again", async () => {
    const element = show();
    await ask(element, "Was steht zur Ablage an?");
    chunks().enqueue([frameOf({ type: "text", text: "Die Ablage ist " }, 1)]);
    await settle();
    chunks().fail();
    await until(() => element.querySelector("[data-rcs-agent-paused]") !== null);

    // The browser's own signal, not the timer: the panel listens to it.
    window.dispatchEvent(new Event("online"));
    await until(() => calls.some((call) => call.url.includes("/runs/r-1/events?after=1")));
    resumeChunks().close([
      frameOf({ type: "text", text: "geprueft [1]." }, 2),
      frameOf({ type: "citation", n: 1, id: "m1" }, 3),
      frameOf({ type: "done", steps: 1, delivered: 1, citations: [1] }, 4),
    ]);
    // `done` closes the turn and flushes the collected text.
    await until(() => element.querySelector("[data-rcs-agent-status]") === null);

    const turn = element.querySelector(".rcs-agturn");
    expect(turn?.textContent).toContain("Die Ablage ist geprueft");
    // Exactly once: the text the first connection delivered is not repeated.
    expect(turn?.textContent?.split("Die Ablage ist").length, "no doubled text").toBe(2);
    expect(turn?.textContent).not.toContain(pausedText);
    expect(element.querySelector("[data-rcs-agent-error]")).toBeNull();
  });

  it("ends the run at the service when the person presses stop", async () => {
    const element = show();
    await ask(element, "Was steht zur Ablage an?");
    chunks().enqueue([frameOf({ type: "status", text: "Suche laeuft" }, 1)]);
    await settle();

    element.querySelector<HTMLButtonElement>(".rcs-agsend--stop")?.click();
    await until(() => calls.some((call) => call.method === "DELETE"));

    const stop = calls.find((call) => call.method === "DELETE");
    expect(stop?.url).toBe("/api/agent/runs/r-1");
    // keepalive: the request has to survive the page being left.
    expect(stop?.keepalive, "the stop survives leaving the page").toBe(true);
  });

  it("ends the run at the service when the search underneath changes", async () => {
    // A run answers questions about a search that no longer applies; it must not
    // stay alive at the provider (and hold the person's one-run latch).
    const element = show();
    await ask(element, "Was steht zur Ablage an?");
    chunks().enqueue([frameOf({ type: "status", text: "Suche laeuft" }, 1)]);
    await settle();

    show({ q: "anderer Suchbegriff" });
    await until(() => calls.some((call) => call.method === "DELETE"));

    const stop = calls.find((call) => call.method === "DELETE");
    expect(stop?.url).toBe("/api/agent/runs/r-1");
  });

  it("a stop during a pause ends the turn at once, not at the next backoff tick", async () => {
    // The backoff is 1 s (and up to 15 s later). A stop has to take effect now,
    // otherwise the panel stays "running" and no new question can be asked.
    const element = show();
    await ask(element, "Was steht zur Ablage an?");
    chunks().enqueue([frameOf({ type: "status", text: "Suche laeuft" }, 1)]);
    await settle();
    chunks().fail();
    await until(() => element.querySelector("[data-rcs-agent-paused]") !== null);

    element.querySelector<HTMLButtonElement>(".rcs-agsend--stop")?.click();
    await until(() => calls.some((call) => call.method === "DELETE"));
    await until(() => element.querySelector("[data-rcs-agent-status]") === null, 500);

    // And the person may ask again straight away.
    await ask(element, "Und jetzt?");
    await until(() => calls.filter((call) => call.method === "POST").length === 2);
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(2);
  });
});
