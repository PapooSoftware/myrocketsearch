// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The suggestion panel and the focus loss (K-105).
 *
 * Measured in a full browser run: the field loses the focus while the person
 * does nothing — the chat page in the parent takes it — and the panel stayed
 * shut afterwards although the text stood. A focus move inside the page still
 * closes the list; a focus loss without a target inside the page does not:
 * nobody picked another spot of this page there. The pointer down path carries
 * "clicked beside", and it must not close on a click on a row or a shortcut.
 */

import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../web/app/app.tsx";

const config = {
  displayMode: "overlay",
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
const ANSWER = { terms: [{ word: "invoice", total: 12 }], typed: 12, tookMs: 9 };

let host: HTMLElement | undefined;

function stubFetch(): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const url = String(input);
      let body: unknown = {};
      if (url.includes("/api/client/config")) body = config;
      else if (url.includes("/api/search/suggest")) body = ANSWER;
      else if (url.includes("/api/search")) body = EMPTY_RESULT;
      else if (url.includes("/api/admin/me")) body = { admin: false };
      else if (url.includes("/api/saved")) body = { entries: [] };
      else if (url.includes("/api/agent/config")) body = { enabled: false };
      else if (url.includes("/api/status")) body = { lastUpdatedAt: null, stream: { lastEventAt: null, idleSeconds: null } };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }),
  );
}

function field(): HTMLInputElement {
  return host!.querySelector<HTMLInputElement>("#rcs-q")!;
}

function panel(): Element | null {
  return host!.querySelector(".rcs-qpop");
}

async function typeInField(value: string): Promise<void> {
  const target = field();
  await act(async () => {
    target.focus();
    target.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    target.value = value;
    target.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 220));
  });
}

beforeEach(async () => {
  stubFetch();
  window.history.replaceState(null, "", "/rc-search/app/?embed=overlay&q=");
  host = document.createElement("div");
  document.body.appendChild(host);
  render(h("div", {}, h(App, { basePath: "", getTokens: () => ({}) })), host);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
});

afterEach(() => {
  if (host) render(null, host);
  host = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("focus loss and the suggestion panel (K-105)", () => {
  it("keeps the list when no element of the page takes the focus", async () => {
    await typeInField("invoice");
    expect(panel(), "the list stands before the focus loss").not.toBeNull();

    // The parent page (the chat) takes the focus: the browser blurs the field
    // without any element of this page becoming the new target. Measured in the
    // browser (K-105): document.hasFocus() is still true at that moment, so only
    // relatedTarget === null names the case.
    await act(async () => {
      field().blur();
    });

    expect(panel(), "a focus loss without a target leaves the list open").not.toBeNull();
    expect(field().getAttribute("aria-expanded"), "the field still reports the open list").toBe("true");
  });

  it("closes the list when the focus moves to another element of the page", async () => {
    await typeInField("invoice");
    expect(panel()).not.toBeNull();

    await act(async () => {
      host!.querySelector<HTMLButtonElement>(".rcs-qgo")!.focus();
    });

    expect(panel(), "a move inside the page closes the list").toBeNull();
  });

  it("closes the list when the pointer goes down on the page heading", async () => {
    await typeInField("invoice");
    expect(panel()).not.toBeNull();

    // The heading sits inside the search header block but outside the form and
    // the list: a click there is "beside" and closes (K-105).
    await act(async () => {
      host!.querySelector("h1.rcs-eyebrow")!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });

    expect(panel(), "a click on the heading closes the list").toBeNull();
  });

  it("closes the list on a click beside it although no answer stands yet", async () => {
    // The panel stands with no answer: an empty field the person clicked into
    // shows the history and the syntax line. A click beside has to close it
    // there too — the closer once hung on a loaded answer only (K-105 review).
    await act(async () => {
      field().focus();
      field().dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      field().dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    expect(panel(), "the empty field shows the panel after a click").not.toBeNull();
    expect(
      host!.querySelector("#rcs-suggestions .rcs-suggestion"),
      "no answer stands, only the history and the syntax line",
    ).toBeNull();

    await act(async () => {
      host!.querySelector("h1.rcs-eyebrow")!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });

    expect(panel(), "a click beside closes the panel without an answer too").toBeNull();
  });

  it("keeps the list while the pointer is down on a suggestion row", async () => {
    await typeInField("invoice");
    const row = host!.querySelector("#rcs-suggestions .rcs-suggestion");
    expect(row, "a row stands").not.toBeNull();

    // The row's own mousedown handler keeps the focus; closing here would remove
    // the row before the click could select it.
    await act(async () => {
      row!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });

    expect(panel(), "a click on a row keeps the list until the click selects").not.toBeNull();
  });
});
