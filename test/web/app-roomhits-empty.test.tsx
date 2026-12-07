// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: the stored shortcut value (Strg+Umschalt+F) as data.

/**
 * Empty state and room rows together (K-070).
 *
 * When the searched word stands only in a room's topic, the service reports
 * `total: 0` plus a room row. Then the sentence "Der Suchbegriff kommt in keiner
 * Nachricht vor." no longer stands on its own — it has to go while the room row
 * shows something. Without a room row everything stays as before.
 *
 * Real timers: the page reads the response via `Response.text()`, and under fake
 * timers that read does not resolve (measured 03.12.2026).
 */

import { h, render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../web/app/app.tsx";
import type { SearchResponse } from "../../web/app/api.ts";

const config = {
  displayMode: "standalone",
  enterBehavior: "button",
  shortcut: "Strg+Umschalt+F",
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

const NO_MESSAGES: SearchResponse = {
  total: 0,
  hits: [],
  facets: { rooms: [], authors: [] },
  warnings: [],
  tookMs: 1,
};

const WITH_ROOM: SearchResponse = {
  ...NO_MESSAGES,
  roomHits: [
    {
      rid: "R-topic",
      roomName: "accounting",
      roomType: "p",
      snippet: "The <mark>audit</mark> 2025",
      field: "topic",
    },
  ],
};

let host: HTMLElement | undefined;

function stubFetch(search: SearchResponse): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const url = String(input);
      let body: unknown = {};
      if (url.includes("/api/client/config")) body = config;
      else if (url.includes("/api/search/suggest")) body = { terms: [], typed: 0, tookMs: 9 };
      else if (url.includes("/api/search")) body = search;
      else if (url.includes("/api/admin/me")) body = { admin: false };
      else if (url.includes("/api/saved")) body = { entries: [] };
      else if (url.includes("/api/agent/config")) body = { enabled: false };
      else if (url.includes("/api/status")) body = { lastIndexedAt: null, stream: { lastEventAt: null, idleSeconds: null } };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }),
  );
}

async function openApp(): Promise<void> {
  window.history.replaceState(null, "", "/rc-search/app/?q=audit");
  host = document.createElement("div");
  document.body.appendChild(host);
  render(h("div", {}, h(App, { basePath: "", getTokens: () => ({}) })), host);
}

afterEach(() => {
  if (host) render(null, host);
  host = undefined;
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("Empty state with room rows (K-070)", () => {
  it("yields to the room row instead of claiming 'no hits'", async () => {
    stubFetch(WITH_ROOM);
    await openApp();
    await vi.waitFor(
      () => expect(host?.querySelector(".rcs-roomhit"), "the room row stands there").not.toBeNull(),
      { timeout: 5000 },
    );
    expect(host?.querySelector(".rcs-empty"), "no 'no hits' next to it").toBeNull();
  });

  it("stays when there are neither messages nor room rows", async () => {
    stubFetch(NO_MESSAGES);
    await openApp();
    await vi.waitFor(
      () => expect(host?.querySelector(".rcs-empty"), "the empty state stands").not.toBeNull(),
      { timeout: 5000 },
    );
    expect(host?.querySelector(".rcs-roomhits"), "no scaffolding without a room row").toBeNull();
  });
});
