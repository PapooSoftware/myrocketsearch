// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German entry label 'MyRocketSearch – Verwaltung öffnen' as data.

/**
 * The "MyRocketSearch" entry in Rocket.Chat's administration menu (ticket K-019).
 *
 * The template is the measured structure from Rocket.Chat 8.9 (own/reports/admin-menu-report.md):
 * a `nav` whose anchors point at `/admin/…`, and one
 * `a.rcx-sidebar-item.rcx-sidebar-item--level-1` per entry, with icon and caption.
 * What is checked is what the loader alone decides: exactly one entry, in the style
 * of its neighbours, only for the administrator role, and none left after teardown.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ADMIN_ENTRY_CLASS,
  ADMIN_ENTRY_HREF,
  adminMenuList,
  ensureAdminEntry,
  removeAdminEntries,
} from "../../web/loader/admin-menu.ts";
import {
  ADMIN_FRAME_ATTR,
  ADMIN_HIDDEN_ATTR,
  startLoader,
  type LoaderHandle,
} from "../../web/loader/index.ts";

interface GlobalWithLoader {
  __rcSearchLoaded?: boolean;
  __rcSearchHandle?: LoaderHandle;
}

let handle: LoaderHandle | undefined;

function item(path: string, label: string, icon: string, selected = false): string {
  return (
    `<a class="rcx-box rcx-box--full rcx-sidebar-item rcx-sidebar-item--level-1${selected ? " rcx-sidebar-item--selected" : ""}"` +
    `${selected ? ' aria-current="page"' : ""} href="${path}">` +
    '<div class="rcx-box rcx-box--full rcx-css-god1vc">' +
    // Rocket.Chat writes the glyph of the icon font into the element
    // (U+E020 = "customize", measured 03.12.2026).
    `<i aria-hidden="true" class="rcx-box rcx-box--full rcx-icon--name-${icon} rcx-icon rcx-css-x1yh8f">\ue020</i>` +
    `<div class="rcx-box rcx-box--full rcx-css-la04kf">${label}</div>` +
    "</div></a>"
  );
}

/** The measured layout: a sidebar with 21 areas, cut down to four here. */
const ADMIN_LIST_DOM =
  '<nav class="rcx-box rcx-box--full rcx-sidebar" aria-label="Administration">' +
  '<div class="rcx-box rcx-box--full rcx-css-1pd039f"><div class="rcx-box rcx-box--full rcx-css-6dd0pb">' +
  item("/admin/info", "Workspace", "info-circled", true) +
  item("/admin/users", "Users", "members") +
  item("/admin/rooms", "Rooms", "hash") +
  item("/admin/settings", "Settings", "customize") +
  // The client may append something below the list (footer, separator).
  '<div class="rcx-box rcx-css-footer">As of 8.9</div>' +
  "</div></div></nav>";

/** The same header area as in the other loader tests. */
const NAVBAR_DOM =
  '<nav aria-label="header">' +
  '<div role="group" aria-label="Pages and actions"><button class="rcx-button" aria-label="Home"></button></div>' +
  "</nav>";

function pageWith(adminListDom: string): void {
  document.body.innerHTML = NAVBAR_DOM + adminListDom;
}

function entries(): HTMLAnchorElement[] {
  return [...document.querySelectorAll<HTMLAnchorElement>(`.${ADMIN_ENTRY_CLASS}`)];
}

function list(): HTMLElement | null {
  return document.querySelector<HTMLElement>(".rcx-box.rcx-css-6dd0pb");
}

function start(overrides: Partial<Parameters<typeof startLoader>[0]> = {}): LoaderHandle {
  handle = startLoader({
    doc: document,
    win: window,
    basePath: "/rc-search",
    fetchConfig: async () => ({ displayMode: "overlay" }),
    reportAnchor: () => undefined,
    ...overrides,
  });
  return handle;
}

/** Waits for the role request without needing a real network. */
async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  document.body.innerHTML = "";
  document.documentElement.lang = "de";
  window.history.replaceState(null, "", "/");
  const global = window as unknown as GlobalWithLoader;
  delete global.__rcSearchLoaded;
  delete global.__rcSearchHandle;
});

afterEach(() => {
  vi.useRealTimers();
  handle?.dispose();
  handle = undefined;
});

