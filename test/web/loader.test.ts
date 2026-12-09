// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German loader labels from web/loader/labels.de.ts and the shortcut aliases.

/**
 * Loader tests in jsdom (task 5.1). What is checked is what the loader alone
 * decides: button at the search field (the AI variant as well), re-insertion after
 * a rebuild, no second button on repeated loading, floating button without an
 * anchor, display mode and enter behaviour.
 *
 * What is not checked here is the results page itself — that runs in Playwright
 * against the real Rocket.Chat instance.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ADMIN_HIDDEN_ATTR,
  appUrl,
  BUTTON_CLASS,
  CONFIG_WAIT_MS,
  FILL_ATTR,
  FLOATING_CLASS,
  HIDDEN_CLASS,
  HOST_CLASS,
  HOME_ANCHOR_GRACE_MS,
  HOME_ANCHOR_GIVE_UP_MS,
  OVERLAY_ATTR,
  renewalDelayMs,
  startLoader,
  type LoaderHandle,
} from "../../web/loader/index.ts";
import { ADMIN_ENTRY_ACTIVE_CLASS } from "../../web/loader/admin-menu.ts";
import { readCarried, STATE_KEY } from "../../web/history-state.ts";

interface GlobalWithLoader {
  __rcSearchLoaded?: boolean;
  __rcSearchHandle?: LoaderHandle;
}

let handle: LoaderHandle | undefined;

function start(overrides: Partial<Parameters<typeof startLoader>[0]> = {}): LoaderHandle {
  handle = startLoader({
    doc: document,
    win: window,
    basePath: "/rc-search",
    // This check is about overlay mode; the delivered default has been
    // home since 02.12.2026 and has a test of its own ("without a configured mode").
    fetchConfig: async () => ({ displayMode: "overlay" }),
    reportAnchor: () => undefined,
    ...overrides,
  });
  return handle;
}

// The real structure from Rocket.Chat 8.9 (own/reports/compat/8.9.md): header with
// groups, search field and history arrows. The loader hides field and arrows
// and places its icon into the group of page icons (ticket K-020).
const NAVBAR_SEARCH_DOM =
  '<nav aria-label="header">' +
  '<div role="group" aria-label="Pages and actions"><button aria-label="Home"></button></div>' +
  '<div role="search" aria-label="Search rooms"><input name="filterText" /></div>' +
  '<div role="group"><button aria-label="Back in history"></button></div>' +
  "</nav>";

function searchDom(): void {
  document.body.innerHTML = '<div role="search"><input name="filterText" /></div>';
}

function input(): HTMLInputElement {
  return document.querySelector<HTMLInputElement>('input[name="filterText"]') as HTMLInputElement;
}

beforeEach(() => {
  document.body.innerHTML = "";
  window.history.replaceState(null, "", "/");
  const global = window as unknown as GlobalWithLoader;
  delete global.__rcSearchLoaded;
  delete global.__rcSearchHandle;
});

afterEach(() => {
  handle?.dispose();
  handle = undefined;
  vi.restoreAllMocks();
});

describe("Loader: magnifier icon in the header", () => {
  const NAV_DOM =
    '<nav aria-label="header">' +
    '<div role="group" aria-label="Pages and actions">' +
    '<button class="rcx-button rcx-css-abc" aria-label="Home"></button>' +
    '<button class="rcx-button rcx-css-abc" aria-label="Directory"></button>' +
    "</div>" +
    '<div role="search" aria-label="Search rooms"><input name="filterText" /></div>' +
    '<div role="group"><button aria-label="Back in history"></button><button aria-label="Forward in history"></button></div>' +
    "</nav>";

  function nav(): HTMLButtonElement | undefined {
    return document.querySelector<HTMLButtonElement>(`.rc-search-nav`) ?? undefined;
  }

  it("places the icon into the navigation bar, in the style of its neighbours", () => {
    document.body.innerHTML = NAV_DOM;
    start();
    const button = nav();
    expect(button, "the icon stands").toBeDefined();
    const group = document.querySelector('[role="group"][aria-label="Pages and actions"]');
    expect(group?.contains(button as Node), "in the group of page icons").toBe(true);
    expect(button?.className, "takes over the classes of the bar").toContain("rcx-button");
    expect(button?.querySelector("svg"), "carries the magnifier icon").not.toBeNull();
    expect(button?.textContent, "no text beside it").toBe("");
  });

  it("names name and tooltip with the keyboard shortcut", () => {
    document.documentElement.lang = "de";
    document.body.innerHTML = NAV_DOM;
    start();
    expect(nav()?.getAttribute("aria-label")).toBe("Nachrichten durchsuchen (Strg+Umschalt+F)");
    expect(nav()?.getAttribute("title")).toBe("Nachrichten durchsuchen (Strg+Umschalt+F)");
    handle?.dispose();
    document.documentElement.lang = "en";
    document.body.innerHTML = NAV_DOM;
    start();
    expect(nav()?.getAttribute("aria-label")).toBe("Search messages (Ctrl+Shift+F)");
    document.documentElement.lang = "de";
  });

  it("defaults to English when neither the setting nor the page names a language (K-107)", () => {
    document.documentElement.lang = "";
    document.body.innerHTML = NAV_DOM;
    start();
    expect(nav()?.getAttribute("title"), "the loader never defaults to German").toBe("Search messages (Ctrl+Shift+F)");
    // Later tests in this block rely on the German document language.
    document.documentElement.lang = "de";
  });

  it("follows the language of the page from the configuration, not that of the host document (K-030)", async () => {
    // The search service resolves the language (account, then ui.language); the
    // host document carries the language of the client and can differ.
    document.documentElement.lang = "de";
    document.body.innerHTML = NAV_DOM;
    const loader = start({ fetchConfig: async () => ({ displayMode: "overlay", language: "en" }) });
    await vi.waitFor(() =>
      expect(nav()?.getAttribute("title"), "tooltip English").toBe("Search messages (Ctrl+Shift+F)"),
    );
    // A change of the setting takes effect without a reload.
    loader.setConfig({ language: "de" });
    expect(nav()?.getAttribute("title"), "tooltip German again").toBe(
      "Nachrichten durchsuchen (Strg+Umschalt+F)",
    );
  });

  it("loads the configuration even when the token exchange hangs (security finding 03.12.2026)", async () => {
    vi.useFakeTimers();
    try {
      document.documentElement.lang = "de";
      document.body.innerHTML = NAV_DOM;
      const loader = start({
        // An exchange that never answers: without a time limit the language would stay empty.
        sessions: {
          current: () => ({}),
          expiresAt: () => undefined,
          ensure: () => new Promise<never>(() => undefined),
          renew: async () => ({}),
          revoke: async () => undefined,
        },
        fetchConfig: async () => ({ displayMode: "overlay", language: "en" }),
      });
      await vi.advanceTimersByTimeAsync(CONFIG_WAIT_MS);
      expect(loader.config.language, "after the time limit the existing state applies").toBe("en");
      expect(nav()?.getAttribute("title")).toBe("Search messages (Ctrl+Shift+F)");
    } finally {
      vi.useRealTimers();
    }
  });

  it("is reachable by keyboard and operable with Enter and the space bar", async () => {
    document.body.innerHTML = NAV_DOM;
    const loader = start();
    const button = nav();
    expect(button?.tagName).toBe("BUTTON");
    expect(button?.getAttribute("tabindex")).toBeNull();
    loader.setConfig({ displayMode: "overlay" });

    button?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await vi.waitFor(() => expect(document.querySelector(`[${OVERLAY_ATTR}]`), "Enter opens the search").not.toBeNull());
    handle?.dispose();
    document.body.innerHTML = NAV_DOM;
    const second = start();
    second.setConfig({ displayMode: "overlay" });
    nav()?.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
    await vi.waitFor(() => expect(document.querySelector(`[${OVERLAY_ATTR}]`), "the space bar opens the search").not.toBeNull());
  });

  it("hides Rocket.Chat's search field and the history arrows", () => {
    document.body.innerHTML = NAV_DOM;
    start();
    expect(document.querySelector('[role="search"]')?.getAttribute("data-rc-search-hidden")).toBe("search");
    const history = document.querySelector('[role="group"]:not([aria-label])');
    expect(history?.getAttribute("data-rc-search-hidden"), "the arrows are hidden").toBe("history");
    // Nothing else in the header is touched.
    expect(document.querySelector('[role="group"][aria-label="Pages and actions"]')?.hasAttribute("data-rc-search-hidden")).toBe(false);
  });

  it("leaves a group with links in the header untouched", () => {
    document.body.innerHTML =
      '<nav aria-label="header"><div role="group"><button aria-label="Home"></button></div>' +
      '<div role="search"><input name="filterText" /></div>' +
      '<div role="group"><a href="/directory">Directory</a><button aria-label="New"></button></div></nav>';
    start();
    expect(document.querySelector('a[href="/directory"]')?.closest("[data-rc-search-hidden]")).toBeNull();
  });

  it("nothing happens without a search field in the header", () => {
    document.body.innerHTML = '<nav aria-label="header"><div role="group"><button aria-label="Home"></button></div></nav>';
    start();
    expect(nav(), "the icon stands anyway").toBeDefined();
    expect(document.querySelectorAll("[data-rc-search-hidden]")).toHaveLength(0);
  });

  it("without a navigation bar the floating button carries the search", () => {
    searchDom();
    start();
    expect(document.querySelector(`.rc-search-nav`)).toBeNull();
    expect(document.querySelector(`.${FLOATING_CLASS}`), "the floating button stands").not.toBeNull();
  });

  it("cleans up icon and hidden marks again on teardown", () => {
    document.body.innerHTML = NAV_DOM;
    const loader = start();
    loader.dispose();
    handle = undefined;
    expect(document.querySelector(".rc-search-nav")).toBeNull();
    expect(document.querySelector("[data-rc-search-hidden]")).toBeNull();
    expect(document.querySelector('[role="search"]')?.hasAttribute("hidden")).toBe(false);
  });

  it("opens with Ctrl+K and with the configured shortcut", async () => {
    searchDom();
    const loader = start();
    loader.setConfig({ displayMode: "overlay", shortcut: "Strg+Umschalt+F" });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true }));
    await vi.waitFor(() => expect(document.querySelector(`[${OVERLAY_ATTR}]`), "Ctrl+K opens").not.toBeNull());
    handle?.dispose();
    document.body.innerHTML = '<div role="search"><input name="filterText" /></div>';
    const second = start();
    second.setConfig({ displayMode: "overlay", shortcut: "Strg+Umschalt+F" });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "F", ctrlKey: true, shiftKey: true }));
    await vi.waitFor(() => expect(document.querySelector(`[${OVERLAY_ATTR}]`), "the configured shortcut opens").not.toBeNull());
  });

  it("demands the modifier keys that stand in the setting, and no others", async () => {
    // "Strg+Alt+S" means Ctrl, Alt and S. Without the Alt check,
    // Ctrl+S alone would open the search as well — and swallow the browser's save.
    searchDom();
    const loader = start();
    loader.setConfig({ displayMode: "overlay", shortcut: "Strg+Alt+S" });

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(document.querySelector(`[${OVERLAY_ATTR}]`), "Ctrl+S alone does not open").toBeNull();

    loader.setConfig({ displayMode: "overlay", shortcut: "Strg+Alt+S" });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, altKey: true }));
    await vi.waitFor(() => expect(document.querySelector(`[${OVERLAY_ATTR}]`), "Ctrl+Alt+S opens").not.toBeNull());
  });
});


describe("Loader: display mode", () => {
  it("mode home renders into #rc-search-root instead of as an overlay", () => {
    document.body.innerHTML = '<div role="search"><input name="filterText" /></div><div id="rc-search-root"></div>';
    const loader = start();
    loader.setConfig({ displayMode: "home" });
    loader.open("invoice");

    const frame = document.querySelector<HTMLIFrameElement>("#rc-search-root iframe[data-rc-search-home]");
    expect(frame).not.toBeNull();
    // 2.0.0: the address of the frame names the mode only; the term comes by message.
    expect(frame?.src).not.toContain("invoice");
    expect(frame?.src).toContain("embed=home");
    expect(document.querySelector(`[${OVERLAY_ATTR}]`)).toBeNull();
  });

  it("mode home: a click before the anchor redeems itself as soon as the client draws it", async () => {
    // The button hangs on the header and is there before the client has drawn the
    // start page; #rc-search-root only comes into being with Layout_Home_Body. A
    // click in that window must not end up in the overlay permanently.
    searchDom();
    const loader = start();
    loader.setConfig({ displayMode: "home" });
    loader.open("invoice");

    expect(document.querySelector(`[${OVERLAY_ATTR}]`)).toBeNull();

    const anchor = document.createElement("div");
    anchor.id = "rc-search-root";
    document.body.appendChild(anchor);

    await vi.waitFor(() => {
      expect(document.querySelector("#rc-search-root iframe[data-rc-search-home]")).not.toBeNull();
    });
    expect(document.querySelector(`[${OVERLAY_ATTR}]`)).toBeNull();
  });

  it("mode home: a click before the configuration waits for the mode from the service", async () => {
    searchDom();
    let resolveConfig: (value: { displayMode: "home" }) => void = () => undefined;
    // The resolution stands ready before the start: the test does not hang on the
    // microtask order of the configuration fetch.
    const configPromise = new Promise<{ displayMode: "home" }>((resolve) => {
      resolveConfig = resolve;
    });
    const loader = start({ fetchConfig: () => configPromise });
    loader.open("invoice");
    // Without a known mode and without an anchor: no decision yet, no overlay.
    expect(document.querySelector(`[${OVERLAY_ATTR}]`)).toBeNull();

    const anchor = document.createElement("div");
    anchor.id = "rc-search-root";
    document.body.appendChild(anchor);
    resolveConfig({ displayMode: "home" });

    await vi.waitFor(() => {
      expect(document.querySelector("#rc-search-root iframe[data-rc-search-home]")).not.toBeNull();
    });
    expect(document.querySelector(`[${OVERLAY_ATTR}]`)).toBeNull();
  });

  it("mode overlay from the service opens the overlay after the wait", async () => {
    searchDom();
    let resolveConfig: (value: { displayMode: "overlay" }) => void = () => undefined;
    const configPromise = new Promise<{ displayMode: "overlay" }>((resolve) => {
      resolveConfig = resolve;
    });
    const loader = start({ fetchConfig: () => configPromise });
    loader.open("invoice");
    expect(document.querySelector(`[${OVERLAY_ATTR}]`)).toBeNull();

    resolveConfig({ displayMode: "overlay" });
    await vi.waitFor(() => {
      expect(document.querySelector(`[${OVERLAY_ATTR}]`)).not.toBeNull();
    });
    expect(document.querySelector("#rc-search-root")).toBeNull();
  });

  it("mode home: without an anchor the loader waits, the overlay only comes after 20 s", () => {
    // Carsten, 22.12.2026: the start page needs over four
    // seconds on the first call; an overlay before that visibly jumps around.
    vi.useFakeTimers();
    try {
      searchDom();
      const loader = start();
      loader.setConfig({ displayMode: "home" });
      loader.open("invoice");
      expect(document.querySelector(`[${OVERLAY_ATTR}]`)).toBeNull();

      vi.advanceTimersByTime(HOME_ANCHOR_GRACE_MS + 1_000);
      expect(document.querySelector(`[${OVERLAY_ATTR}]`), "no overlay after 4 s").toBeNull();

      vi.advanceTimersByTime(HOME_ANCHOR_GIVE_UP_MS);
      const overlay = document.querySelector(`[${OVERLAY_ATTR}]`);
      expect(overlay, "after 20 s the last resort").not.toBeNull();
      // The state reaches the overlay frame by message, not through its address.
      expect(overlay?.querySelector("iframe")?.getAttribute("src")).not.toContain("invoice");
      const seen = watchFrameMessages(overlay?.querySelector("iframe") as HTMLIFrameElement);
      (overlay?.querySelector("iframe") as HTMLIFrameElement).dispatchEvent(new Event("load"));
      expect(seen.some((message) => (message as { search?: string }).search === "q=invoice")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("mode home: a late anchor replaces the provisional overlay", async () => {
    vi.useFakeTimers();
    try {
      searchDom();
      const loader = start();
      loader.setConfig({ displayMode: "home" });
      loader.open("invoice");
      vi.advanceTimersByTime(HOME_ANCHOR_GIVE_UP_MS + 1_000);
      expect(document.querySelector(`[${OVERLAY_ATTR}]`)).not.toBeNull();

      const anchor = document.createElement("div");
      anchor.id = "rc-search-root";
      document.body.appendChild(anchor);
      await Promise.resolve();
      vi.advanceTimersByTime(100);

      expect(document.querySelector(`[${OVERLAY_ATTR}]`)).toBeNull();
      expect(document.querySelector("#rc-search-root iframe[data-rc-search-home]")).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("mode home: a redrawn anchor gets the frame back", async () => {
    document.body.innerHTML = '<div role="search"><input name="filterText" /></div><div id="rc-search-root"></div>';
    const loader = start();
    loader.setConfig({ displayMode: "home" });
    loader.open("invoice");
    expect(document.querySelector("#rc-search-root iframe[data-rc-search-home]")).not.toBeNull();

    // React re-sets the block via dangerouslySetInnerHTML; the frame is gone.
    (document.querySelector("#rc-search-root") as HTMLElement).replaceChildren();
    await vi.waitFor(() => {
      expect(document.querySelector("#rc-search-root iframe[data-rc-search-home]")).not.toBeNull();
    });
  });

  it("a search text from the address opens no overlay in mode overlay", async () => {
    searchDom();
    window.history.replaceState(null, "", "/?q=invoice");
    start({ fetchConfig: async () => ({ displayMode: "overlay" }) });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(document.querySelector(`[${OVERLAY_ATTR}]`)).toBeNull();
  });

  it("a search text from the address opens the anchor in mode home", async () => {
    searchDom();
    window.history.replaceState(null, "", "/?q=invoice");
    start({ fetchConfig: async () => ({ displayMode: "home" }) });
    const anchor = document.createElement("div");
    anchor.id = "rc-search-root";
    document.body.appendChild(anchor);
    await vi.waitFor(() => {
      expect(document.querySelector("#rc-search-root iframe[data-rc-search-home]")).not.toBeNull();
    });
    // 2.0.0: the frame is not asked for the term — its address carries none.
    expect(homeFrame().getAttribute("src")).not.toContain("invoice");
    // The old link was read once and its state moved into the history entry.
    expect(window.location.search).toBe("");
    expect(readCarried(window.history)).toBe("q=invoice");
  });

  it("restores the tab-local copy of the state after a reload", async () => {
    homePageDom();
    window.sessionStorage.setItem("rcs:last", JSON.stringify({ search: "q=gehalt", where: "/", userId: "u1" }));
    start({
      sessions: {
        current: () => ({ userId: "u1", token: "t" }),
        expiresAt: () => undefined,
        ensure: async () => ({ userId: "u1", token: "t" }),
        renew: async () => ({ userId: "u1", token: "t" }),
        revoke: async () => undefined,
      },
      fetchConfig: async () => ({ displayMode: "home" }),
    });
    await vi.waitFor(() => expect(readCarried(window.history)).toBe("q=gehalt"));
    window.sessionStorage.removeItem("rcs:last");
  });

  it("does not take the copy that another person left in this tab", async () => {
    // After a logout the tab keeps its sessionStorage and the address carries no
    // search anymore: only the person identifier still tells the two apart.
    homePageDom();
    window.sessionStorage.setItem("rcs:last", JSON.stringify({ search: "q=gehalt", where: "/", userId: "u1" }));
    start({
      sessions: {
        current: () => ({ userId: "u2", token: "t" }),
        expiresAt: () => undefined,
        ensure: async () => ({ userId: "u2", token: "t" }),
        renew: async () => ({ userId: "u2", token: "t" }),
        revoke: async () => undefined,
      },
      fetchConfig: async () => ({ displayMode: "home" }),
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(readCarried(window.history), "the foreign term stays out").toBe("");
    window.sessionStorage.removeItem("rcs:last");
  });

  it("an existing anchor switches to home even with an overlay configuration", () => {
    // Plan section 4: #rc-search-root takes precedence over the default mode. That
    // applies even before the configuration is loaded from the service.
    document.body.innerHTML = '<div role="search"><input name="filterText" /></div><div id="rc-search-root"></div>';
    const loader = start();
    loader.open("x");
    expect(document.querySelector("#rc-search-root iframe[data-rc-search-home]")).not.toBeNull();
    expect(document.querySelector(`[${OVERLAY_ATTR}]`)).toBeNull();
  });

  it("mode home: the search text reaches the frame by message, not in its address", () => {
    document.body.innerHTML = '<div role="search"><input name="filterText" /></div><div id="rc-search-root"></div>';
    const loader = start();
    loader.open("campaign-check");
    // The frame in the anchor shows the same search text. Since 2.0.0 it arrives
    // as a message after the load: a term in the src would be a term in the
    // access log of the request that fetches the frame.
    const frame = homeFrame();
    expect(frame.getAttribute("src")).not.toContain("campaign-check");
    const seen = watchFrameMessages(frame);
    frame.dispatchEvent(new Event("load"));
    expect(seen.some((message) => (message as { search?: string }).search === "q=campaign-check")).toBe(true);
  });

  it("mode home without an anchor on another page goes to the start page without reloading it (no overlay)", () => {
    // Ticket K-006 (02.12.2026): out of a channel the search belongs on the
    // start page, not in the overlay. The way there is the client's own router
    // (pushState + popstate, as Rocket.Chat 8.9 navigates): a full load of /home
    // makes Rocket.Chat run its after-login redirect (First_Channel_After_Login)
    // again, and the click ended in a loop home > channel > home (1.0.2, seen on
    // the first production installation, 08.12.2026).
    window.history.replaceState(null, "", "/channel/general");
    searchDom();
    const visited: string[] = [];
    const popped: string[] = [];
    const onPop = (): void => void popped.push(window.location.pathname + window.location.search);
    window.addEventListener("popstate", onPop);
    const loader = start({ navigate: (url) => visited.push(url) });
    loader.setConfig({ displayMode: "home" });
    loader.open("x");
    window.removeEventListener("popstate", onPop);

    expect(document.querySelector(`[${OVERLAY_ATTR}]`)).toBeNull();
    expect(visited, "no full page load").toEqual([]);
    // 2.0.0: the address keeps the path only; the state rides in the entry.
    expect(window.location.pathname).toBe("/home");
    expect(window.location.search).toBe("");
    expect(readCarried(window.history)).toBe("q=x");
    expect(popped, "the client's router hears about it").toEqual(["/home"]);
  });

  it("opens the overlay instead of jumping again when the start page does not stay (no loop)", () => {
    // Rocket.Chat may send the person away from /home right after the jump
    // (First_Channel_After_Login on a fresh client). A second click within the
    // guard must not jump again — the search opens above the channel.
    window.history.replaceState(null, "", "/channel/general");
    searchDom();
    const loader = start({ navigate: () => undefined });
    loader.setConfig({ displayMode: "home" });
    loader.open("x");
    // Rocket.Chat redirects back to the channel.
    window.history.replaceState(null, "", "/channel/general");
    window.dispatchEvent(new PopStateEvent("popstate"));

    loader.open("x");

    expect(window.location.pathname, "no second jump").toBe("/channel/general");
    const overlayFrame = document.querySelector(`[${OVERLAY_ATTR}]`)?.querySelector("iframe") as HTMLIFrameElement;
    expect(overlayFrame.src).not.toContain("q=x");
    const seen = watchFrameMessages(overlayFrame);
    overlayFrame.dispatchEvent(new Event("load"));
    expect(seen.some((message) => (message as { search?: string }).search === "q=x")).toBe(true);
  });

  it("a late-delivered anchor replaces the provisional overlay and takes over its search text", async () => {
    // The button at the header is there before the client draws the start page.
    // A click in that window opens the overlay; as soon as the anchor appears,
    // the search stands in the main area (ticket K-015).
    searchDom();
    const loader = start({ fetchConfig: async () => ({ displayMode: "overlay" }) });
    loader.open("invoice");
    await vi.waitFor(() => expect(document.querySelector(`[${OVERLAY_ATTR}]`)).not.toBeNull());

    const anchor = document.createElement("div");
    anchor.id = "rc-search-root";
    document.body.appendChild(anchor);

    await vi.waitFor(() => {
      expect(document.querySelector("#rc-search-root iframe[data-rc-search-home]")).not.toBeNull();
    });
    expect(document.querySelector(`[${OVERLAY_ATTR}]`)).toBeNull();
    const taken = document.querySelector("#rc-search-root iframe")?.getAttribute("src") ?? "";
    expect(taken, "the frame address carries no term").not.toContain("invoice");
  });

  it("mode overlay opens a frame above the app", () => {
    searchDom();
    const loader = start();
    loader.setConfig({ displayMode: "overlay" });
    loader.open("Control");
    const overlay = document.querySelector(`[${OVERLAY_ATTR}]`);
    expect(overlay).not.toBeNull();
    const frame = overlay?.querySelector("iframe") as HTMLIFrameElement;
    expect(frame.src).toContain("embed=overlay");
    expect(frame.src).not.toContain("Control");
  });

  it("the own frame can be closed via a message", async () => {
    searchDom();
    const loader = start();
    loader.open("x");
    await vi.waitFor(() => expect(document.querySelector(`[${OVERLAY_ATTR}]`)).not.toBeNull());
    window.dispatchEvent(new MessageEvent("message", { data: { type: "rc-search:close" }, origin: window.location.origin }));
    expect(document.querySelector(`[${OVERLAY_ATTR}]`)).toBeNull();
  });

  it("a message from a foreign origin does not close the frame", async () => {
    searchDom();
    const loader = start();
    loader.open("x");
    await vi.waitFor(() => expect(document.querySelector(`[${OVERLAY_ATTR}]`)).not.toBeNull());
    window.dispatchEvent(new MessageEvent("message", { data: { type: "rc-search:close" }, origin: "https://foreign.example.org" }));
    expect(document.querySelector(`[${OVERLAY_ATTR}]`)).not.toBeNull();
  });

  it("takes over the configuration of the service", async () => {
    searchDom();
    const loader = start({ fetchConfig: async () => ({ displayMode: "standalone", enterBehavior: "ctrl" }) });
    await vi.waitFor(() => expect(loader.config.displayMode).toBe("standalone"));
    expect(loader.config.enterBehavior).toBe("ctrl");
  });
});

describe("Loader: addresses", () => {
  it("builds the address of the results page with the mode only", () => {
    // 2.0.0: the state does not travel in the address — it is sent to the frame
    // after the load. The mode stands there because the frame reads it itself.
    expect(appUrl("/rc-search", "overlay", "q=invoice")).toBe("/rc-search/app/?embed=overlay");
    expect(appUrl("/rc-search", "standalone", "")).toBe("/rc-search/app/");
  });

  it("keeps the display keys and drops every content key", () => {
    expect(appUrl("/rc-search", "home", "q=invoice&rooms=r1,r2&sort=relevance")).toBe(
      "/rc-search/app/?embed=home",
    );
    // An embed from the state must not overwrite the mode.
    expect(appUrl("/rc-search", "overlay", "q=x&embed=home")).toBe("/rc-search/app/?embed=overlay");
    // The administration in the content area needs both keys in the frame.
    expect(appUrl("/rc-search", "home", "q=invoice&view=admin&back=admin")).toBe(
      "/rc-search/app/?embed=home&view=admin&back=admin",
    );
  });
});

// The measured structure of Rocket.Chat 8.9 on /home (own/reports/compat/8.9.md):
// Page > header > PageScrollableContent > OverlayScrollbars > inner padding >
// card grid > card > content > anchor from Layout_Home_Body. The anchor sits
// in a card next to five standard cards and is 300 px wide.
const HOME_PAGE_DOM = `
<main id="main-content">
  <section id="page">
    <header id="home-head"><h1>Home</h1></header>
    <div id="scroll">
      <div data-overlayscrollbars="host" id="os-host">
        <div data-overlayscrollbars-viewport id="os-view">
          <div id="os-pad">
            <div id="os-body">
              <h2 id="welcome">Welcome</h2>
              <div class="rcx-card-group" id="cards">
                <div class="rcx-box rcx-card" id="card-rooms">Rooms</div>
                <div class="rcx-box rcx-card" id="card-ours">
                  <div id="custom"><div role="status"><div id="rc-search-root"></div></div></div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </section>
</main>`;

function homePageDom(): void {
  document.body.innerHTML = `${NAVBAR_SEARCH_DOM}${HOME_PAGE_DOM}`;
}

function homeFrame(): HTMLIFrameElement {
  return document.querySelector<HTMLIFrameElement>("#rc-search-root iframe[data-rc-search-home]") as HTMLIFrameElement;
}

/**
 * Puts the page at `path` and its search state into the history entry — the
 * carrier since 2.0.0. A state in the address is only read for old links.
 */
