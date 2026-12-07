// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German header and hint words as data.

/**
 * Hint on the agent suggestion (K-079).
 *
 * The suggestion says what the agent works with. Until K-079 it read
 * "arbeitet mit den {total} Treffern" — but `total` counts only messages,
 * while since K-070 room rows stand next to it. For a search that only hits
 * room topics, "0 Treffern" thus stood above the line
 * "keine Nachrichten · 3 Räume". The hint therefore names no number of its own
 * any more: the header line directly above it derives it from the single
 * counting place (`hitcount.ts`), and two places cannot drift apart.
 */

import { h, render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../web/app/app.tsx";
import type { SearchResponse } from "../../web/app/api.ts";

const config = {
  displayMode: "standalone",
  enterBehavior: "button",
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

function response(total: number, rooms: number): SearchResponse {
  const body: SearchResponse = {
    total,
    hits: [],
    facets: { rooms: [], authors: [] },
    warnings: [],
    tookMs: 1,
  };
  if (rooms > 0) {
    body.roomHits = Array.from({ length: rooms }, (_, index) => ({
      rid: `R-${index + 1}`,
      roomName: `room-${index + 1}`,
      roomType: "p" as const,
      snippet: "The <mark>audit</mark>",
      field: "topic" as const,
    }));
    body.roomHitsTotal = rooms;
  }
  return body;
}

let host: HTMLElement | undefined;

function stubFetch(search: SearchResponse, language: string): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const url = String(input);
      let body: unknown = {};
      if (url.includes("/api/client/config")) body = { ...config, language };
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

/** Opens the page and the suggestion popup (it hangs on the field's focus). */
async function openPopup(search: SearchResponse, language = "de"): Promise<void> {
  stubFetch(search, language);
  window.history.replaceState(null, "", "/rc-search/app/?q=audit");
  host = document.createElement("div");
  document.body.appendChild(host);
  render(h("div", {}, h(App, { basePath: "", getTokens: () => ({}) })), host);
  const field = await vi.waitFor(() => {
    const input = host?.querySelector<HTMLInputElement>("#rcs-q");
    expect(input, "the search field stands there").toBeTruthy();
    return input as HTMLInputElement;
  });
  field.focus();
  field.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  await vi.waitFor(() => expect(host?.querySelector(".rcs-askrow"), "the suggestion popup is open").toBeTruthy(), {
    timeout: 5000,
  });
}

function hintText(): string {
  const hint = host?.querySelector(".rcs-askrow .rcs-suggestion-sub");
  return hint?.textContent ?? "";
}

function headerText(): string {
  return host?.querySelector(".rcs-resmeta .rcs-meta strong")?.textContent ?? "";
}

afterEach(() => {
  if (host) render(null, host);
  host = undefined;
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("Hint on the agent suggestion (K-079)", () => {
  it("names no hit count of its own any more", async () => {
    await openPopup(response(0, 3));
    expect(hintText(), "the hint stands there").toContain("Filter");
    expect(hintText(), "no number that could contradict the header line").not.toMatch(/\d/);
  });

  it("does not contradict the header line when only rooms match", async () => {
    await openPopup(response(0, 3));
    await vi.waitFor(() => expect(headerText(), "the header line names the rooms").toBe("keine Nachrichten · 3 Räume"));
    expect(hintText()).not.toMatch(/\d/);
  });

  it("names the number in English neither", async () => {
    await openPopup(response(12, 2), "en");
    await vi.waitFor(() => expect(headerText()).toBe("12 messages · 2 rooms"));
    expect(hintText()).not.toMatch(/\d/);
    expect(hintText()).toContain("filters");
  });
});