describe("Administration entry: finding the place", () => {
  it("recognises the list of administration areas by the shared parent of the /admin anchors", () => {
    pageWith(ADMIN_LIST_DOM);
    const found = adminMenuList(document);
    expect(found, "the list is there").not.toBeUndefined();
    expect(found?.querySelectorAll("a[href^='/admin/']").length, "all areas lie inside it").toBe(4);
  });

  it("takes no page without an administration list", () => {
    document.body.innerHTML = '<nav aria-label="header"><a href="/home">Home</a></nav>';
    expect(adminMenuList(document), "no menu, no place").toBeUndefined();
  });

  it("does not count a single administration link as a list", () => {
    document.body.innerHTML = '<main><a href="/admin/info">Skip to main content</a></main>';
    expect(adminMenuList(document), "a stray link is not a sidebar").toBeUndefined();
  });

  it("takes no list in the main area", () => {
    // Measured: the administration sidebar lies outside of `main` (parents:
    // div, body, html), a table of contents with administration links inside it.
    document.body.innerHTML =
      '<main><nav class="related">' +
      '<a href="/admin/info">A</a><a href="/admin/users">B</a><a href="/admin/rooms">C</a>' +
      "</nav></main>";
    expect(adminMenuList(document), "content is not administration").toBeUndefined();
  });

  it("chooses the administration list even when the main area carries more links", () => {
    pageWith(
      '<main><nav class="related">' +
        '<a href="/admin/a">A</a><a href="/admin/b">B</a><a href="/admin/c">C</a>' +
        '<a href="/admin/d">D</a><a href="/admin/e">E</a>' +
        "</nav></main>" +
        ADMIN_LIST_DOM,
    );
    const found = adminMenuList(document);
    expect(found?.querySelectorAll("a[href^='/admin/']").length, "the administration list, not the content").toBe(4);
  });
});