function carriedState(search: string, path = "/home"): void {
  window.history.replaceState({ [STATE_KEY]: search }, "", path);
}

/** Replaces the frame's window so that postMessage becomes observable. */
function watchFrameMessages(frame: HTMLIFrameElement): Array<unknown> {
  const seen: unknown[] = [];
  Object.defineProperty(frame, "contentWindow", {
    configurable: true,
    value: { postMessage: (data: unknown) => seen.push(data) },
  });
  return seen;
}

describe("Loader: filling the main area", () => {
  it("leaves only the way to the anchor standing and gives it the full height", () => {
    homePageDom();
    const loader = start();
    loader.open("invoice");

    expect(document.querySelector("#rc-search-root")?.getAttribute(FILL_ATTR)).toBe("anchor");
    // The immediate parent gets "body"; the start page card gets "card".
    expect(document.querySelector('[role="status"]')?.getAttribute(FILL_ATTR)).toBe("body");
    expect(document.querySelector("#card-ours")?.getAttribute(FILL_ATTR)).toBe("card");
    expect(document.querySelector("#page")?.getAttribute(FILL_ATTR)).toBe("chain");

    // The start page gives way: header, headings and the foreign cards.
    for (const id of ["home-head", "welcome", "card-rooms"]) {
      expect(document.getElementById(id)?.classList.contains(HIDDEN_CLASS), `${id} is hidden`).toBe(true);
    }
    // The own frame stays visible.
    expect(document.querySelector("#card-ours")?.classList.contains(HIDDEN_CLASS)).toBe(false);
    // In the filled state the anchor determines the height; no minimum height.
    expect(homeFrame().style.minHeight).toBe("");
  });

  it("restores the anchor after a redraw of the client", async () => {
    homePageDom();
    const loader = start();
    loader.open("invoice");
    expect(homeFrame()).not.toBeNull();

    // React re-sets Layout_Home_Body via dangerouslySetInnerHTML.
    document.querySelector("#rc-search-root")?.setAttribute("data-fresh", "1");
    (document.querySelector("#rc-search-root") as HTMLElement).replaceChildren();
    await vi.waitFor(() => {
      expect(homeFrame()).not.toBeNull();
    });
    expect(document.querySelector("#rc-search-root")?.getAttribute(FILL_ATTR)).toBe("anchor");
  });

  it("takes the marks back when the anchor leaves the main area", async () => {
    homePageDom();
    const loader = start();
    loader.open("invoice");
    expect(document.getElementById("card-rooms")?.classList.contains(HIDDEN_CLASS)).toBe(true);

    // The client draws a different layout: the page moves out of `main`.
    // The marks must then no longer hide foreign layout.
    const page = document.getElementById("page") as HTMLElement;
    page.parentElement?.replaceWith(page);
    await vi.waitFor(() => {
      expect(document.getElementById("card-rooms")?.classList.contains(HIDDEN_CLASS)).toBe(false);
    });
    expect(page.getAttribute(FILL_ATTR)).toBeNull();
    expect(document.querySelector(`[${FILL_ATTR}]`)).toBeNull();
  });

  it("hides nothing when the page lies above the main area", () => {
    // Without the boundary at `main` the first `section` in the document would win
    // and hide its siblings — app-wide containers — permanently.
    document.body.innerHTML = `${NAVBAR_SEARCH_DOM}
      <section id="outer">
        <main id="main">
          <aside id="sidebar">Sidebar</aside>
          <div id="inside"><div id="rc-search-root"></div></div>
        </main>
      </section>`;
    const loader = start();
    loader.open("invoice");

    expect(document.querySelector("#rc-search-root")?.getAttribute(FILL_ATTR)).toBeNull();
    expect(document.getElementById("sidebar")?.classList.contains(HIDDEN_CLASS), "the sidebar stays visible").toBe(false);
    expect(document.getElementById("outer")?.classList.contains(HIDDEN_CLASS)).toBe(false);
  });

  it("takes the frame and the marks back on dispose", () => {
    homePageDom();
    const loader = start();
    loader.open("invoice");
    expect(homeFrame()).not.toBeNull();

    loader.dispose();

    expect(document.querySelector("#rc-search-root iframe")).toBeNull();
    expect(document.querySelector(`[${FILL_ATTR}]`)).toBeNull();
    expect(document.querySelector(`.${HIDDEN_CLASS}`)).toBeNull();
  });

  it("does not start the main area with the term of a closed overlay", async () => {
    searchDom();
    const loader = start();
    loader.open("old-term");
    await vi.waitFor(() => {
      expect(document.querySelector(`[${OVERLAY_ATTR}] iframe`)).not.toBeNull();
    });
    const overlayFrame = document.querySelector<HTMLIFrameElement>(`[${OVERLAY_ATTR}] iframe`) as HTMLIFrameElement;

    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "rc-search:close" },
        origin: window.location.origin,
        source: overlayFrame.contentWindow,
      }),
    );
    expect(document.querySelector(`[${OVERLAY_ATTR}]`)).toBeNull();

    // The start page only appears now; the term of the closed
    // overlay no longer belongs to it. setConfig triggers the filling like a
    // DOM wave of the observer.
    homePageDom();
    loader.setConfig({});

    const frame = document.querySelector<HTMLIFrameElement>("#rc-search-root iframe");
    expect(frame, "without a search intention no frame comes into being").toBeNull();
  });

  it("leaves a start page without a card grid untouched", () => {
    // Without a recognisable page (no <section>, no main) the loader must not
    // hide foreign layout.
    document.body.innerHTML = `${NAVBAR_SEARCH_DOM}<div id="rc-search-root"></div>`;
    const loader = start();
    loader.open("invoice");

    expect(homeFrame()).not.toBeNull();
    expect(document.querySelector("#rc-search-root")?.getAttribute(FILL_ATTR)).toBeNull();
    // Without filling the frame carries its own minimum height as before K-015.
    expect(homeFrame().style.minHeight).toBe("480px");
  });
});

