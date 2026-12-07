// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The suggestion list while typing (K-012): a run of characters produces exactly
 * one request, and that one with the word typed last.
 *
 * The visible waiting time itself is measured by `own/e2e/suggest-latency.spec.ts`
 * in the browser: the waiting time hangs on the page's timer, and in jsdom
 * Preact's effect timer shifts it by several hundred milliseconds — a number
 * from this environment would say nothing about the page. What counts here is
 * the behaviour: no request per character, no request for an old text.
 */

import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../web/app/app.tsx";

const config = {
  displayMode: "standalone",
  enterBehavior: "submit",
  shortcut: "/",
  language: "de",
  filters: {
    rooms: false,
    authors: false,
    time: false,
    attachments: false,
    threads: false,
    sort: false,
    defaultSort: "newest",
    agePresets: [],
    order: [],
  },
  facets: false,
  suggestions: true,
};

const EMPTY_RESULT = { total: 0, hits: [], facets: { rooms: [], authors: [] }, warnings: [], tookMs: 1 };

let host: HTMLElement | undefined;
let asked: string[] = [];

/** Answers every request of the page; the suggestion requests are recorded too. */
function stubFetch(): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const url = String(input);
      asked.push(url);
      let body: unknown = {};
      if (url.includes("/api/client/config")) body = config;
      else if (url.includes("/api/search/suggest")) body = { terms: [], typed: 0, tookMs: 9 };
      else if (url.includes("/api/search")) body = EMPTY_RESULT;
      else if (url.includes("/api/admin/me")) body = { admin: false };
      else if (url.includes("/api/saved")) body = { entries: [] };
      else if (url.includes("/api/agent/config")) body = { enabled: false };
      else if (url.includes("/api/status")) body = { lastIndexedAt: null, stream: { lastEventAt: null, idleSeconds: null } };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }),
  );
}

async function tick(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/** Types character by character; `pause` is the time between two characters. */
async function type(text: string, pause: number): Promise<void> {
  const field = host!.querySelector<HTMLInputElement>("#rcs-q")!;
  for (const character of text) {
    field.value += character;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await tick(pause);
  }
}

function suggestCalls(): string[] {
  return asked.filter((url) => url.includes("/api/search/suggest"));
}

beforeEach(async () => {
  asked = [];
  stubFetch();
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.appendChild(host);
  render(h("div", {}, h(App, { basePath: "", getTokens: () => ({}) })), host);
  // Wait for configuration and the role request; after that only typing counts.
  await tick(120);
  asked = [];
});

afterEach(() => {
  if (host) render(null, host);
  host = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("Suggestion request while typing", () => {
  it("folds a run of characters into one request with the last word", async () => {
    await type("invoice", 60);
    await tick(200);
    const calls = suggestCalls();
    expect(calls.length, "one request, not one per character").toBe(1);
    expect(calls[0], "the request carries the whole word typed last").toContain("q=invoice");
  });

  it("does not ask below three characters", async () => {
    await type("in", 60);
    await tick(200);
    expect(suggestCalls(), "two characters trigger no request").toHaveLength(0);
  });
});