describe("Administration entry: placing and tearing down", () => {
  it("places exactly one entry at the end of the list, in the style of its neighbours", () => {
    pageWith(ADMIN_LIST_DOM);
    const entry = ensureAdminEntry(document);
    expect(entry, "the entry comes into being").not.toBeUndefined();
    expect(entries(), "exactly one entry").toHaveLength(1);
    expect(entry?.getAttribute("href"), "leads to the administration in the main area").toBe(ADMIN_ENTRY_HREF);
    expect(entry?.textContent?.trim(), "carries the name").toBe("MyRocketSearch");
    expect(entry?.className, "looks like an entry of the bar").toContain("rcx-sidebar-item--level-1");
    expect(list()?.lastElementChild, "stands at the end of the list").toBe(entry);
    expect(entry?.getAttribute("aria-current"), "is not marked as the current area").toBeNull();
    const icon = entry?.querySelector("i");
    expect(icon?.querySelector("svg"), "carries its own magnifier drawing").not.toBeNull();
    expect(
      icon?.textContent,
      "does not take over the neighbour's glyph (it would draw the wrong icon)",
    ).toBe("");
    expect(entry?.textContent, "the caption is plain text").toBe("MyRocketSearch");
  });

  it("places no second entry on a repeated call", () => {
    pageWith(ADMIN_LIST_DOM);
    ensureAdminEntry(document);
    ensureAdminEntry(document);
    ensureAdminEntry(document);
    expect(entries(), "stays at exactly one entry").toHaveLength(1);
  });

  it("places the entry again after a rebuild of the list, still exactly once", () => {
    pageWith(ADMIN_LIST_DOM);
    ensureAdminEntry(document);
    // Rocket.Chat redraws the bar: the loader's node is gone.
    document.body.innerHTML = NAVBAR_DOM + ADMIN_LIST_DOM;
    expect(entries(), "after the rebuild the entry is gone").toHaveLength(0);
    ensureAdminEntry(document);
    expect(entries(), "and is replaced exactly once").toHaveLength(1);
  });

  it("cleans up duplicate entries when a rebuild left a second one behind", () => {
    pageWith(ADMIN_LIST_DOM);
    ensureAdminEntry(document);
    const list_ = list() as HTMLElement;
    list_.appendChild(entries()[0]!.cloneNode(true));
    expect(entries(), "the second entry is there").toHaveLength(2);
    ensureAdminEntry(document);
    expect(entries(), "exactly one stays").toHaveLength(1);
  });

  it("removes duplicate entries in a second list as well", () => {
    pageWith(ADMIN_LIST_DOM);
    ensureAdminEntry(document);
    // A second state from an earlier rebuild: the same entry in a second list
    // that the client draws for a short while.
    const stray = (entries()[0] as HTMLAnchorElement).cloneNode(true) as HTMLAnchorElement;
    const secondList = document.createElement("div");
    secondList.appendChild(stray);
    document.body.appendChild(secondList);
    expect(entries(), "two entries in the document").toHaveLength(2);
    ensureAdminEntry(document);
    expect(entries(), "exactly one stays").toHaveLength(1);
  });

  it("takes over neither identifiers nor measuring attributes of the neighbour", () => {
    pageWith(
      ADMIN_LIST_DOM.replace(
        'href="/admin/settings"',
        'id="rc-settings-item" data-qa="settings-item" data-cy="settings" tabindex="-1" href="/admin/settings"',
      ),
    );
    const entry = ensureAdminEntry(document);
    expect(entry, "the entry comes into being").not.toBeUndefined();
    expect(entry?.getAttribute("id"), "no duplicate identifier").toBeNull();
    const carried = [...(entry?.attributes ?? [])]
      .map((attribute) => attribute.name)
      .filter((name) => name.startsWith("data-") || name === "tabindex");
    expect(carried, "no measuring attributes and no table position of the neighbour").toEqual([]);
    expect(document.querySelectorAll("#rc-settings-item").length, "the identifier stays once").toBe(1);
  });

  it("captions the entry even with unexpected nesting", () => {
    // One level shallower than measured: the caption lies in a span.
    // The entry must then not carry the neighbour's name onwards.
    pageWith(
      ADMIN_LIST_DOM.replace(
        '<div class="rcx-box rcx-box--full rcx-css-la04kf">Settings</div>',
        '<span class="rcx-caption">Settings</span>',
      ),
    );
    const entry = ensureAdminEntry(document);
    expect(entry, "the entry comes into being").not.toBeUndefined();
    expect(entry?.textContent, "its own name, not the neighbour's").toBe("MyRocketSearch");
    expect(entry?.querySelector("svg"), "with its own drawing").not.toBeNull();
    expect(entry?.getAttribute("aria-label"), "spoken name and visible text agree").toBe(
      "MyRocketSearch – Verwaltung öffnen",
    );
  });

  it("removes the entry again", () => {
    pageWith(ADMIN_LIST_DOM);
    ensureAdminEntry(document);
    removeAdminEntries(document);
    expect(entries(), "no entry left").toHaveLength(0);
    expect(document.querySelectorAll("a[href^='/admin/']").length, "the other areas stay").toBe(4);
  });

  it("captions the entry in the language of the interface", () => {
    pageWith(ADMIN_LIST_DOM);
    document.documentElement.lang = "de";
    const german = ensureAdminEntry(document);
    expect(german?.getAttribute("title"), "German hint").toBe("MyRocketSearch – Verwaltung öffnen");
    expect(german?.getAttribute("aria-label"), "German name for the screen reader").toBe(
      "MyRocketSearch – Verwaltung öffnen",
    );
    document.documentElement.lang = "en";
    const english = ensureAdminEntry(document);
    expect(english?.getAttribute("title"), "English hint").toBe("MyRocketSearch – open administration");
  });

  it("follows the language from the configuration, not that of the host document (K-030)", () => {
    pageWith(ADMIN_LIST_DOM);
    document.documentElement.lang = "de";
    const english = ensureAdminEntry(document, "en");
    expect(english?.getAttribute("title"), "configuration wins").toBe("MyRocketSearch – open administration");
    const german = ensureAdminEntry(document, "de");
    expect(german?.getAttribute("title"), "back to German").toBe("MyRocketSearch – Verwaltung öffnen");
  });
});