describe("Loader: mirroring the address of the page", () => {
  it("writes the state of the frame into the history entry, without a history entry", () => {
    homePageDom();
    const loader = start();
    loader.open("invoice");
    const frame = homeFrame();
    const before = window.history.length;

    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "rc-search:state", search: "q=invoice&rooms=r1&sort=relevance" },
        origin: window.location.origin,
        source: frame.contentWindow,
      }),
    );

    const carried = new URLSearchParams(readCarried(window.history));
    expect(carried.get("q")).toBe("invoice");
    expect(carried.get("rooms")).toBe("r1");
    expect(carried.get("sort")).toBe("relevance");
    // 2.0.0: none of it stands in the address.
    expect(window.location.search).toBe("");
    // No entry per keystroke: the loader replaces the entry.
    expect(window.history.length).toBe(before);
  });

  it("creates a history entry for a search so that back works", () => {
    homePageDom();
    const loader = start();
    loader.open("");
    const frame = homeFrame();
    const before = window.history.length;

    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "rc-search:state", search: "q=invoice", push: true },
        origin: window.location.origin,
        source: frame.contentWindow,
      }),
    );

    expect(readCarried(window.history)).toBe("q=invoice");
    expect(window.location.search).toBe("");
    expect(window.history.length).toBeGreaterThan(before);
  });

  it("accepts no state from a foreign window", () => {
    homePageDom();
    const loader = start();
    loader.open("");
    window.history.replaceState(null, "", "/home");

    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "rc-search:state", search: "q=foreign", push: true },
        origin: window.location.origin,
        source: window,
      }),
    );

    expect(readCarried(window.history)).toBe("");
  });

  it("passes the view from the address on to the frame (reload)", async () => {
    // A reload of the client page with ?view=admin must restore the administration view
    // in the frame (orchestrator, 02.12.2026). `view` is no content and stays in
    // the address; the search state beside it rides in the history entry.
    homePageDom();
    window.history.replaceState({ [STATE_KEY]: "q=invoice" }, "", "/home?view=admin");
    const loader = start();
    loader.setConfig({ displayMode: "home", enterBehavior: "takeover" });

    await vi.waitFor(() => expect(homeFrame()?.getAttribute("src")).toContain("view=admin"));
    expect(homeFrame()?.getAttribute("src")).not.toContain("invoice");
  });

  it("carries the view from the frame into the address", () => {
    homePageDom();
    const loader = start();
    loader.setConfig({ displayMode: "home", enterBehavior: "takeover" });
    loader.open("");
    const frame = homeFrame();

    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "rc-search:state", search: "q=invoice&view=admin", push: true },
        origin: window.location.origin,
        source: frame.contentWindow,
      }),
    );

    expect(new URLSearchParams(window.location.search).get("view")).toBe("admin");
    expect(new URLSearchParams(window.location.search).get("q")).toBeNull();
    expect(readCarried(window.history)).toBe("q=invoice&view=admin");
  });

  it("passes back and forward from the history entry on to the frame", () => {
    homePageDom();
    const loader = start();
    loader.open("First");
    const frame = homeFrame();
    const seen = watchFrameMessages(frame);

    carriedState("q=Second&authors=mira");
    window.dispatchEvent(new PopStateEvent("popstate"));

    expect(seen).toContainEqual({ type: "rc-search:state", search: "q=Second&authors=mira", generation: 1 });
  });

  it("carries the mark of the free person input through the main area", () => {
    // K-018: the mark stands at the author value, not in an address key of its
    // own — the search state is written with the same names it always had.
    homePageDom();
    const loader = start();
    loader.open("invoice");
    const frame = homeFrame();
    const seen = watchFrameMessages(frame);

    carriedState("q=invoice&authors=%7Emrs-synth,anna");
    window.dispatchEvent(new PopStateEvent("popstate"));

    expect(seen).toContainEqual({ type: "rc-search:state", search: "q=invoice&authors=%7Emrs-synth%2Canna", generation: 1 });
  });

  it("discards a state that was on its way when going back in history", () => {
    // A message that was sent before the back click only arrives
    // afterwards. It carries the older generation and must not reset the address
    // (otherwise the address shows the new state, the frame the old one).
    homePageDom();
    const loader = start();
    loader.open("invoice");
    const frame = homeFrame();

    window.history.replaceState(null, "", "/home");
    carriedState("q=First");
    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(readCarried(window.history)).toBe("q=First");

    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "rc-search:state", search: "q=Second", push: true, generation: 0 },
        origin: window.location.origin,
        source: frame.contentWindow,
      }),
    );

    expect(readCarried(window.history), "the old message does not write").toBe("q=First");

    // A message of the current generation takes effect.
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "rc-search:state", search: "q=Third", push: true, generation: 1 },
        origin: window.location.origin,
        source: frame.contentWindow,
      }),
    );
    expect(readCarried(window.history)).toBe("q=Third");
  });

  it("puts the state back when the client replaced the entry while booting", async () => {
    // Measured 09.12.2026: Rocket.Chat's client writes its own state into the
    // entry while it boots, so the entry the loader had just equipped carries no
    // search anymore — a reload or a step back would lose it.
    homePageDom();
    carriedState("q=invoice");
    const loader = start({ fetchConfig: async () => ({ displayMode: "home" }) });
    expect(readCarried(window.history)).toBe("q=invoice");

    // The client replaces the entry's state; the address stays as it is.
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
    expect(readCarried(window.history), "the state is gone").toBe("");

    // The next DOM wave brings it back.
    document.body.appendChild(document.createElement("div"));
    await vi.waitFor(() => expect(readCarried(window.history)).toBe("q=invoice"));
    expect(loader.config.displayMode).toBe("home");
  });

  it("opens a shared link with all filters in the frame", () => {
    homePageDom();
    // An old link: the state stands in the address, is taken once and moves into
    // the history entry (2.0.0).
    window.history.replaceState(null, "", "/home?q=invoice&rooms=r1&has=file&sort=relevance");
    start({ fetchConfig: async () => ({ displayMode: "home" }) });

    expect(readCarried(window.history)).toBe("q=invoice&rooms=r1&has=file&sort=relevance");
    expect(window.location.search).toBe("");
    const src = decodeURIComponent(homeFrame()?.getAttribute("src") ?? "");
    expect(src, "the frame address carries no term").not.toContain("invoice");
    const seen = watchFrameMessages(homeFrame());
    homeFrame().dispatchEvent(new Event("load"));
    expect(seen.some((message) => (message as { search?: string }).search === "q=invoice&rooms=r1&has=file&sort=relevance")).toBe(true);
  });

  it("hands the login to the home frame", async () => {
    window.localStorage.setItem("Meteor.userId", "u1");
    window.localStorage.setItem("Meteor.loginToken", "t1");
    homePageDom();
    const loader = start();
    loader.open("invoice");
    const frame = homeFrame();
    const seen = watchFrameMessages(frame);

    frame.dispatchEvent(new Event("load"));

    // The exchange runs through the emulated client (without a network it fails
    // and the known state goes along); hence wait for the message first.
    await vi.waitFor(() => {
      expect(seen).toContainEqual({ type: "rc-search:tokens", userId: "u1", token: "t1" });
    });
  });

  it("redeems a shared link even when the anchor is only drawn later", async () => {
    // Reload of a shared link: the state was taken into the history entry, the
    // start page is however not yet drawn at first sight. The loader
    // holds on to the intention instead of dropping the link (ticket K-015).
    window.history.replaceState(null, "", "/home?q=invoice&rooms=r1&sort=relevance");
    searchDom();
    start({ fetchConfig: async () => ({ displayMode: "overlay" }) });
    // The service answered before the anchor stood in the DOM.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(document.querySelector(`[${OVERLAY_ATTR}]`), "no overlay on a link").toBeNull();

    const anchor = document.createElement("div");
    anchor.id = "rc-search-root";
    document.body.appendChild(anchor);

    await vi.waitFor(() => {
      expect(homeFrame(), "the frame stands").not.toBeNull();
    });
    expect(readCarried(window.history)).toBe("q=invoice&rooms=r1&sort=relevance");
    const seen = watchFrameMessages(homeFrame());
    homeFrame().dispatchEvent(new Event("load"));
    expect(seen.some((message) => (message as { search?: string }).search === "q=invoice&rooms=r1&sort=relevance")).toBe(true);
    expect(document.querySelector(`[${OVERLAY_ATTR}]`)).toBeNull();
  });
});

