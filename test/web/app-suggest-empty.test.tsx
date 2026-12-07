// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German dictionary text suggestions.recent as data.

/**
 * Suggestion panel with an empty field (K-092).
 *
 * On opening, the page puts the focus into the search field. The panel used to
 * hang on the focus alone and stood open right away — with an empty word list,
 * only with "Zuletzt gesucht" and the syntax help, and it covered the agent at
 * that height. Without content it now stays shut and opens only when something
 * is typed or the person picks the field themselves (pointer, tab, slash).
 *
 * What is checked is the state the page produces: a field with focus without
 * any doing of the person. In the browser `grab()` in app.tsx sets the focus
 * after loading; here exactly that state is produced (focus plus `focusin`).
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
/** The "Zuletzt gesucht" list comes from the browser's storage. */
const RECENT = [{ q: "Contract", at: Date.now() - 60_000 }];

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

function expanded(): string | null {
  return field().getAttribute("aria-expanded");
}

/** The focus the page sets itself after loading — without any doing of the person. */
async function focusFromPage(): Promise<void> {
  const target = field();
  await act(async () => {
    target.focus();
    target.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  });
}

/** A deliberate click/tap on the field. */
async function pressField(): Promise<void> {
  await act(async () => {
    field().dispatchEvent(new Event("pointerdown", { bubbles: true }));
  });
}

async function type(value: string): Promise<void> {
  const target = field();
  await act(async () => {
    target.value += value;
    target.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function pressKey(key: string): Promise<void> {
  await act(async () => {
    field().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });
}

/** Tab outside the field, the way it wanders through the page. */
async function pressTab(): Promise<void> {
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
  });
}

beforeEach(async () => {
  stubFetch();
  window.localStorage.setItem("rcs:recent", JSON.stringify(RECENT));
  window.history.replaceState(null, "", "/rc-search/app/?q=");
  host = document.createElement("div");
  document.body.appendChild(host);
  render(h("div", {}, h(App, { basePath: "", getTokens: () => ({}) })), host);
  // Preact sets up `useEffect` listeners only after the first picture (batched
  // through requestAnimationFrame/setTimeout); the window keyboard needs them.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
});

afterEach(() => {
  if (host) render(null, host);
  host = undefined;
  window.localStorage.clear();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("Suggestion panel with an empty field (K-092)", () => {
  it("stays shut on opening even when the focus stands in the field", async () => {
    await focusFromPage();
    expect(document.activeElement, "the focus stands in the search field").toBe(field());
    expect(panel(), "no panel stands without content").toBeNull();
    expect(expanded(), "aria-expanded says: shut").toBe("false");
  });

  it("opens as soon as one character is typed", async () => {
    await focusFromPage();
    await type("I");
    expect(panel(), "the panel stands open").not.toBeNull();
    expect(panel()!.querySelector("#rcs-suggestions"), "the word list is there").not.toBeNull();
    expect(expanded(), "aria-expanded says: open").toBe("true");
  });

  it('opens with "Zuletzt gesucht" when the person picks the empty field themselves', async () => {
    await focusFromPage();
    expect(panel(), "nothing stands before the click").toBeNull();

    await pressField();
    expect(panel(), "the deliberate click opens the panel").not.toBeNull();
    expect(expanded()).toBe("true");
    // The label comes from the configuration (language); the entry of the last
    // search stands in the panel independently of it.
    await vi.waitFor(() =>
      expect(panel()?.textContent, "the last search stands in it").toContain("Zuletzt gesucht"),
    );
    expect(panel()!.textContent, "and its entry").toContain("Contract");
  });

  it("closes on Escape and stays shut until something is typed again", async () => {
    await focusFromPage();
    await pressField();
    expect(panel(), "the panel stands open").not.toBeNull();

    await pressKey("Escape");
    expect(panel(), "Escape closes it").toBeNull();
    expect(expanded()).toBe("false");

    await type("C");
    expect(panel(), "one character opens it again").not.toBeNull();
  });

  it("loses the marker on focus loss: the next focus alone opens nothing", async () => {
    await focusFromPage();
    await pressField();
    expect(panel()).not.toBeNull();

    // A real move to another element of the page: the browser produces
    // relatedTarget here, a click on empty ground would not (K-105). The
    // synthetic event with relatedTarget=body that stood here described a case
    // the browser never delivers.
    await act(async () => {
      host!.querySelector<HTMLButtonElement>(".rcs-qgo")!.focus();
    });
    expect(panel(), "without focus the panel is shut").toBeNull();

    // The focus comes back without anyone touching the field.
    await focusFromPage();
    expect(panel(), "the bare focus opens no empty panel").toBeNull();
  });

  it("opens when the focus comes in from outside via Tab", async () => {
    // The previous element still hears the key press; the field only sees the
    // focus the browser gives it afterwards.
    await pressTab();
    await focusFromPage();
    expect(panel(), "the Tab pick opens Zuletzt gesucht").not.toBeNull();
    expect(panel()!.textContent).toContain("Contract");
  });

  it("shows Zuletzt gesucht again after clearing", async () => {
    // The clear button is the deliberate action on the field, like a click into
    // it: the empty field with focus then shows the history (cold review
    // finding 4).
    await focusFromPage();
    await type("invoice");
    const clear = host!.querySelector<HTMLButtonElement>(".rcs-qclear");
    expect(clear, "the clear button stands there").not.toBeNull();

    await act(async () => {
      // The pointer press takes the focus from the field first; the button gives
      // it back. The blur without a target no longer closes the panel (K-105);
      // what closes it here is the button's own handler.
      field().blur();
      field().dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
      clear!.dispatchEvent(new Event("click", { bubbles: true }));
    });
    await vi.waitFor(() => expect(panel(), "the empty field shows Zuletzt gesucht").not.toBeNull());
    expect(field().value, "the field is empty").toBe("");
    expect(panel()!.textContent).toContain("Contract");
  });

  it("leaves the keys at rest as long as no panel stands", async () => {
    // The history is filled, the panel however is shut: the arrow keys must not
    // announce an invisible choice (K-092, cold review finding 2).
    await focusFromPage();
    expect(panel(), "the panel is shut").toBeNull();

    const down = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
    await act(async () => {
      field().dispatchEvent(down);
    });
    expect(down.defaultPrevented, "the key stays with the page").toBe(false);
    expect(field().getAttribute("aria-activedescendant"), "no reference into nothing").toBeNull();
  });

  it("does not open when a Tab went before somewhere and the page focuses itself afterwards", async () => {
    await pressTab();
    // The loader wishes the focus (page build, magnifier icon): that is no
    // choice of the field and may not inherit the Tab's marker.
    await act(async () => {
      window.dispatchEvent(new Event("rc-search:focus"));
    });
    await vi.waitFor(() => expect(document.activeElement, "the page has set the focus").toBe(field()));
    expect(panel(), "the programmatic focus opens no empty panel").toBeNull();
  });
});