describe("Administration entry: only for the administrator role", () => {
  it("places the entry when the service confirms the role", async () => {
    pageWith(ADMIN_LIST_DOM);
    start({ fetchAdminRole: async () => true, sessions: fakeSession("user-1") });
    await settle();
    expect(entries(), "the administration is visible").toHaveLength(1);
  });

  it("places no entry without the administrator role", async () => {
    pageWith(ADMIN_LIST_DOM);
    start({ fetchAdminRole: async () => false, sessions: fakeSession("user-2") });
    await settle();
    expect(entries(), "no entry for normal accounts").toHaveLength(0);
  });

  it("places no entry when the role request fails", async () => {
    pageWith(ADMIN_LIST_DOM);
    start({
      fetchAdminRole: async () => {
        throw new Error("service not reachable");
      },
      sessions: fakeSession("user-3"),
    });
    await settle();
    expect(entries(), "in doubt no entry").toHaveLength(0);
  });

  it("asks for the role once, not on every DOM wave", async () => {
    pageWith(ADMIN_LIST_DOM);
    let asked = 0;
    start({
      fetchAdminRole: async () => {
        asked += 1;
        return true;
      },
      sessions: fakeSession("user-4"),
    });
    await settle();
    // Two rebuilds of the client, one wave of the observer in between.
    for (let round = 0; round < 2; round += 1) {
      document.body.appendChild(document.createElement("div"));
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    expect(asked, "one request per login").toBe(1);
    expect(entries(), "the entry stays exactly once").toHaveLength(1);
  });

  it("takes the entry away again on teardown", async () => {
    pageWith(ADMIN_LIST_DOM);
    const started = start({ fetchAdminRole: async () => true, sessions: fakeSession("user-5") });
    await settle();
    expect(entries(), "stands").toHaveLength(1);
    started.dispose();
    handle = undefined;
    expect(entries(), "and is gone after the teardown").toHaveLength(0);
  });

  it("takes the entry away when another person is logged in in the same tab", async () => {
    pageWith(ADMIN_LIST_DOM);
    const sessions = fakeSession("user-6");
    start({ fetchAdminRole: async () => sessions.current().userId === "user-6", sessions });
    await settle();
    expect(entries(), "the administrator sees the administration").toHaveLength(1);
    sessions.switchTo("user-7");
    document.body.appendChild(document.createElement("div"));
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(entries(), "the next person is no administrator, the entry goes").toHaveLength(0);
  });
});

describe("Administration entry: the click opens the administration in the content area (K-077)", () => {
  /*
   * Carsten, 04.12.2026: the click opened an overlay above the administration page.
   * It now shows the administration in the content area — just as inside the search:
   * the same frame, an address of its own for a reload, and Rocket.Chat's
   * frame (sidebar, header) stays. The link keeps its target: a click
   * with a modifier key and a new tab go to the administration in the main area.
   */
  function pageWithMain(): void {
    window.history.replaceState(null, "", "/admin/users");
    renderMain();
  }

  /**
   * Redraws the page without touching the address. The client redraws
   * its bar on every rebuild; that is no navigation, and the address
   * keeps what it carries (ticket K-080).
   */
  function renderMain(): void {
    pageWith(
      ADMIN_LIST_DOM + '<main id="main-content"><section id="admin-page"><h1>Users</h1></section></main>',
    );
  }

  function adminFrame(): HTMLIFrameElement | null {
    return document.querySelector<HTMLIFrameElement>(`main iframe[${ADMIN_FRAME_ATTR}]`);
  }

  function pageHidden(): boolean {
    return document.querySelector("#admin-page")?.hasAttribute(ADMIN_HIDDEN_ATTR) ?? false;
  }

  function closeFromFrame(): void {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "rc-search:close" },
        origin: window.location.origin,
        source: adminFrame()?.contentWindow ?? null,
      }),
    );
  }

  async function clickEntry(): Promise<MouseEvent> {
    const entry = entries()[0];
    expect(entry, "the entry stands").toBeDefined();
    // In a browser a click puts the focus on the link; jsdom does not do that
    // for a dispatched event. The focus is the precondition here
    // for the return after closing.
    entry!.focus();
    const event = new MouseEvent("click", { bubbles: true, cancelable: true });
    entry!.dispatchEvent(event);
    await settle();
    return event;
  }

  it("shows the administration in the content area without leaving the admin area", async () => {
    pageWithMain();
    const navigations: string[] = [];
    start({
      fetchAdminRole: async () => true,
      sessions: fakeSession("user-8"),
      navigate: (url) => navigations.push(url),
    });
    await settle();
    const event = await clickEntry();

    expect(event.defaultPrevented, "the client router does not take the click").toBe(true);
    expect(navigations, "no address change via the client").toEqual([]);
    expect(document.querySelector("[data-rc-search-overlay]"), "no overlay").toBeNull();
    expect(adminFrame(), "the administration stands in the content area").not.toBeNull();
    const src = adminFrame()?.getAttribute("src") ?? "";
    expect(src, "shows the administration view").toContain("view=admin");
    expect(src, "loaded in the main area").toContain("embed=home");
    expect(src, "with its own way back").toContain("back=admin");
    expect(window.location.pathname, "the administration page stays the address").toBe("/admin/users");
    expect(new URLSearchParams(window.location.search).get("mrs"), "the view is in the address").toBe("admin");
    expect(pageHidden(), "the page content gives way").toBe(true);
    expect(entries(), "the entry stays in the administration list").toHaveLength(1);
    expect(document.querySelectorAll("a[href^='/admin/']").length, "the other areas stay").toBe(4);
  });

  it("leaves the link standing as a fallback: target of the administration in the main area", async () => {
    pageWithMain();
    start({ fetchAdminRole: async () => true, sessions: fakeSession("user-8") });
    await settle();
    // For a new tab and the address /home?view=admin the link must keep a
    // real target — the loader only intercepts the plain click.
    expect(entries()[0]?.getAttribute("href"), "a shared link stays the fallback").toBe(ADMIN_ENTRY_HREF);
  });

  it("leaves a click with a modifier key to the browser", async () => {
    pageWithMain();
    start({ fetchAdminRole: async () => true, sessions: fakeSession("user-8") });
    await settle();
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }]) {
      const entry = entries()[0]!;
      const event = new MouseEvent("click", { bubbles: true, cancelable: true, ...modifier });
      entry.dispatchEvent(event);
      expect(event.defaultPrevented, `${Object.keys(modifier)[0]}: the browser follows the link`).toBe(false);
    }
    expect(adminFrame(), "no frame from a click for a new tab").toBeNull();
  });

  it("leaves the middle click and the right button alone as well", async () => {
    pageWithMain();
    start({ fetchAdminRole: async () => true, sessions: fakeSession("user-8") });
    await settle();
    // Middle click and right button open no frame with the administration; the
    // link stays the target in the browser menu and in a new tab.
    for (const button of [1, 2]) {
      const event = new MouseEvent("click", { bubbles: true, cancelable: true, button });
      entries()[0]!.dispatchEvent(event);
      expect(event.defaultPrevented, `button ${button}: the browser decides`).toBe(false);
    }
    expect(adminFrame(), "no frame from these buttons").toBeNull();
  });

  it("closes with the frame's message, gives the focus back and leaves the page standing", async () => {
    pageWithMain();
    start({ fetchAdminRole: async () => true, sessions: fakeSession("user-8") });
    await settle();
    await clickEntry();
    // In operation the focus stands in the frame; without the return it would stay here.
    adminFrame()?.focus();
    expect(document.activeElement, "the focus stands in the frame").toBe(adminFrame());

    closeFromFrame();

    expect(adminFrame(), "the frame is gone").toBeNull();
    expect(pageHidden(), "the page content stands again").toBe(false);
    expect(new URLSearchParams(window.location.search).get("mrs"), "the view leaves the address").toBeNull();
    expect(document.activeElement, "the focus stands on the entry again").toBe(entries()[0]);
    expect(document.querySelectorAll("a[href^='/admin/']").length, "the admin area is unchanged").toBe(4);
  });

  it("brings the focus into the frame on opening", async () => {
    pageWithMain();
    start({ fetchAdminRole: async () => true, sessions: fakeSession("user-8") });
    await settle();
    await clickEntry();

    // jsdom loads no frame; the load event is dispatched as the browser
    // would do it.
    adminFrame()!.dispatchEvent(new Event("load"));

    expect(document.activeElement, "the focus stands in the frame").toBe(adminFrame());
  });

  /*
   * The frame belongs to the person who opened it. If another person logs in in
   * the same tab, the entry disappears — the administration with the previous
   * person's settings must not keep running usable.
   */
  it("closes on a change of person in the same tab", async () => {
    pageWithMain();
    const sessions = fakeSession("user-8");
    start({ fetchAdminRole: async () => sessions.current().userId === "user-8", sessions });
    await settle();
    await clickEntry();
    expect(adminFrame(), "the administration stands").not.toBeNull();

    sessions.switchTo("user-9");
    document.body.appendChild(document.createElement("div"));
    await new Promise((resolve) => setTimeout(resolve, 120));

    expect(adminFrame(), "the administration belongs to the previous person").toBeNull();
  });

  /*
   * The person can go on in the sidebar. If they change the area,
   * the frame no longer explains anything — it goes along, and the address
   * no longer carries the view.
   */
  it("closes when the person changes the area", async () => {
    pageWithMain();
    start({ fetchAdminRole: async () => true, sessions: fakeSession("user-8") });
    await settle();
    await clickEntry();
    expect(adminFrame(), "the administration stands").not.toBeNull();

    // Rocket.Chat writes every navigation into the address and fires a
    // popstate afterwards (measured, own/reports/compat/8.9.md).
    window.history.replaceState(null, "", "/admin/rooms");
    window.dispatchEvent(new PopStateEvent("popstate", { state: null }));

    expect(adminFrame(), "the frame does not stay above another page").toBeNull();
    expect(pageHidden(), "the new area stands").toBe(false);
  });

  /*
   * Rocket.Chat redraws its administration sidebar on every change of the
   * area (own/reports/admin-menu-report.md, "redraw"). The node remembered at
   * opening then no longer hangs in the document; the focus must
   * resolve the entry anew — otherwise the keyboard falls back to <body>.
   */
  it("gives the focus back even after a redraw of the bar", async () => {
    pageWithMain();
    start({ fetchAdminRole: async () => true, sessions: fakeSession("user-8") });
    await settle();
    await clickEntry();
    adminFrame()?.focus();

    renderMain();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(entries(), "the entry stands again after the redraw").toHaveLength(1);
    expect(adminFrame(), "the administration stands again after the redraw").not.toBeNull();

    closeFromFrame();

    expect(adminFrame(), "the frame is gone").toBeNull();
    expect(document.activeElement, "the focus stands on the new entry").toBe(entries()[0]);
  });
});