describe("Loader: home ends the search (K-032)", () => {
  /**
   * The way Rocket.Chat 8.9 takes on a click on the home entry is measured in the
   * client (client/router/index.tsx): `navigate()` writes the address
   * with pushState and then fires a PopStateEvent on window itself. The
   * test retraces this way instead of inventing a click.
   */
  function goHome(): void {
    window.history.pushState(null, "", "/home");
    window.dispatchEvent(new PopStateEvent("popstate"));
  }

  it("takes the frame out and leaves the start cards behind", async () => {
    homePageDom();
    window.history.replaceState(null, "", "/home?q=invoice");
    start();
    expect(homeFrame(), "the search stands in the main area").not.toBeNull();
    expect(document.getElementById("home-head")?.classList.contains(HIDDEN_CLASS)).toBe(true);

    goHome();

    expect(homeFrame(), "the frame is gone").toBeNull();
    expect(window.location.pathname).toBe("/home");
    expect(window.location.search, "the address carries no search parameter").toBe("");
    expect(document.getElementById("home-head")?.classList.contains(HIDDEN_CLASS), "the start cards return").toBe(false);
    expect(document.querySelector("#rc-search-root")?.hasAttribute(FILL_ATTR)).toBe(false);

    // The observer runs over the whole document; it must not put the frame
    // back in right away.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(homeFrame(), "the observer does not restore it").toBeNull();
  });

  it("brings the ended search back with back and forward", () => {
    homePageDom();
    window.history.replaceState(null, "", "/home?q=invoice");
    start();
    goHome();
    expect(homeFrame()).toBeNull();

    // Back to the entry with the search state: the loader restores the frame
    // from the history entry.
    carriedState("q=invoice");
    window.dispatchEvent(new PopStateEvent("popstate"));

    expect(homeFrame(), "the frame stands").not.toBeNull();
    expect(readCarried(window.history)).toBe("q=invoice");
  });

  it("the back-to-home arrow takes the frame out and clears the address", async () => {
    homePageDom();
    window.history.replaceState(null, "", "/home?q=invoice");
    start();
    const frame = homeFrame();
    const before = window.history.length;

    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "rc-search:close" },
        origin: window.location.origin,
        source: frame.contentWindow,
      }),
    );

    expect(homeFrame(), "the frame is gone").toBeNull();
    expect(window.location.pathname).toBe("/home");
    expect(window.location.search, "the address carries no search parameter").toBe("");
    // One step back stays reachable (the entry with the state).
    expect(window.history.length, "one history entry for the step back").toBe(before + 1);
    // Here as well the observer must not put the frame back in from the
    // remembered state.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(homeFrame(), "the observer does not restore it").toBeNull();
  });
  it("a foreign window does not end the search in the main area", () => {
    homePageDom();
    window.history.replaceState(null, "", "/home?q=invoice");
    start();

    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "rc-search:close" },
        origin: window.location.origin,
        source: window,
      }),
    );

    expect(homeFrame(), "the frame stays").not.toBeNull();
    expect(readCarried(window.history)).toBe("q=invoice");
  });

  it("a navigation to another page does not end the search in the main area", () => {
    // Only the start page without a search state closes (ticket K-032). A change into
    // a channel clears the frame only when the anchor disappears.
    homePageDom();
    window.history.replaceState(null, "", "/home?q=invoice");
    start();
    const frame = homeFrame();

    window.history.pushState(null, "", "/channel/general");
    window.dispatchEvent(new PopStateEvent("popstate"));

    expect(homeFrame(), "the frame stays until the redraw").toBe(frame);
  });

  it("the empty case leaves no state that back could restore", async () => {
    // Search without a term and without a filter: the address carries nothing that
    // describes the open state. After ending, back therefore leads to
    // /home without a search — that is what the user help says.
    homePageDom();
    window.history.replaceState(null, "", "/home");
    const loader = start();
    loader.open("");
    const frame = homeFrame();
    expect(frame, "the search stands open").not.toBeNull();
    expect(window.location.search).toBe("");

    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "rc-search:close" },
        origin: window.location.origin,
        source: frame.contentWindow,
      }),
    );

    expect(homeFrame(), "the frame is gone").toBeNull();
    expect(window.location.search, "no entry for a state that does not exist").toBe("");

    window.dispatchEvent(new PopStateEvent("popstate"));
    // The observer is debounced: only after its wave is it clear whether back
    // builds something. The assertion before it alone was a race.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(homeFrame(), "back opens nothing").toBeNull();
  });

  it("the arrow gives the focus back to the magnifier icon", () => {
    homePageDom();
    window.history.replaceState(null, "", "/home?q=invoice");
    start();
    const frame = homeFrame();
    frame.focus();
    expect(document.activeElement, "the focus stands in the frame").toBe(frame);

    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "rc-search:close" },
        origin: window.location.origin,
        source: frame.contentWindow,
      }),
    );

    expect(homeFrame()).toBeNull();
    // Without the move the focus falls back to <body>: the person loses their place
    // and has to orient themselves anew with the keyboard.
    expect(
      document.activeElement?.classList.contains("rc-search-nav"),
      "the focus stands on the magnifier icon",
    ).toBe(true);
  });
});

