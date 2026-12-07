// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German key labels (keys.*, Strg+K) as data.

/**
 * Shortcuts of the search page (card K-050): "?" opens the overview, Escape
 * closes it, the focus stays in the box, and in an input field "?" stays a
 * character.
 *
 * The jump into the search field with "/" has long stood in the page
 * (`app.tsx`, effect over `#rcs-q`); its behaviour in the browser is checked by
 * `e2e/keys.spec.ts`. Here stands only what this card adds.
 */

import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../web/app/app.tsx";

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

const EMPTY_RESULT = { total: 0, hits: [], facets: { rooms: [], authors: [] }, warnings: [], tookMs: 1 };

let host: HTMLElement | undefined;

function stubFetch(): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const url = String(input);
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

async function settle(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(200);
  });
}

/** A key press where the focus stands (the way the browser sends it). */
async function press(init: KeyboardEventInit, target: EventTarget = window): Promise<void> {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
  });
}

function dialog(): HTMLElement | null {
  return host?.querySelector<HTMLElement>('[role="dialog"]') ?? null;
}

/** Builds the page anew; `address` is the address it reads its state from. */
async function openApp(address = "/rc-search/app/"): Promise<void> {
  if (host) render(null, host);
  document.body.innerHTML = "";
  window.history.replaceState(null, "", address);
  host = document.createElement("div");
  document.body.appendChild(host);
  render(h("div", {}, h(App, { basePath: "", getTokens: () => ({}) })), host);
  await settle();
}

beforeEach(async () => {
  stubFetch();
  vi.useFakeTimers();
  await openApp();
});

afterEach(() => {
  if (host) render(null, host);
  host = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("Shortcut overview", () => {
  it("opens with the question mark and names the shortcuts with their effect", async () => {
    expect(dialog(), "before the key press the box is shut").toBeNull();

    await press({ key: "?" });
    const box = dialog();
    expect(box, "? opens the overview").not.toBeNull();
    expect(box?.getAttribute("aria-modal"), "the box shields the page off").toBe("true");
    expect(box?.querySelector("h2")?.textContent, "the box has a title").toBe("Tastenkürzel");

    const text = box?.textContent ?? "";
    expect(text, "the configured opening key stands there").toContain("Strg+Umschalt+F");
    expect(text, "Strg+K opens the search too").toContain("Strg+K");
    expect(text, "the jump into the field stands there").toContain("/");
    expect(text, "the effect stands beside the key").toContain("Cursor ins Suchfeld");
    expect(text, "Escape stands there").toContain("Esc");
  });

  it("closes with Escape and gives the focus back", async () => {
    await press({ key: "?" });
    expect(dialog()).not.toBeNull();
    expect(document.activeElement, "the focus stands in the box").toBe(dialog()?.querySelector("button"));

    await press({ key: "Escape" });
    expect(dialog(), "Escape closes the overview").toBeNull();
    expect(document.activeElement, "the focus stands on the page again").toBe(document.body);
  });

  it("also opens with Strg+/ and closes again on the second press", async () => {
    await press({ key: "/", ctrlKey: true });
    expect(dialog(), "Strg+/ opens the overview").not.toBeNull();
    await press({ key: "/", ctrlKey: true });
    expect(dialog(), "the same press closes it again").toBeNull();
  });

  it("keeps the focus in the box, also across Tab and across the slash", async () => {
    await press({ key: "?" });
    const box = dialog();
    const button = box?.querySelector("button");
    expect(document.activeElement).toBe(button);

    await press({ key: "Tab" }, document.activeElement ?? window);
    expect(box?.contains(document.activeElement), "Tab stays in the box").toBe(true);
    await press({ key: "Tab", shiftKey: true }, document.activeElement ?? window);
    expect(box?.contains(document.activeElement), "backwards too").toBe(true);

    // The jump into the field may not undercut the box: otherwise the focus
    // stands behind the veil and the tab trap no longer sees an event.
    await press({ key: "/" }, document.activeElement ?? window);
    expect(dialog(), "the slash does not close the box").not.toBeNull();
    expect(box?.contains(document.activeElement), "the focus stays in the box").toBe(true);
    expect(document.activeElement, "not in the search field behind it").not.toBe(host?.querySelector("#rcs-q"));
  });

  it("stays one character in an input field and opens nothing", async () => {
    const field = host?.querySelector<HTMLInputElement>("#rcs-q");
    expect(field, "the search line stands").not.toBeNull();
    field?.focus();

    await press({ key: "?" }, field ?? window);
    expect(dialog(), "in the field ? only writes a character").toBeNull();
  });

  it("does not open in the admin area, where no search stands", async () => {
    await openApp("/rc-search/app/?view=admin");

    await press({ key: "?" });
    expect(dialog(), "in the admin area there is no shortcut overview").toBeNull();
  });

  it("does not return when the person goes into the admin area and back into the search", async () => {
    await press({ key: "?" });
    expect(dialog()).not.toBeNull();

    // The back button of the address bar: the state comes from the address.
    window.history.replaceState(null, "", "/rc-search/app/?view=admin");
    await act(async () => {
      window.dispatchEvent(new PopStateEvent("popstate", {}));
    });
    await settle();
    expect(dialog(), "no overview stands in the admin area").toBeNull();

    window.history.replaceState(null, "", "/rc-search/app/?q=invoice");
    await act(async () => {
      window.dispatchEvent(new PopStateEvent("popstate", {}));
    });
    await settle();
    expect(dialog(), "and in the search it does not stand there again unasked").toBeNull();
  });
});
