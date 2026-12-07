// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German dictionary texts (app.admin, app.close) as data.

/**
 * Admin area in the loader's overlay (card K-068).
 *
 * In the main area (`/home?view=admin`) the arrow leads back to the search. In
 * the overlay above the admin area there needs to be a way out: the close button
 * and Escape. Both send `rc-search:close` to the loader — only it takes the
 * frame out again, and only it gives the focus back to the entry in the admin
 * menu.
 */

import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../web/app/app.tsx";

const config = {
  displayMode: "overlay",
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

let host: HTMLElement | undefined;
let sent: unknown[] = [];

/**
 * Builds the parent frame the page runs in during operation. jsdom has none:
 * there `window.parent` is the window itself, and the page would consider itself
 * standalone. `origin` decides whether the page recognises the frame as the
 * loader (same origin) or as a foreign page.
 */
function setParent(origin: string, into: unknown[] = sent): void {
  Object.defineProperty(window, "parent", {
    configurable: true,
    value: { location: { origin }, postMessage: (message: unknown) => into.push(message) },
  });
}

function stubFetch(): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const url = String(input);
      let body: unknown = {};
      if (url.includes("/api/client/config")) body = config;
      else if (url.includes("/api/admin/me")) body = { admin: true };
      else if (url.includes("/api/search/suggest")) body = { terms: [], typed: 0, tookMs: 9 };
      else if (url.includes("/api/search")) body = { total: 0, hits: [], facets: { rooms: [], authors: [] }, warnings: [], tookMs: 1 };
      else if (url.includes("/api/saved")) body = { entries: [] };
      else if (url.includes("/api/agent/config")) body = { enabled: false };
      else if (url.includes("/api/status")) body = { lastIndexedAt: null, stream: { lastEventAt: null, idleSeconds: null } };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }),
  );
}

async function settle(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(200);
  });
}

async function openApp(address: string): Promise<void> {
  if (host) render(null, host);
  document.body.innerHTML = "";
  window.history.replaceState(null, "", address);
  host = document.createElement("div");
  document.body.appendChild(host);
  render(h("div", {}, h(App, { basePath: "", getTokens: () => ({}) })), host);
  await settle();
}

async function press(init: KeyboardEventInit): Promise<void> {
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
  });
}

beforeEach(async () => {
  sent = [];
  stubFetch();
  vi.useFakeTimers();
  // The operation case: the page stands in the loader's frame, same origin.
  setParent(window.location.origin);
  await openApp("/rc-search/app/?view=admin&embed=overlay");
});

afterEach(() => {
  if (host) render(null, host);
  host = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Object.defineProperty(window, "parent", { configurable: true, value: window });
  document.body.innerHTML = "";
});

describe("Admin area in the overlay", () => {
  it("shows the admin view when the loader opens it with view=admin", () => {
    expect(host?.querySelector(".rcs-head--admin"), "the admin view stands").not.toBeNull();
    expect(host?.textContent, "with its title").toContain("Verwaltung");
  });

  it("carries a close button that closes the frame", async () => {
    const close = [...(host?.querySelectorAll("button") ?? [])].find(
      (button) => button.textContent?.trim() === "Schließen",
    );
    expect(close, "the button stands in the admin area").not.toBeUndefined();

    await act(async () => {
      close!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });

    expect(sent, "asks the loader to close the frame").toContainEqual({ type: "rc-search:close" });
  });

  it("closes with Escape", async () => {
    await press({ key: "Escape" });
    expect(sent, "Escape closes the admin area").toContainEqual({ type: "rc-search:close" });
  });

  it("keeps the way back to the search in the main area instead of a close button", async () => {
    await openApp("/rc-search/app/?view=admin");
    const labels = [...(host?.querySelectorAll("button") ?? [])].map((button) =>
      button.getAttribute("aria-label"),
    );
    expect(labels, "the arrow leads to the search").toContain("Zurück zur Suche");
    expect(
      [...(host?.querySelectorAll("button") ?? [])].map((button) => button.textContent?.trim()),
      "no close button without a frame",
    ).not.toContain("Schließen");
  });

  /*
   * K-077: in the content area of an admin page the same arrow leads back to the
   * admin page — it asks the loader to take the frame away. The label says that
   * instead of promising "Zurück zur Suche", which nobody gets here.
   */
  it("leads back to the admin page in the content area", async () => {
    await openApp("/rc-search/app/?view=admin&embed=home&back=admin");
    const back = [...(host?.querySelectorAll("button") ?? [])].find(
      (button) => button.getAttribute("aria-label") === "Zurück zur Verwaltung",
    );
    expect(back, "the arrow names its target").not.toBeUndefined();

    await act(async () => {
      back!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });

    expect(sent, "asks the loader to take the frame away").toContainEqual({ type: "rc-search:close" });
  });

  /*
   * Under a foreign hostname (docs/security.md) the parent frame belongs to
   * another page. A message to the own origin would never arrive there — the
   * button therefore may not send it at all; the exit is then offered by the
   * click beside the frame on the host page.
   */
  it("sends no close message without an own parent frame", async () => {
    const toParent: unknown[] = [];
    setParent("https://foreign.example.org", toParent);
    const close = [...(host?.querySelectorAll("button") ?? [])].find(
      (button) => button.textContent?.trim() === "Schließen",
    );
    expect(close, "the button stands in the admin area").not.toBeUndefined();
    await act(async () => {
      close!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(toParent, "no message to a foreign frame").toEqual([]);
  });
});