describe("Loader: return from a channel (K-057)", () => {
  /**
   * The way into a channel and back is the same as on the home click: the
   * client writes the address with pushState and then fires a
   * PopStateEvent itself (client/router/index.tsx, measured). The main area
   * is rebuilt in the process — the start page and with it the anchor disappear.
   */
  function goToChannel(): void {
    window.history.pushState(null, "", "/channel/general");
    window.dispatchEvent(new PopStateEvent("popstate"));
  }

  function goHome(): void {
    window.history.pushState(null, "", "/home");
    window.dispatchEvent(new PopStateEvent("popstate"));
  }

  function channelPageDom(): void {
    document.body.innerHTML = `${NAVBAR_SEARCH_DOM}<main id="main-content"><section id="page"><header id="channel-head">Channel</header></section></main>`;
  }

  /** The observer is debounced (50 ms); a DOM wave needs its time. */
  function settle(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 200));
  }

  function frameSrc(): string {
    return decodeURIComponent(homeFrame()?.getAttribute("src") ?? "");
  }

  it("a channel change and the click on home leave no empty frame", async () => {
    // The channel carries no search state in the address. Whoever remembers it as "" lets
    // the observer hang an empty frame in on the next anchor:
    // the person sees a search without hits that nobody opened.
    homePageDom();
    window.history.replaceState(null, "", "/home?q=invoice");
    start();
    expect(homeFrame(), "the search stands in the main area").not.toBeNull();

    goToChannel();
    channelPageDom();
    await settle();

    goHome();
    homePageDom();
    await settle();

    expect(homeFrame(), "the home click opens no search").toBeNull();
  });

  it("the return to an address with state loads the search again", async () => {
    homePageDom();
    window.history.replaceState(null, "", "/home?q=invoice");
    start();
    expect(homeFrame()).not.toBeNull();

    goToChannel();
    channelPageDom();
    await settle();
    goHome();
    homePageDom();
    await settle();

    // Back to the entry with the search state. The client draws the
    // start page still during the event, so the anchor already stands.
    carriedState("q=invoice");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await settle();

    expect(homeFrame(), "the frame loads the search from the entry").not.toBeNull();
    expect(readCarried(window.history)).toBe("q=invoice");
    expect(frameSrc(), "the frame address carries no term").not.toContain("invoice");
  });

  it("the return loads the search even when the anchor is only drawn afterwards", async () => {
    homePageDom();
    window.history.replaceState(null, "", "/home?q=invoice");
    start();

    goToChannel();
    channelPageDom();
    await settle();
    // No anchor here: the client draws the start page only after the event.
    goHome();

    // Here the event comes first, the anchor (Layout_Home_Body) afterwards.
    carriedState("q=invoice");
    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(document.querySelector("#rc-search-root"), "the anchor is still missing").toBeNull();
    homePageDom();
    await settle();

    expect(homeFrame(), "the waiting state is redeemed").not.toBeNull();
    expect(frameSrc()).not.toContain("invoice");
  });
});