describe("Administration entry: the role is only asked where the entry can stand", () => {
  it("does not ask on a page without an administration list", async () => {
    document.body.innerHTML = NAVBAR_DOM + '<main><a href="/home">Home</a></main>';
    let asked = 0;
    start({
      fetchAdminRole: async () => {
        asked += 1;
        return true;
      },
      sessions: fakeSession("user-9"),
    });
    await settle();
    expect(asked, "no network call without cause").toBe(0);
    expect(entries(), "and no entry").toHaveLength(0);
  });

  it("asks again later after a failed attempt", async () => {
    vi.useFakeTimers();
    try {
      pageWith(ADMIN_LIST_DOM);
      let asked = 0;
      start({
        fetchAdminRole: async () => {
          asked += 1;
          if (asked === 1) throw new Error("service not reachable");
          return true;
        },
        sessions: fakeSession("user-10"),
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(asked, "the first attempt").toBe(1);
      expect(entries(), "an error is no role: no entry").toHaveLength(0);

      // After the waiting time and a rebuild of the client it asks again.
      await vi.advanceTimersByTimeAsync(61_000);
      document.body.appendChild(document.createElement("div"));
      await vi.advanceTimersByTimeAsync(500);
      expect(asked, "the second attempt").toBe(2);
      expect(entries(), "now the entry stands").toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

/** Small stand-in for the session client; the role comes from fetchAdminRole. */
function fakeSession(userId: string | undefined): {
  current(): { userId?: string; token?: string };
  expiresAt(): number | undefined;
  ensure(): Promise<{ userId?: string; token?: string }>;
  renew(): Promise<{ userId?: string; token?: string }>;
  revoke(): Promise<void>;
  switchTo(next: string | undefined): void;
} {
  let currentUserId = userId;
  const tokens = (): { userId?: string; token?: string } =>
    currentUserId === undefined ? {} : { userId: currentUserId, token: "token" };
  return {
    current: tokens,
    expiresAt: () => undefined,
    ensure: async () => tokens(),
    renew: async () => tokens(),
    revoke: async () => undefined,
    switchTo(next) {
      currentUserId = next;
    },
  };
}
