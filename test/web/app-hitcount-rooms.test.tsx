// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German counter texts (results.*) as data.

/**
 * Hit line with room rows (K-074).
 *
 * The service reports messages (`total`) and room searches (`roomHits`)
 * separately. If a term stands only in a room's topic, the heading used to say
 * "0 Treffer" — right, but it read like an error beside the room row. With room
 * rows the line therefore names both figures; without them it stays word for
 * word as before.
 *
 * Real timers: the page reads the answer through `Response.text()`, and under
 * fake timers that read does not resolve (measured 03.12.2026).
 */

import { h, render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../web/app/app.tsx";
import type { SearchResponse } from "../../web/app/api.ts";

function configFor(language: string) {
  return {
    displayMode: "standalone",
    enterBehavior: "button",
    shortcut: "Strg+Umschalt+F",
    language,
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
}

function roomHit(n: number) {
  return {
    rid: `R-${n}`,
    roomName: `room-${n}`,
    roomType: "p",
    snippet: `The <mark>annual report</mark> ${n}`,
    field: "topic" as const,
  };
}

function response(total: number, rooms: number, roomsTotal?: number): SearchResponse {
  const roomHits = Array.from({ length: rooms }, (_, index) => roomHit(index + 1));
  const body: SearchResponse = {
    total,
    hits: [],
    facets: { rooms: [], authors: [] },
    warnings: [],
    tookMs: 1,
  };
  if (roomHits.length > 0) body.roomHits = roomHits;
  if (roomsTotal !== undefined) body.roomHitsTotal = roomsTotal;
  return body;
}

let host: HTMLElement | undefined;

function stubFetch(search: SearchResponse, language: string): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const url = String(input);
      let body: unknown = {};
      if (url.includes("/api/client/config")) body = configFor(language);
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
  window.history.replaceState(null, "", "/rc-search/app/?q=annual%20report");
  host = document.createElement("div");
  document.body.appendChild(host);
  render(h("div", {}, h(App, { basePath: "", getTokens: () => ({}) })), host);
}

async function countText(search: SearchResponse, language: string): Promise<string> {
  stubFetch(search, language);
  await openApp();
  const strong = () =>
    host?.querySelector(".rcs-resmeta .rcs-meta strong") as HTMLElement | null | undefined;
  await vi.waitFor(() => expect(strong()?.textContent, "the hit line stands there").toBeTruthy(), {
    timeout: 5000,
  });
  return strong()?.textContent ?? "";
}

afterEach(() => {
  if (host) render(null, host);
  host = undefined;
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("Hit line with room rows (K-074)", () => {
  it("names messages and rooms when room rows are there", async () => {
    await expect(countText(response(12, 2), "de")).resolves.toBe("12 Nachrichten · 2 Räume");
  });

  it("says 'keine Nachrichten' instead of '0 Treffer' when only rooms fit", async () => {
    const text = await countText(response(0, 3), "de");
    expect(text, "the zero no longer stands as the hit count").toBe("keine Nachrichten · 3 Räume");
    expect(host?.querySelector(".rcs-empty"), "the empty state stays away").toBeNull();
  });

  it("leaves the hit count unchanged without room rows", async () => {
    await expect(countText(response(0, 0), "de")).resolves.toBe("0 Treffer");
    expect(host?.querySelector(".rcs-empty"), "the empty state stands as before").not.toBeNull();
  });

  it("sets singular and plural correctly", async () => {
    await expect(countText(response(1, 1), "de")).resolves.toBe("1 Nachricht · 1 Raum");
    render(null, host as HTMLElement);
    document.body.innerHTML = "";
    await expect(countText(response(1, 0), "de")).resolves.toBe("1 Treffer");
  });

  it("names at most as many rooms as the list shows", async () => {
    // The cap in hits.tsx keeps the promise even when a foreign answer carries
    // more than five room rows (K-070). The number beside it has to match the
    // rows shown, otherwise it claims more than stands there.
    await expect(countText(response(0, 7), "de")).resolves.toBe("keine Nachrichten · 5 Räume");
    expect(host?.querySelectorAll(".rcs-roomhit").length, "the list shows five rows").toBe(5);
  });

  it("names both figures in English too", async () => {
    await expect(countText(response(12, 2), "en")).resolves.toBe("12 messages · 2 rooms");
    render(null, host as HTMLElement);
    document.body.innerHTML = "";
    await expect(countText(response(0, 3), "en")).resolves.toBe("no messages · 3 rooms");
    render(null, host as HTMLElement);
    document.body.innerHTML = "";
    await expect(countText(response(1, 1), "en")).resolves.toBe("1 message · 1 room");
  });

  /* ------------------------------------ Visible cap (K-078) */

  it("names the total when more rooms fit than rows", async () => {
    // Five rows, twelve fitting rooms: "5 Räume" would keep quiet about the other
    // seven. The head line now says how far the cap reaches.
    await expect(countText(response(0, 5, 12), "de")).resolves.toBe("keine Nachrichten · 5 von 12 Räumen");
  });

  it("stays with the row count when all rooms are shown", async () => {
    // Total equal to row count: no "von", no noise.
    await expect(countText(response(12, 2, 2), "de")).resolves.toBe("12 Nachrichten · 2 Räume");
    render(null, host as HTMLElement);
    document.body.innerHTML = "";
    await expect(countText(response(12, 5, 5), "de")).resolves.toBe("12 Nachrichten · 5 Räume");
  });

  it("never writes fewer rooms than the list shows", async () => {
    // An estimated total below the row count ("5 von 3") would be a
    // contradiction in the display's own terms; the rows are evidenced.
    await expect(countText(response(0, 5, 3), "de")).resolves.toBe("keine Nachrichten · 5 Räume");
  });

  it("names the total in English too", async () => {
    await expect(countText(response(0, 5, 12), "en")).resolves.toBe("no messages · 5 of 12 rooms");
  });
});