/*
 * K-077: the entry in the administration menu leads the administration into the content
 * area of the admin page — the same frame as inside the search, no overlay.
 * Measured on 8.9 (own/reports/admin-menu-report.md): the admin page has a
 * `main` with exactly one `section`; the sidebar lies outside of `main`.
 */
const ADMIN_PAGE_DOM = `
<main id="main-content">
  <section id="admin-page"><h1 id="admin-title">Users</h1><div id="admin-body">List</div></section>
</main>
<nav aria-label="Administration"><div id="admin-list">
  <a href="/admin/info">Workspace</a>
  <a href="/admin/users">Users</a>
  <a href="/admin/settings">Settings</a>
</div></nav>`;

function adminPageDom(): void {
  document.body.innerHTML = `${NAVBAR_SEARCH_DOM}${ADMIN_PAGE_DOM}`;
}

function adminEntry(): HTMLAnchorElement | null {
  return document.querySelector<HTMLAnchorElement>(".rc-search-admin-entry");
}

function adminFrame(): HTMLIFrameElement | null {
  return document.querySelector<HTMLIFrameElement>("main iframe[data-rc-search-admin]");
}

/** Starts the loader on an admin page with a confirmed role. */
async function startAdminPage(path = "/admin/users"): Promise<LoaderHandle> {
  window.history.replaceState(null, "", path);
  const loader = start({ fetchConfig: async () => ({ displayMode: "home" }), fetchAdminRole: async () => true });
  await vi.waitFor(() => expect(adminEntry(), "the entry stands in the administration menu").not.toBeNull());
  return loader;
}

