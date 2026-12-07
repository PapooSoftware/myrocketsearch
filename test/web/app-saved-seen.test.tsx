// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The click on a saved search sets the seen timestamp (K-049).
 *
 * The counter disappears at once, and the service learns about it (POST …/seen) —
 * otherwise the number would be back on the next page build. Deliberately
 * without fake timers: the response stream of a `Response` does not resolve in
 * this environment under a stubbed clock.
 */

import { h, render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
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
  suggestions: false,
};

const EMPTY_RESULT = { total: 0, hits: [], facets: { rooms: [], authors: [] }, warnings: [], tookMs: 1 };

const entry = {
  id: "entry-1",
  q: "invoice",
  rooms: [],
  authors: [],
  authorsFree: [],
  after: "",
  before: "",
  hasFile: false,
  threads: "include",
  sort: "newest",
  createdAt: "2026-12-03T01:00:00.000Z",
  updatedAt: "2026-12-03T01:00:00.000Z",
  lastSeen: "2026-12-03T01:00:00.000Z",
  newCount: 3,
};

let host: HTMLElement | undefined;
let calls: Array<{ url: string; method: string }> = [];

function stubFetch(): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, method: init?.method ?? "GET" });
      let body: unknown = {};
      if (url.includes("/api/client/config")) body = config;
      else if (url.includes("/api/saved/") && url.includes("/seen")) {
        body = { entry: { ...entry, lastSeen: "2026-12-03T05:00:00.000Z" } };
      } else if (url.includes("/api/saved")) body = { entries: [entry] };
      else if (url.includes("/api/search")) body = EMPTY_RESULT;
      else if (url.includes("/api/admin/me")) body = { admin: false };
      else if (url.includes("/api/agent/config")) body = { enabled: false };
      else if (url.includes("/api/status")) body = { lastIndexedAt: null, stream: { lastEventAt: null, idleSeconds: null } };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }),
  );
}

async function wait(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(() => {
  if (host !== undefined) render(null, host);
  host = undefined;
  calls = [];
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("Viewing a saved search", () => {
  it("reports the click to the service and takes the number away at once", async () => {
    stubFetch();
    host = document.createElement("div");
    document.body.appendChild(host);
    render(h("div", {}, h(App, { basePath: "", getTokens: () => ({}) })), host);
    // The list comes from an effect; Preact runs it delayed in jsdom.
    await wait(300);

    const button = host.querySelector(".rcs-savedopen");
    expect(button, "the entry stands in the block").not.toBeNull();
    expect(host.querySelector("[data-rcs-saved-count]"), "the number stands there before the click").not.toBeNull();

    (button as HTMLElement).click();
    await wait(50);

    const seen = calls.filter((call) => call.url.includes("/api/saved/entry-1/seen"));
    expect(seen, "the service learns about the view").toHaveLength(1);
    expect(seen[0]?.method).toBe("POST");
    expect(host.querySelector("[data-rcs-saved-count]"), "the number is gone").toBeNull();
  });
});
