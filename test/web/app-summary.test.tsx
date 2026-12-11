// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German dictionary texts (filter and export labels) as data.

/**
 * Summary line of the results (2.1.0, draft point 4).
 *
 * The count stands on the left; the sort select and the export bar stand on its
 * right, in one line, instead of next to the filters and below the list. The
 * export keeps its promise from K-048: it stands only where there is something
 * to export.
 */

import { h, render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../web/app/app.tsx";
import type { SearchResponse } from "../../web/app/api.ts";

function configFor(): unknown {
  return {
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
      sort: true,
      defaultSort: "newest",
      agePresets: [],
      order: [],
    },
    facets: false,
    suggestions: false,
  };
}

function response(total: number): SearchResponse {
  return {
    total,
    hits:
      total > 0
        ? [
            {
              id: "mrs-hit-1",
              rid: "mrs-own-channel",
              roomName: "mrs-own-channel",
              author: { username: "testperson", name: "Test person" },
              ts: "2026-11-30T10:00:00.000Z",
              snippet: "One hit",
              hasFile: false,
              isThreadReply: false,
            },
          ]
        : [],
    facets: { rooms: [], authors: [] },
    warnings: [],
    tookMs: 3,
  };
}

let host: HTMLElement | undefined;

function stubFetch(search: SearchResponse): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const url = String(input);
      let body: unknown = {};
      if (url.includes("/api/client/config")) body = configFor();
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

afterEach(() => {
  if (host !== undefined) render(null, host);
  host?.remove();
  host = undefined;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

/** Opens the page and waits until the summary line stands. */
async function open(search: SearchResponse): Promise<HTMLElement> {
  stubFetch(search);
  window.history.replaceState(null, "", "/rc-search/app/?q=invoice");
  host = document.createElement("div");
  document.body.appendChild(host);
  render(h("div", {}, h(App, { basePath: "", getTokens: () => ({}) })), host as HTMLElement);
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (host.querySelector(".rcs-summary") !== null) return host;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return host;
}

describe("Zusammenfassungszeile der Trefferliste", () => {
  it("traegt Sortierung und Export rechts neben der Trefferzahl", async () => {
    const element = await open(response(1));
    const summary = element.querySelector(".rcs-summary");
    expect(summary, "die Zusammenfassung steht").not.toBeNull();
    const tools = summary?.querySelector(".rcs-summary-tools");
    expect(tools, "die Werkzeuge stehen in der Zeile").not.toBeNull();
    // The count keeps its place and its strong element (the browser tests read it).
    expect(summary?.querySelector(".rcs-resmeta .rcs-meta strong")?.textContent).toContain("1");
    const sort = tools?.querySelector("#rcs-sort") as HTMLElement | null;
    expect(sort, "die Sortierung steht in der Zeile").not.toBeNull();
    expect(sort?.dataset.sort).toBe("newest");
    expect(tools?.querySelector(".rcs-export"), "der Export steht in derselben Zeile").not.toBeNull();
  });

  it("zeigt den Export nicht ohne Treffer", async () => {
    const element = await open(response(0));
    const summary = element.querySelector(".rcs-summary");
    expect(summary, "die Zusammenfassung steht").not.toBeNull();
    expect(summary?.querySelector(".rcs-export"), "ohne Treffer kein Export").toBeNull();
    expect(summary?.querySelector("#rcs-sort"), "die Sortierung bleibt").not.toBeNull();
  });
});