describe("Loader: administration in the content area (K-077)", () => {
  it("opens the administration in the main area instead of as an overlay above the page", async () => {
    adminPageDom();
    await startAdminPage();

    adminEntry()!.click();

    expect(document.querySelector(`[${OVERLAY_ATTR}]`), "no overlay").toBeNull();
    const frame = adminFrame();
    expect(frame, "the administration stands in the main area").not.toBeNull();
    const src = decodeURIComponent(frame!.getAttribute("src") ?? "");
    expect(src, "the same view as in the search").toContain("view=admin");
    expect(src, "loaded in the main area").toContain("embed=home");
    expect(src, "the way back belongs to the admin page").toContain("back=admin");
    // The content of the admin page gives way, the sidebar stays untouched.
    expect(document.querySelector("#admin-page")?.hasAttribute(ADMIN_HIDDEN_ATTR), "the page content gives way").toBe(true);
    expect(document.querySelector("#admin-list"), "the administration list stays").not.toBeNull();
  });

  it("writes the view into the address so that a reload shows it again", async () => {
    adminPageDom();
    const loader = await startAdminPage();

    adminEntry()!.click();
    expect(new URLSearchParams(window.location.search).get("mrs"), "the address names the view").toBe("admin");
    expect(window.location.pathname, "the admin page stays the address").toBe("/admin/users");

    // Reload: the same state, without a click from the address.
    loader.dispose();
    const global = window as unknown as GlobalWithLoader;
    delete global.__rcSearchLoaded;
    delete global.__rcSearchHandle;
    adminPageDom();
    start({ fetchConfig: async () => ({ displayMode: "home" }), fetchAdminRole: async () => true });

    await vi.waitFor(() => expect(adminFrame(), "the administration stands after the reload").not.toBeNull());
    expect(decodeURIComponent(adminFrame()!.getAttribute("src") ?? "")).toContain("view=admin");
  });

  it("carries the view under a key of its own that the client does not remove", async () => {
    // Measured 04.12.2026: Rocket.Chat's router removes `view` again when loading an
    // /admin/… address — the view therefore survived no reload. A
    // key of its own stays, and so does the hash.
    adminPageDom();
    await startAdminPage();

    adminEntry()!.click();

    const params = new URLSearchParams(window.location.search);
    expect(params.get("mrs"), "own key").toBe("admin");
    expect(params.get("view"), "not the client's key").toBeNull();
  });

  it("keeps the administration out of the address while the role answer is pending", async () => {
    // Finding of the follow-up check: after a reload the person identifier stands
    // immediately (localStorage), the administrator role only after the service's
    // answer. A DOM wave before that closed the administration restored
    // from the address and deleted `mrs` from the address.
    adminPageDom();
    window.history.replaceState(null, "", "/admin/users?mrs=admin");
    let answerRole: (value: boolean) => void = () => undefined;
    const tokens = { userId: "user-1", token: "t" };
    start({
      fetchConfig: async () => ({ displayMode: "home" }),
      fetchAdminRole: () =>
        new Promise<boolean>((resolve) => {
          answerRole = resolve;
        }),
      sessions: {
        current: () => tokens,
        expiresAt: () => undefined,
        ensure: async () => tokens,
        renew: async () => tokens,
        revoke: async () => undefined,
      },
    });

    // A wave of the observer, before the role answers.
    document.body.appendChild(document.createElement("div"));
    await new Promise((resolve) => setTimeout(resolve, 120));

    expect(adminFrame(), "without a confirmed role the frame takes over nothing").toBeNull();
    expect(new URLSearchParams(window.location.search).get("mrs"), "the address stays").toBe("admin");

    answerRole(true);
    await vi.waitFor(() => expect(adminFrame(), "with the role the administration stands").not.toBeNull());
    expect(new URLSearchParams(window.location.search).get("mrs"), "and the address stays").toBe("admin");
  });

  it("accepts no close message from a foreign origin", async () => {
    adminPageDom();
    await startAdminPage();
    adminEntry()!.click();
    const frame = adminFrame()!;

    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "rc-search:close" },
        origin: "https://foreign.example.org",
        source: frame.contentWindow,
      }),
    );

    expect(adminFrame(), "the administration stays standing").not.toBeNull();
  });

  it("accepts no close message from another frame of its own", async () => {
    adminPageDom();
    await startAdminPage();
    adminEntry()!.click();
    const frame = adminFrame()!;
    const foreign = document.createElement("iframe");
    document.body.appendChild(foreign);

    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "rc-search:close" },
        origin: window.location.origin,
        source: foreign.contentWindow,
      }),
    );

    expect(adminFrame(), "only its own frame closes").not.toBeNull();
  });

  it("creates no second history entry on the second click", async () => {
    // Finding of the cold check: without a lock every click pushes the same
    // address again, and the first "back" then does nothing.
    adminPageDom();
    await startAdminPage();
    adminEntry()!.click();
    const before = window.history.length;

    adminEntry()!.click();

    expect(adminFrame(), "the administration stands once").not.toBeNull();
    expect(window.history.length, "no second entry").toBe(before);
  });

  it("creates no history entry on closing and leaves foreign address parts standing", async () => {
    // Closing clears the address with replaceState (decision phase 2):
    // no entry per closing, and what is not ours stays standing.
    adminPageDom();
    window.history.replaceState(null, "", "/admin/users?foo=1&mrs=admin#section");
    start({ fetchConfig: async () => ({ displayMode: "home" }), fetchAdminRole: async () => true });
    await vi.waitFor(() => expect(adminFrame(), "the administration stands from the address").not.toBeNull());
    const before = window.history.length;

    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "rc-search:close" },
        origin: window.location.origin,
        source: adminFrame()!.contentWindow,
      }),
    );

    expect(window.history.length, "no new entry on closing").toBe(before);
    const params = new URLSearchParams(window.location.search);
    expect(params.get("mrs"), "the view is gone").toBeNull();
    expect(params.get("foo"), "foreign keys stay").toBe("1");
    expect(window.location.hash, "the section stays").toBe("#section");
  });

  it("names the frame in the language of the interface", async () => {
    // Finding of the cold check: the frame was called "MyRocketSearch", that is like the
    // search button — the screen reader announced the wrong area.
    adminPageDom();
    await startAdminPage();
    adminEntry()!.click();
    expect(adminFrame()?.title, "named in German").toBe("MyRocketSearch – Verwaltung");

    document.documentElement.lang = "en";
    adminPageDom();
    window.history.replaceState(null, "", "/admin/users");
    const global = window as unknown as GlobalWithLoader;
    handle?.dispose();
    delete global.__rcSearchLoaded;
    delete global.__rcSearchHandle;
    start({ fetchConfig: async () => ({ displayMode: "home" }), fetchAdminRole: async () => true });
    await vi.waitFor(() => expect(adminEntry()).not.toBeNull());
    adminEntry()!.click();
    expect(adminFrame()?.title, "named in English").toBe("MyRocketSearch – administration");
    document.documentElement.lang = "de";
  });

  it("gives the frame a way back to the admin page", async () => {
    adminPageDom();
    await startAdminPage();
    adminEntry()!.click();
    const frame = adminFrame()!;

    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "rc-search:close" },
        origin: window.location.origin,
        source: frame.contentWindow,
      }),
    );

    expect(adminFrame(), "the frame is gone").toBeNull();
    expect(document.querySelector("#admin-page")?.hasAttribute(ADMIN_HIDDEN_ATTR), "the page stands again").toBe(false);
    expect(new URLSearchParams(window.location.search).get("mrs"), "the view leaves the address").toBeNull();
    expect(window.location.pathname, "the admin page stays").toBe("/admin/users");
  });

  it("closes the administration as soon as another area is opened", async () => {
    adminPageDom();
    await startAdminPage();
    adminEntry()!.click();
    expect(adminFrame(), "the administration stands").not.toBeNull();

    window.history.replaceState(null, "", "/admin/rooms");
    window.dispatchEvent(new PopStateEvent("popstate"));

    expect(adminFrame(), "the area change takes the administration along").toBeNull();
    expect(document.querySelector("#admin-page")?.hasAttribute(ADMIN_HIDDEN_ATTR), "the new area stands").toBe(false);
  });

  it("closes the administration on an area change even without popstate", async () => {
    // Measured 04.12.2026: Rocket.Chat's administration menu changes the area with
    // `pushState` and fires NO popstate in the process. The teardown hung on the
    // event alone and did not run; the frame covered the new page (ticket K-080).
    adminPageDom();
    await startAdminPage();
    adminEntry()!.click();
    expect(adminFrame(), "the administration stands").not.toBeNull();

    window.history.pushState(null, "", "/admin/settings");
    // A DOM wave of the observer, as the client triggers it on a redraw.
    document.body.appendChild(document.createElement("div"));

    await vi.waitFor(() => expect(adminFrame(), "the change takes the administration along").toBeNull());
    expect(document.querySelector("#admin-page")?.hasAttribute(ADMIN_HIDDEN_ATTR), "the page content stands").toBe(false);
    expect(new URLSearchParams(window.location.search).get("mrs"), "no mrs trace").toBeNull();
    expect(window.location.pathname, "the new page stays the address").toBe("/admin/settings");
  });

  it("takes mrs=admin back from the newly opened page", async () => {
    // The case the ticket had suspected (the client keeps the search parameters):
    // the view belongs to the page on which it was opened — the new page
    // does not carry it, and its address stays honest.
    adminPageDom();
    await startAdminPage();
    adminEntry()!.click();

    window.history.pushState(null, "", "/admin/settings?mrs=admin");
    document.body.appendChild(document.createElement("div"));

    await vi.waitFor(() => expect(adminFrame(), "the administration goes along").toBeNull());
    expect(new URLSearchParams(window.location.search).get("mrs"), "the new address stays honest").toBeNull();
    expect(window.location.pathname, "and names the new page").toBe("/admin/settings");
  });

  it("a back after the area change leads back into the view", async () => {
    // K-077 behaviour that the ticket lists as "unchanged" and that the cold
    // check found untested: the click creates a history entry, the
    // area change closes the view — back lands on that entry and
    // restores it.
    adminPageDom();
    await startAdminPage();
    adminEntry()!.click();

    window.history.pushState(null, "", "/admin/settings");
    document.body.appendChild(document.createElement("div"));
    await vi.waitFor(() => expect(adminFrame(), "the change takes the view along").toBeNull());

    window.history.back();

    await vi.waitFor(() => expect(adminFrame(), "back restores the view").not.toBeNull());
    expect(new URLSearchParams(window.location.search).get("mrs"), "the address carries it again").toBe("admin");
    expect(window.location.pathname, "on the page on which it was opened").toBe("/admin/users");
  });

  it("brings the focus into the standing view on the second click", async () => {
    // Finding of the cold check: the comment promised "it only takes the focus",
    // but the early exit left the mark standing that only the (long since
    // run) load handler consumes.
    adminPageDom();
    await startAdminPage();
    adminEntry()!.click();
    const frame = adminFrame()!;
    (document.activeElement as HTMLElement | null)?.blur();

    adminEntry()!.click();

    expect(document.activeElement, "the second click brings the view to the front").toBe(frame);
  });

  it("marks the menu entry as active as long as the view stands", async () => {
    adminPageDom();
    await startAdminPage();
    expect(adminEntry()!.getAttribute("aria-current"), "not active before opening").toBeNull();

    adminEntry()!.click();
    expect(adminEntry()!.getAttribute("aria-current"), "the view stands on this page").toBe("page");
    expect(adminEntry()!.classList.contains(ADMIN_ENTRY_ACTIVE_CLASS), "in the style of the bar").toBe(true);

    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "rc-search:close" },
        origin: window.location.origin,
        source: adminFrame()!.contentWindow,
      }),
    );

    expect(adminFrame(), "the view is gone").toBeNull();
    expect(adminEntry()!.getAttribute("aria-current"), "the mark is taken back").toBeNull();
    expect(adminEntry()!.classList.contains(ADMIN_ENTRY_ACTIVE_CLASS), "the class as well").toBe(false);
  });

  it("renews the active mark when the client redraws the bar", async () => {
    adminPageDom();
    await startAdminPage();
    adminEntry()!.click();

    // The client redraws on a rebuild: the entry is gone and is
    // replaced — the mark must come along.
    adminPageDom();
    document.body.appendChild(document.createElement("div"));

    await vi.waitFor(() => expect(adminEntry()!.getAttribute("aria-current"), "the mark stands again").toBe("page"));
    expect(adminEntry()!.classList.contains(ADMIN_ENTRY_ACTIVE_CLASS), "with the class").toBe(true);
  });

  it("does not let a second click bend the remembered path", async () => {
    // Finding of the follow-up check: `openAdminView` wrote the path BEFORE its
    // return for the second click. If the click landed between the client's pushState
    // and the debounced wave, the remembered path vouched for the new
    // page — and the old frame stayed above it (K-080).
    adminPageDom();
    await startAdminPage();
    adminEntry()!.click();

    window.history.pushState(null, "", "/admin/settings?mrs=admin");
    adminEntry()!.click();
    document.body.appendChild(document.createElement("div"));

    await vi.waitFor(() => expect(adminFrame(), "the view belongs to the old page").toBeNull());
    expect(new URLSearchParams(window.location.search).get("mrs"), "no trace on the new one").toBeNull();
  });

  it("leaves clicks with a modifier key to the browser (new tab)", async () => {
    adminPageDom();
    await startAdminPage();

    const event = new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true });
    adminEntry()!.dispatchEvent(event);

    expect(event.defaultPrevented, "the browser keeps the click").toBe(false);
    expect(adminFrame(), "no frame in the main area").toBeNull();
  });

  it("stays without consequence on a page without an administration menu", async () => {
    // A link with ?view=admin on a chat page is no order: there is no
    // administration content there, and an overlay no longer comes into being (K-077).
    document.body.innerHTML = `${NAVBAR_SEARCH_DOM}<main id="main-content"><section id="chat-page">Chat</section></main>`;
    window.history.replaceState(null, "", "/channel/general?view=admin");
    start({ fetchConfig: async () => ({ displayMode: "home" }), fetchAdminRole: async () => true });

    await vi.waitFor(() => expect(document.querySelector(".rc-search-nav")).not.toBeNull());
    expect(adminFrame(), "no frame").toBeNull();
    expect(document.querySelector(`[${OVERLAY_ATTR}]`), "no overlay").toBeNull();
    expect(document.querySelector("#chat-page")?.hasAttribute(ADMIN_HIDDEN_ATTR), "the chat stays standing").toBe(false);
  });
});
