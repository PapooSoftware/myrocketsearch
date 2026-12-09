// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Loader for the Rocket.Chat interface (plan section 4, task 5.1).
 *
 * The loader is deliberately thin: it hangs a button onto the search field in
 * the header, decides the display mode and opens the results page. Everything
 * substantive — access check, search, filters — stays server-side.
 *
 * It does NOT call Rocket.Chat. A call of `/api/v1/me` per request would
 * consume the throttling budget of 10 calls per endpoint and minute
 * (own/reports/compat/8.9.md); the login the loader reads from the localStorage and
 * passes it on only to its own service. Configuration it fetches from
 * `/api/client/config` — a request to its own service, not to
 * Rocket.Chat.
 */

import { createSessionClient, type SessionClient, type Tokens } from "./session.ts";
import {
  ADMIN_ENTRY_CLASS,
  adminMenuList,
  adminViewLabel,
  ensureAdminEntry,
  markAdminEntryActive,
  removeAdminEntries,
} from "./admin-menu.ts";
import { ADMIN_PAGE_VIEW_KEY, ADMIN_PAGE_VIEW_VALUE, addressNamesAdminView, showsAdminView } from "./admin-view.ts";
import { giveHandoff, legacySearch, readCarried, stripContent, takeHandoff, writeCarried } from "../history-state.ts";
import { searchGlyph } from "./glyph.ts";
import { NAV_BUTTON_LABEL_DE } from "./labels.de.ts";

export type DisplayMode = "home" | "overlay" | "standalone";
export type EnterBehavior = "button" | "takeover" | "ctrl";

export interface LoaderConfig {
  displayMode: DisplayMode;
  enterBehavior: EnterBehavior;
  shortcut: string;
  /** Language of the interface, resolved by the service (ticket K-030). */
  language?: string;
}

const DEFAULT_CONFIG: LoaderConfig = { displayMode: "home", enterBehavior: "button", shortcut: "Strg+Umschalt+F" };

/** Class name of the additional button; the tests find it by it. */
/** The magnifier icon in the navigation bar (ticket K-020). */
export const NAV_BUTTON_CLASS = "rc-search-nav";
/** Mark on elements that the loader hides from the header. */
export const HEADER_HIDDEN_ATTR = "data-rc-search-hidden";
/** Class of the container that the loader prepares for a row. */
/** Class of the floating button when the anchor is missing. */
export const FLOATING_CLASS = "rc-search-floating";
/** Attribute on the overlay frame. */
export const OVERLAY_ATTR = "data-rc-search-overlay";
/** Attribute on the frame in the main area of the home page. */
export const HOME_FRAME_ATTR = "data-rc-search-home";
/**
 * Attribute with which the loader marks the way from the anchor to the page. The
 * value names the role in the way: anchor, body (parent of the anchor), card
 * (card of the home page) or chain (all remaining links up to the section).
 */
export const FILL_ATTR = "data-rc-search-fill";
/**
 * Attribute on the frame of the administration in the content area of an administration page
 * (ticket K-077). The frame takes the place of the page content; the
 * client's sidebar lies outside of `main` and stays in place.
 */
export const ADMIN_FRAME_ATTR = "data-rc-search-admin";
/** Class of the host in which the frame stands in the content area. */
export const ADMIN_HOST_CLASS = "rc-search-admin-host";
/**
 * Mark on the children of `main` that the frame of the administration displaces
 * (ticket K-077). An own mark instead of the class of the home fill: the
 * two ways do not clear each other away.
 */
export const ADMIN_HIDDEN_ATTR = "data-rc-search-admin-hidden";
/** The view that the entry in the administration menu opens. */
export const ADMIN_VIEW_SEARCH = "view=admin";
/** The key of the view on an administration page — named in admin-view.ts. */
export { ADMIN_PAGE_VIEW_KEY, ADMIN_PAGE_VIEW_VALUE };
/**
 * Class of the home page parts that give way to the search. The content of an
 * administration page gives way to it as well (ticket K-077); the marks the loader sets per
 * view itself and takes them back on closing.
 */
export const HIDDEN_CLASS = "rc-search-home-hidden";

const SEARCH_SELECTOR = '[role="search"] input';
const HOME_ANCHOR = "#rc-search-root";
/**
 * Notes an intent that survives a navigation: the click on the icon
 * leads to /home, and there the loader loads anew. Without this mark the
 * intent would be forgotten after the jump (measured 03.12.2026).
 */
const OPEN_FLAG = "rcs:open-home";
/**
 * After a jump to the start page, how long a second trigger counts as "the jump
 * did not stay" and opens the overlay instead of jumping again.
 */
const HOME_JUMP_GUARD_MS = 10_000;
const BUTTON_LABEL = "MyRocketSearch";
/**
 * The keys that the address of the Rocket.Chat page shares with the frame.
 * `view` belongs to them: the "administration" view in the frame must survive a reload of the
 * page (orchestrator, 02.12.2026). The content keys are only read here for old
 * links — they never stand in an address this loader writes (2.0.0).
 */
export const ADDRESS_KEYS = ["q", "rooms", "authors", "after", "before", "has", "threads", "sort", "view"] as const;
/**
 * The keys of the search state that may still stand in the address of the
 * Rocket.Chat page: they name the view, not what is looked for.
 */
const KEPT_ADDRESS_KEYS = ["view"] as const;

/** Tab-lokale Kopie des Suchzustands (siehe backedUpSearch). */
const BACKUP_KEY = "rcs:last";
/**
 * How long the configuration is waited for — on the click and on the exchange of the
 * session token, before the existing state applies.
 */
export const CONFIG_WAIT_MS = 2_000;
/**
 * Wait time after a failed role query (ticket K-019). It is not a
 * role, but a missing answer; a rebuild of the client asks again afterwards.
 */
const ADMIN_ROLE_RETRY_MS = 60_000;
/** Limits for the renewal of the own token (see renewalDelayMs). */
const RENEW_MIN_WAIT_MS = 15_000;
const RENEW_MAX_WAIT_MS = 300_000;

/**
 * When the own token is renewed: after half the lifetime, limited to
 * the two limits. The deadline hangs on `auth.sessionSeconds`; a fixed cadence
 * would break as soon as an installation lowers the validity (re-check 02.12.2026).
 */
export function renewalDelayMs(ttlMs: number): number {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) return RENEW_MAX_WAIT_MS;
  return Math.min(RENEW_MAX_WAIT_MS, Math.max(RENEW_MIN_WAIT_MS, Math.floor(ttlMs / 2)));
}
/**
 * How long a click in mode home waits for the anchor before it becomes visible
 * as an overlay. No replacement for the anchor detection: if the anchor
 * does appear later, the frame moves there.
 */
export const HOME_ANCHOR_GRACE_MS = 3_000;
/** How long in mode home the anchor is waited for before the overlay comes. */
export const HOME_ANCHOR_GIVE_UP_MS = 20_000;

export interface LoaderDeps {
  doc: Document;
  win: Window;
  /** Base path of the service, e.g. "/rc-search". */
  basePath: string;
  /**
   * Load configuration; errors lead to the default values. The login
   * goes along, because the person's language hangs on it (ticket K-030).
   */
  fetchConfig?: (tokens?: Tokens) => Promise<Partial<LoaderConfig>>;
  /** Reports the anchor detection to the service; errors are without consequence. */
  reportAnchor?: (state: { anchorFound: boolean; mode: DisplayMode }) => void;
  /**
   * Asks whether the logged-in person has an administrator role (ticket K-019).
   * If it is missing, the loader asks its own service (`/api/admin/me`).
   */
  fetchAdminRole?: () => Promise<boolean>;
  /** Login of the service; if it is missing, the loader reads Meteor tokens. */
  sessions?: SessionClient;
  /**
   * Navigation by a full page load. Unused since 1.1.0: the jump to the start page
   * goes through the client's router (pushState + popstate). Kept so existing
   * embeddings that pass it do not break.
   */
  navigate?: (url: string) => void;
}

export interface LoaderHandle {
  config: LoaderConfig;
  /** Sets the mode anew, without reloading (the administration can change it). */
  setConfig(next: Partial<LoaderConfig>): void;
  /** Removes button, overlay and observer; for tests and a clean logout. */
  dispose(): void;
  open(q?: string): void;
}

function injectStyles(doc: Document): void {
  if (doc.getElementById("rc-search-loader-style")) return;
  const style = doc.createElement("style");
  style.id = "rc-search-loader-style";
  style.textContent = `
/* The magnifier icon in the navigation bar (ticket K-020). Size, spacing and
   colour come from the classes that it takes over from the neighbouring button; here stand
   only the things that such a button does not bring along. */
.${NAV_BUTTON_CLASS}{cursor:pointer;background:transparent;border:none;padding:0;
  display:inline-flex;align-items:center;justify-content:center}
/* No own colour: the button carries the classes of the neighbouring button and thus
   its icon colour per theme (measured 03.12.2026: color:inherit yielded in the
   dark theme #444 instead of #E4E7EA). */
.${NAV_BUTTON_CLASS} svg{width:20px;height:20px;display:block}
.${NAV_BUTTON_CLASS}:focus-visible{outline:2px solid currentColor;outline-offset:2px;border-radius:4px}
/* Rocket.Chat's search field in the header and the history arrows behind it (Carsten,
   02.12.2026). Only these elements; if the field is missing, the attribute stays empty. */
[${HEADER_HIDDEN_ATTR}]{display:none!important}
.${FLOATING_CLASS}{position:fixed;inset-inline-end:16px;bottom:16px;z-index:2147483000;
  border-radius:999px;padding:10px 14px;border:none;cursor:pointer;
  background:#1565c0;color:#fff;font:600 13px/1.2 system-ui,sans-serif;box-shadow:0 2px 8px rgba(0,0,0,.3)}
[${OVERLAY_ATTR}]{position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.45);
  display:flex;align-items:stretch;justify-content:center;padding:2vh}
[${OVERLAY_ATTR}] iframe{width:min(1200px,100%);height:100%;border:none;border-radius:8px;
  background:#fff;box-shadow:0 8px 40px rgba(0,0,0,.4)}
/* Mode home: the search takes up the main area. The markings fillHomeBody()
   sets on the way from the anchor to the page; everything beside it gives way.
   !important, because the cards' fuselage classes (inner spacing, border,
   card background) would otherwise win at equal rank. */
[${FILL_ATTR}]{min-height:0!important;height:100%!important;flex:1 1 auto!important;
  overflow:hidden!important;padding:0!important;margin:0!important}
[${FILL_ATTR}="body"],[${FILL_ATTR}="anchor"]{display:flex!important;flex-direction:column!important}
[${FILL_ATTR}="card"]{width:100%!important;max-width:none!important;border:none!important;
  border-radius:0!important;box-shadow:none!important;background:transparent!important;
  display:flex!important;flex-direction:column!important}
.${HIDDEN_CLASS}{display:none!important}
iframe[${HOME_FRAME_ATTR}]{width:100%!important;height:100%!important;min-height:0;border:none;display:block}
/* Administration in the content area (K-077): the frame takes the place of the
   page content. The height comes from main (measured column with a fixed
   height); the minimum height is the fallback when a future page does not draw main
   as a column — otherwise the frame would fall back to the browser's default height
   (the same pattern as the home page, renderHome). */
.${ADMIN_HOST_CLASS}{display:flex!important;flex:1 1 auto!important;flex-direction:column!important;
  min-height:480px!important;width:100%!important}
.${ADMIN_HOST_CLASS} iframe{flex:1 1 auto;width:100%;height:100%;min-height:0;border:none;display:block}
[${ADMIN_HIDDEN_ATTR}]{display:none!important}
/* Menu in the header field (ticket K-006). It hangs in the search field container; that carries
   position:relative via HOST_CLASS. Text colours via the theme variables, so that
   the menu follows the Rocket.Chat theme. */
.rc-search-menu{position:absolute;inset-inline-start:0;top:calc(100% + 6px);z-index:2147483001;
  min-width:min(520px,90vw);max-height:min(70vh,520px);overflow:auto;padding:4px;
  background:var(--rcx-color-surface-light,#fff);color:var(--rcx-color-font-default,#1f2329);
  border:1px solid var(--rcx-color-stroke-light,#d7dbe0);border-radius:8px;
  box-shadow:0 8px 28px rgba(0,0,0,.25);font-family:inherit;font-size:13px;text-align:start}
.rc-search-menu[hidden]{display:none!important}
.rcsm-head{padding:6px 8px 2px;font-size:11px;font-weight:600;text-transform:uppercase;
  letter-spacing:.04em;color:var(--rcx-color-font-secondary,#6c737a)}
.rcsm-row{display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:5px;cursor:pointer}
.rcsm-row:hover,.rcsm-row.is-active{background:var(--rcx-color-button-background-primary-default,#e8eef7);
  color:var(--rcx-color-font-default,#1f2329)}
.rcsm-label{flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rcsm-detail{flex:0 0 auto;font-size:11px;color:var(--rcx-color-font-secondary,#6c737a)}
.rcsm-remove{flex:0 0 auto;border:none;background:transparent;color:inherit;cursor:pointer;
  font-size:14px;line-height:1;padding:2px 4px;border-radius:4px}
.rcsm-remove:hover{background:var(--rcx-color-stroke-light,#d7dbe0)}
.rcsm-foot{padding:6px 8px 2px;font-size:10px;color:var(--rcx-color-font-secondary,#6c737a);
  border-top:1px solid var(--rcx-color-stroke-light,#d7dbe0);margin-top:4px}
/* The client's room search opens its list on focus via its own listeners
   on the document; the field's events are not the trigger for that, so intercepting
   at the field or at the search field frame does not reach them. The client's list
   therefore stays hidden — our menu replaces it (ticket
   K-006, measured 02.12.2026). */
[role="search"] [role="listbox"]:not(.rc-search-menu){display:none!important}
`;
  (doc.head ?? doc.documentElement).appendChild(style);
}

/**
 * Caption of the button. The loader has no language files; the one term
 * suffices. What counts is the language that the service names in `/api/client/config`
 * (ticket K-030); if it is missing, that of the host document applies.
 */
/** Name and tooltip of the magnifier icon in the language of the interface. */
export function navButtonLabel(doc: Document, language?: string): string {
  const lang = (language ?? doc.documentElement.lang ?? "").toLowerCase();
  return lang.startsWith("de") ? NAV_BUTTON_LABEL_DE : "Search messages (Ctrl+Shift+F)";
}

/** The group of page icons in the header (home page, directory …). */
/**
 * Hides Rocket.Chat's search field in the header including the history arrows behind it
 * (Carsten, 02.12.2026). If the field is missing, nothing happens; hidden are
 * only the field and a pure button block beside it — nothing else in the header.
 */
export function hideHeaderSearchNodes(doc: Document): void {
  // The header itself is the frame of reference: search field and groups lie
  // beside each other in it, not inside each other.
  const area = doc.querySelector<HTMLElement>('nav[aria-label="header"]') ?? navGroup(doc)?.parentElement ?? null;
  if (area === null) return;
  const searches = [...area.querySelectorAll<HTMLElement>('[role="search"]')];
  if (searches.length === 0) return;
  for (const search of searches) search.setAttribute(HEADER_HIDDEN_ATTR, "search");
  const search = searches[0] as HTMLElement;
  for (const sibling of [search.nextElementSibling, search.nextElementSibling?.nextElementSibling ?? null]) {
    if (sibling === null) continue;
    const focusable = [...sibling.querySelectorAll("button, a, input, [tabindex]")];
    if (focusable.length > 0 && focusable.length <= 4 && focusable.every((node) => node.tagName === "BUTTON")) {
      sibling.setAttribute(HEADER_HIDDEN_ATTR, "history");
    }
  }
}


export function navGroup(doc: Document): HTMLElement | undefined {
  const nav =
    doc.querySelector<HTMLElement>('nav[aria-label="header"]') ??
    [...doc.querySelectorAll<HTMLElement>("nav")].find((candidate) => candidate.querySelector('[role="search"], a[href="/home"]') !== null);
  if (nav === undefined) return undefined;
  const groups = [...nav.querySelectorAll<HTMLElement>('[role="group"]')];
  return (
    groups.find(
      (candidate) =>
        candidate.querySelector('[role="search"]') === null &&
        candidate.querySelector('.rc-search-nav, button, a[href="/home"], a[href="/directory"]') !== null,
    ) ?? undefined
  );
}

/** The magnifier icon as SVG; a fixed path, no foreign data. */
export { searchGlyph };

/**
 * Places the magnifier icon into the navigation bar. It takes over the classes of an
 * existing button of the bar — so that size, spacing and colour are those of the bar
 * and a theme change in the client goes along automatically (Carsten, 02.12.2026).
 * If there is no bar, there is no icon; then the floating button carries the
 * search (and the keyboard shortcut).
 */
export function ensureNavButton(doc: Document, language?: string): HTMLButtonElement | undefined {
  const group = navGroup(doc);
  if (group === undefined) return undefined;
  const existing = doc.querySelector<HTMLButtonElement>(`.${NAV_BUTTON_CLASS}`);
  const button = existing ?? doc.createElement("button");
  if (existing === null) {
    const peer = group.querySelector<HTMLElement>("button");
    button.type = "button";
    button.className = peer === null ? NAV_BUTTON_CLASS : `${NAV_BUTTON_CLASS} ${peer.className}`;
    button.dataset.rcSearchNav = "1";
  }
  if (button.querySelector("svg") === null) button.replaceChildren(searchGlyph(doc));
  const label = navButtonLabel(doc, language);
  button.setAttribute("aria-label", label);
  button.title = label;
  if (button.parentElement !== group) group.appendChild(button);
  return button;
}

/** Search state of a frame as a message of the loader. */
function tokenMessage(tokens: Tokens): Record<string, unknown> {
  return { type: "rc-search:tokens", userId: tokens.userId, token: tokens.token };
}

/** Only the search parameters of an address or of a frame. */
export function stateSearch(params: URLSearchParams): string {
  const kept = new URLSearchParams();
  for (const key of ADDRESS_KEYS) {
    const value = params.get(key);
    if (value !== null && value.length > 0) kept.set(key, value);
  }
  return kept.toString();
}

/**
 * Builds the address of the results page. The search state no longer travels in
 * it (2.0.0): the frame gets it by message after the load, so the address that
 * the browser requests carries no term. Only the display mode stands in it.
 */
export function appUrl(basePath: string, mode: DisplayMode, search = ""): string {
  const url = new URL(`${basePath}/app/`, `${window.location.origin}`);
  const params = new URLSearchParams(search);
  params.delete("embed");
  // Old callers may still hand a state along; it is not part of the address.
  stripContent(url);
  if (mode !== "standalone") url.searchParams.set("embed", mode);
  const view = params.get("view");
  if (view !== null && view.length > 0) url.searchParams.set("view", view);
  // `back` describes the frame, not the search (K-077): the administration in
  // the content area leads back to the administration page.
  const back = params.get("back");
  if (back !== null && back.length > 0) url.searchParams.set("back", back);
  return url.pathname + url.search;
}

/**
 * Hangs the magnifier icon into the header and hides Rocket.Chat's search field.
 * Runs at start and on every DOM wave: the client redraws the header
 * on a route change.
 */
export function attachHeader(doc: Document, language?: string): void {
  hideHeaderSearchNodes(doc);
  ensureNavButton(doc, language);
}


export function findSearchInputs(doc: Document): HTMLInputElement[] {
  return Array.from(doc.querySelectorAll<HTMLInputElement>(SEARCH_SELECTOR));
}

export function createFloatingButton(doc: Document): HTMLButtonElement {
  const existing = doc.querySelector<HTMLButtonElement>(`.${FLOATING_CLASS}`);
  if (existing) return existing;
  const button = doc.createElement("button");
  button.type = "button";
  button.className = FLOATING_CLASS;
  button.setAttribute("aria-label", BUTTON_LABEL);
  button.title = BUTTON_LABEL;
  button.textContent = BUTTON_LABEL;
  doc.body.appendChild(button);
  return button;
}

/**
 * Starts the loader. `deps` makes interchangeable the parts that do not
 * run in jsdom (network, localStorage).
 */
export function startLoader(deps: LoaderDeps): LoaderHandle {
  const { doc, win } = deps;
  const guard = win as unknown as { __rcSearchLoaded?: boolean; __rcSearchHandle?: LoaderHandle };
  // Double inclusion (Custom_Script_Logged_In runs again per navigation)
  // must not create a second button and a second observer.
  if (guard.__rcSearchLoaded === true && guard.__rcSearchHandle !== undefined) {
    return guard.__rcSearchHandle;
  }
  guard.__rcSearchLoaded = true;
  injectStyles(doc);

  const basePath = deps.basePath.replace(/\/+$/, "");
  // The login of the service: own, short-lived token instead of the
  // Rocket.Chat token per request (K-016 L4). Without own storage everything stays
  // on the previous way.
  const sessions: SessionClient =
    deps.sessions ??
    createSessionClient({ basePath, localStorage: win.localStorage, sessionStorage: win.sessionStorage });
  /**
   * Asks the role at its own service (ticket K-019). Without login values there is
   * nothing to ask; without an answer "no role" applies — the entry in the
   * administration menu is user interface, not a right. A response that is not
   * 200 is no answer: it is thrown, so that the loader tries it
   * again later (401 after a renewal, 429 of the throttle).
   */
  const fetchAdminRole: () => Promise<boolean> =
    deps.fetchAdminRole ??
    (async () => {
      const tokens = await sessions.ensure();
      if (tokens.userId === undefined || tokens.token === undefined) return false;
      const response = await (globalThis.fetch as typeof fetch)(`${basePath}/api/admin/me`, {
        headers: {
          accept: "application/json",
          "x-user-id": tokens.userId,
          "x-auth-token": tokens.token,
        },
      });
      if (!response.ok) throw new Error(`role not queryable: HTTP ${response.status}`);
      const body = (await response.json()) as { admin?: unknown };
      return body.admin === true;
    });
  /**
   * The role of the logged-in person; `undefined` means "not answered yet".
   * Asked is once per login, not per DOM wave: the observer runs
   * at every rebuild of the client.
   */
  let adminRole: boolean | undefined;
  let adminRoleUser: string | undefined;
  let adminRolePending = false;
  let adminRoleRetryAt = 0;

  const resolveAdminRole = (userId: string | undefined): void => {
    if (adminRolePending || Date.now() < adminRoleRetryAt) return;
    adminRolePending = true;
    void Promise.resolve()
      .then(() => fetchAdminRole())
      .then((isAdmin) => {
        // An answer that belongs to an earlier login is worth nothing:
        // in the same tab a different person can be logged in.
        if (disposed || sessions.current().userId !== userId) return;
        adminRole = isAdmin;
        adminRoleUser = userId;
      })
      .catch(() => {
        if (disposed || sessions.current().userId !== userId) return;
        // Do not note it as "no role": the answer never arrived. Until the
        // next attempt the entry stays away, then it is asked again —
        // otherwise it would remain gone after a service restart until the reload.
        adminRoleRetryAt = Date.now() + ADMIN_ROLE_RETRY_MS;
      })
      .finally(() => {
        adminRolePending = false;
        syncAdminEntry();
      });
  };

  /**
   * Hangs the entry into the administration list and performs its click itself.
   * Rocket.Chat forwards a click on links of its sidebar to its
   * router; the administration then does not lie in the address, and the loader
   * does not build it up (measured 03.12.2026, measure9). The click therefore opens it
   * itself — in the content area, with `mrs=admin` in the address (ticket
   * K-077). With a modifier key it stays with the browser: new tab, new window, and
   * there the target of the link applies.
   */
  const mountAdminEntry = (): void => {
    const entry = ensureAdminEntry(doc, config.language);
    if (entry === undefined) return;
    // The mark "active" belongs on the entry, not on its creation: the
    // client redraws the bar and replaces it (ticket K-080). It says
    // "this view stands" — without a frame it does not stand.
    markAdminEntryActive(doc, adminViewWanted && adminFrame !== undefined);
    entry.onclick = (event) => {
      // Middle click, right button and modifier keys belong to the browser: new
      // tab, new window, context menu. There the target of the link applies.
      if (event.button !== 0) return;
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      openAdminView(entry);
    };
  };

  /**
   * Keeps the entry in the administration menu at the state of the role: there when the service
   * confirms the administrator role; otherwise away (also after a person change
   * in the same tab).
   */
  function syncAdminEntry(): void {
    if (disposed) return;
    // Without an administration list there is nothing to set and nothing to ask: the
    // entry stands only there (measured, own/reports/admin-menu-report.md). A
    // role query on every page would be a network call without occasion.
    if (adminMenuList(doc) === undefined) {
      removeAdminEntries(doc);
      return;
    }
    const userId = sessions.current().userId;
    if (adminRoleUser !== userId) {
      // "Not answered yet" is not a person change: after a reload
      // the identifier stands immediately, the role only after the answer. An abort
      // here took the administration restored from the address along with the
      // address (finding of the consequence review, K-077).
      const previousUser = adminRoleUser;
      adminRole = undefined;
      adminRoleUser = undefined;
      if (previousUser !== undefined && previousUser !== userId && adminViewWanted) closeAdminView();
    }
    if (adminRole === true) {
      mountAdminEntry();
      return;
    }
    removeAdminEntries(doc);
    if (adminRole === undefined) resolveAdminRole(userId);
  }

  let config: LoaderConfig = { ...DEFAULT_CONFIG };
  let configResolved = false;
  let markConfigReady: () => void = () => undefined;
  const configReady = new Promise<void>((resolve) => {
    markConfigReady = resolve;
  });
  let configWait: Promise<void> | undefined;
  let configWaitTimer: ReturnType<typeof setTimeout> | undefined;
  const finishConfig = (): void => {
    if (configResolved) return;
    configResolved = true;
    if (configWaitTimer !== undefined) {
      clearTimeout(configWaitTimer);
      configWaitTimer = undefined;
    }
    markConfigReady();
  };
  /** Search state of a click that waits for the anchor. */
  let pendingHome: string | undefined;
  let pendingHomeTimer: ReturnType<typeof setTimeout> | undefined;
  /** When the loader last sent the person to the start page (loop guard). */
  let homeJumpAt: number | undefined;
  /** Search state of the frame that last stood in the anchor. */
  let lastHomeSearch: string | undefined;
  /** The frame in the main area; only it may write the page's address. */
  let homeFrame: HTMLIFrameElement | undefined;
  /** Search state of the last opened overlay. */
  let overlaySearch: string | undefined;
  let overlay: HTMLElement | undefined;
  /** Where the focus returns after closing: the entry in the administration menu. */
  let overlayReturnFocus: HTMLElement | undefined;
  /** The frame of the administration in the content area of the administration page (K-077). */
  let adminFrame: HTMLIFrameElement | undefined;
  /** The address demands the administration in the content area. */
  let adminViewWanted = false;
  /**
   * The path on which the view was opened (ticket K-080). It applies to exactly
   * this page; `undefined` means "not noted yet" — on reload and after
   * a history jump the address alone decides.
   */
  let adminViewPath: string | undefined;
  /** The focus after closing; set only on opening by the person. */
  let adminViewReturnFocus: HTMLElement | undefined;
  /** The frame gets the focus as soon as it is loaded (click, not reload). */
  let adminViewFocusPending = false;
  let disposed = false;
  // Report only when the finding changes: the MutationObserver runs at
  // every DOM wave, and a report per wave would be a writing storm against the
  // own service.
  let lastReport: string | undefined;

  const report = (anchorFound: boolean): void => {
    const key = `${anchorFound}:${config.displayMode}`;
    if (lastReport === key) return;
    lastReport = key;
    try {
      deps.reportAnchor?.({ anchorFound, mode: config.displayMode });
    } catch {
      // A status report is incidental; it must never hold up the loader.
    }
  };

  /**
   * `restoreFocus` applies only to closing by the person (Escape, button in the
   * frame): the focus then returns to the element that opened
   * the overlay. A change of the overlay (search opens above it) does not put
   * the focus back — there something new is opening right now.
   */
  const closeOverlay = (restoreFocus = false): void => {
    const returnTo = overlayReturnFocus;
    overlayReturnFocus = undefined;
    overlay?.remove();
    overlay = undefined;
    // The term belongs to the closed overlay; it must not
    // equip a later main area.
    overlaySearch = undefined;
    if (!restoreFocus) return;
    // Rocket.Chat redraws the sidebar at every area change; the node
    // noted on opening then no longer hangs in the document. The entry
    // is therefore resolved anew via its class, instead of letting the focus
    // go.
    const target =
      returnTo !== undefined && returnTo.isConnected
        ? returnTo
        : doc.querySelector<HTMLElement>(`.${ADMIN_ENTRY_CLASS}`);
    target?.focus();
  };

  /* ------------------------- Administration in the content area (ticket K-077) */

  /**
   * Writes the "administration" view into the address of the administration page (ticket
   * K-077). Only this one key: a search state does not belong here,
   * and the main area's note (`lastHomeSearch`) must not travel along —
   * otherwise the search state would later equip a frame on the home page.
   */
  const writeAdminView = (on: boolean, push: boolean): void => {
    try {
      const url = new URL(win.location.href);
      if (on) url.searchParams.set(ADMIN_PAGE_VIEW_KEY, ADMIN_PAGE_VIEW_VALUE);
      else url.searchParams.delete(ADMIN_PAGE_VIEW_KEY);
      const target = `${url.pathname}${url.search}${url.hash}`;
      if (push) win.history.pushState(null, "", target);
      else win.history.replaceState(null, "", target);
    } catch {
      // Without history (exotic host) the entry would remain in the address:
      // the view does then arise in the same beat, but the next
      // DOM wave does not find it in the address and tears it down again (K-080).
      // Without a writable address this view therefore does not exist.
    }
  };

  /** The address of the frame: the same view as in the search, its own way back. */
  const adminFrameUrl = (): string => {
    const params = new URLSearchParams(ADMIN_VIEW_SEARCH);
    // The way back in the frame leads to the administration page, not into the search
    // (web/app/app.tsx). The frame reads it, the page's address does not carry it.
    params.set("back", "admin");
    return appUrl(basePath, "home", params.toString());
  };

  const clearAdminView = (): void => {
    adminFrame?.parentElement?.remove();
    adminFrame = undefined;
    // Withdraw via the own mark, not via the noted list: a
    // node that the client has shifted in the meantime would otherwise no longer stand
    // in it and would stay invisible (finding of the security review). The
    // home page's fill mark stays untouched by this.
    doc.querySelectorAll(`[${ADMIN_HIDDEN_ATTR}]`).forEach((node) => node.removeAttribute(ADMIN_HIDDEN_ATTR));
    adminViewFocusPending = false;
  };

  /**
   * Places the administration into the content area of the administration page. The content
   * of the page gives way, the frame takes its place; the client's
   * sidebar lies outside of `main` and stays untouched (measured on 8.9:
   * `main` carries exactly one `section`, the bar stands in its own `nav`).
   *
   * `false` means: the content area is not drawn yet — the observer
   * tries it again at the next DOM wave.
   */
  const renderAdminView = (): boolean => {
    const main = doc.querySelector<HTMLElement>("main");
    if (main === null) return false;
    let frame = adminFrame;
    if (frame !== undefined && !main.contains(frame)) {
      // The client has redrawn `main`: re-hang the existing host instead of
      // loading a new frame — otherwise inputs and scroll position in the
      // frame would be lost (finding of the consequence review).
      const host = frame.parentElement;
      if (host !== null) main.appendChild(host);
      else frame = undefined;
    }
    if (frame === undefined) {
      const host = doc.createElement("div");
      host.className = ADMIN_HOST_CLASS;
      const created = doc.createElement("iframe");
      created.setAttribute(ADMIN_FRAME_ATTR, "");
      created.title = adminViewLabel(doc, config.language);
      host.appendChild(created);
      main.appendChild(host);
      adminFrame = created;
      created.addEventListener("load", () => {
        if (adminFrame !== created) return;
        sendTokens(created);
        if (!adminViewFocusPending) return;
        adminViewFocusPending = false;
        try {
          created.focus();
        } catch {
          // A host without focus: the frame stays operable, only without preference.
        }
      });
      created.src = adminFrameUrl();
      frame = created;
    }
    const host = frame.parentElement;
    for (const child of Array.from(main.children)) {
      if (child === host) child.removeAttribute(ADMIN_HIDDEN_ATTR);
      else child.setAttribute(ADMIN_HIDDEN_ATTR, "");
    }
    return true;
  };

  /**
   * Keeps the administration in the content area at the state of the address. Runs at start,
   * at every area change and at every DOM wave: the client redraws its
   * content area, and the frame must go along.
   *
   * Decided is at the address, not at a noted yes (ticket K-080):
   * Rocket.Chat 8.9 changes the administration's area with `pushState` and without
   * `popstate` (measured 04.12.2026) — a teardown that hangs on the event alone
   * does not happen, and the frame covers the new page.
   */
  const flushAdminView = (): void => {
    if (disposed) return;
    if (!showsAdminView(win.location.pathname, win.location.search, adminViewPath)) {
      if (adminViewWanted || adminFrame !== undefined) {
        // Withdraw the key only when the address carries it: the change
        // to another page leaves no trace of the view there.
        closeAdminView(false, addressNamesAdminView(win.location.search));
      }
      adminViewPath = undefined;
      return;
    }
    adminViewPath = win.location.pathname;
    adminViewWanted = true;
    // Only with a confirmed role: the page belongs to the client until the service
    // names the administrator role (fail-closed, finding of the consequence review). The
    // observer comes back as soon as the answer is there.
    if (adminRole !== true) return;
    renderAdminView();
  };

  /**
   * Opens the administration in the content area (ticket K-077). The address gets
   * `mrs=admin` as a new history entry: back thus leads to the
   * administration page as it stood before the click. If the view already stands,
   * a second click does not create a second entry — it only fetches the focus.
   */
  const openAdminView = (trigger: HTMLElement): void => {
    if (disposed) return;
    if (trigger.isConnected) adminViewReturnFocus = trigger;
    if (adminViewWanted) {
      // A second click does not create a second history entry: it only fetches the
      // focus into the view. The frame's `load` handler has long run,
      // the flag for it no longer reaches it (finding of the cold review).
      if (adminFrame === undefined) return;
      adminViewFocusPending = false;
      try {
        adminFrame.focus();
      } catch {
        // A host without focus: the view stays operable, only without preference.
      }
      return;
    }
    adminViewFocusPending = true;
    adminViewWanted = true;
    // Only after the return for the second click: the path belongs to the view
    // that stands — a click that already lands on the next page must not
    // let it vouch for that one (finding of the consequence review).
    adminViewPath = win.location.pathname;
    writeAdminView(true, true);
    renderAdminView();
    // The mark only with the frame: it says "this view stands", not
    // "this one was wanted" (finding of the cold review).
    markAdminEntryActive(doc, adminFrame !== undefined);
  };

  /**
   * Takes the administration out of the content area and frees the page content.
   * `restoreFocus` applies to the person's way (way back in the frame): the focus returns
   * to the entry in the administration menu. `stripAddress` clears `mrs=admin` from
   * the address; on an area change a different one already stands there.
   */
  const closeAdminView = (restoreFocus = false, stripAddress = true): void => {
    const returnTo = adminViewReturnFocus;
    adminViewReturnFocus = undefined;
    adminViewWanted = false;
    clearAdminView();
    markAdminEntryActive(doc, false);
    if (stripAddress) writeAdminView(false, false);
    if (!restoreFocus) return;
    // The client redraws the bar at every area change; the node noted on
    // opening then no longer hangs in the document.
    const target =
      returnTo !== undefined && returnTo.isConnected
        ? returnTo
        : doc.querySelector<HTMLElement>(`.${ADMIN_ENTRY_CLASS}`);
    target?.focus();
  };

  /**
   * Passes the login on to a frame. In the same origin the
   * frame shares the localStorage anyway; the message is the explicit way
   * for it. The target origin is the frame's origin, not its own: in the
   * same origin identical, with an own hostname the
   * message nevertheless reaches its target then (the frame currently accepts it only from
   * its own origin, see web/app/main.tsx).
   */
  const sendMessage = (frame: HTMLIFrameElement, message: Record<string, unknown>): void => {
    const frameOrigin = originOf(frame);
    if (frameOrigin === undefined) return;
    try {
      frame.contentWindow?.postMessage(message, frameOrigin);
    } catch {
      // cross-origin frame: no access, no error.
    }
  };

  /**
   * The origin under which an own frame runs. `undefined` means: the
   * address is not readable as a URL (empty, broken). A foreign origin is
   * rejected not by this function, but only by the comparison with
   * `event.origin` when receiving a message.
   */
  const originOf = (frame: HTMLIFrameElement): string | undefined => {
    try {
      return new URL(frame.src, win.location.origin).origin;
    } catch {
      return undefined;
    }
  };

  const sendTokens = (frame: HTMLIFrameElement): void => {
    // Only the result of the exchange goes to the frame; the Rocket.Chat token
    // stays lying around for the renewal (K-016 L4). Until the answer is there, the
    // frame works with the state that it can read itself; if the exchange fails,
    // the known state goes along explicitly.
    void sessions
      .ensure()
      .then((tokens) => {
        sendMessage(frame, tokenMessage(tokens));
        scheduleRenewal();
      })
      .catch(() => sendMessage(frame, tokenMessage(sessions.current())));
  };

  let renewTimer: ReturnType<typeof win.setTimeout> | undefined;

  /**
   * A restart of the service invalidates all tokens in the process memory. An
   * open frame cannot fetch new ones (it only queries the state),
   * and without a new attempt the search page would stay "not
   * logged in" until the reload (measured 02.12.2026). Therefore the loader renews in the
   * background — after half the token's lifetime — and pushes the
   * result after.
   */
  const renewTokens = (): void => {
    void sessions
      .renew()
      .then(() => {
        if (disposed) return;
        if (homeFrame !== undefined) sendTokens(homeFrame);
        const overlayFrame = overlay?.querySelector<HTMLIFrameElement>("iframe");
        if (overlayFrame) sendTokens(overlayFrame);
        scheduleRenewal();
      })
      .catch(() => undefined);
  };

  const scheduleRenewal = (): void => {
    if (renewTimer !== undefined) clearTimeout(renewTimer);
    renewTimer = undefined;
    if (disposed) return;
    // Without an open frame there is nobody who lacks a fresh token.
    if (homeFrame === undefined && overlay === undefined) return;
    const expiresAt = sessions.expiresAt();
    const ttl = expiresAt === undefined ? 0 : expiresAt - Date.now();
    renewTimer = win.setTimeout(() => {
      renewTimer = undefined;
      if (!disposed) renewTokens();
    }, renewalDelayMs(ttl));
  };

  /**
   * Counter of the address generation. Every back/forward navigation increases it; the
   * frame sends it back with every state. Thus a message falls away
   * that was still under way when the history already moved on (otherwise
   * a late arriving state writes the old address back).
   */
  let generation = 0;

  const openOverlay = (search: string): void => {
    closeOverlay();
    const host = doc.createElement("div");
    host.setAttribute(OVERLAY_ATTR, "");
    const frame = doc.createElement("iframe");
    frame.title = BUTTON_LABEL;
    // No state in the address (2.0.0): the frame gets it after the load.
    frame.src = appUrl(basePath, "overlay", search);
    host.appendChild(frame);
    doc.body.appendChild(host);
    overlay = host;
    overlaySearch = search;
    frame.addEventListener("load", () => {
      sendTokens(frame);
      // On a reload of the frame alone the loader has no state of its own for
      // the overlay: the frame keeps its state in its own history entry (in
      // overlay mode it does not report it to the page). Sending an empty state
      // would make the frame overwrite that entry — an explicit sort and the
      // whole search were gone after a reload (measured 09.12.2026). So only a
      // known state is sent; without one the frame keeps what it carries.
      const current = carriedSearch() || overlaySearch || "";
      if (current.length === 0) return;
      overlaySearch = current;
      sendMessage(frame, { type: "rc-search:state", search: current, generation });
    });
  };

  /**
   * Writes the search state into the history entry of the Rocket.Chat page.
   *
   * The state used to stand in the address (K-015). It no longer does (2.0.0):
   * an address is requested and thereby written into the access log of every
   * server on the way — measured on the production proxy it held each
   * `?q=…` in plain text. `history.state` survives a reload and forward/back and
   * carries no request. Only `view` keeps standing in the address: it names
   * which view of the frame is open, not what is looked for.
   */
  const writeAddress = (search: string, push: boolean): void => {
    try {
      writeCarried(win.history, win.location, search, push, KEPT_ADDRESS_KEYS);
      backUp(search);
      lastHomeSearch = search;
    } catch {
      // Without history (exotic host) the function stays in place.
    }
  };

  /**
   * The search state of the page: the history entry, plus the view that stands
   * in the address.
   *
   * `view` describes the frame (administration or search), not what is looked
   * for — it keeps standing in the address (K-077) and is merged back here. A
   * `view` alone opens nothing: without a carried state the answer is empty
   * (K-057 — otherwise an empty frame would hang in the next anchor).
   */
  const carriedSearch = (): string => {
    try {
      const carried = readCarried(win.history);
      if (carried.length === 0) return "";
      const params = new URLSearchParams(carried);
      const view = new URLSearchParams(win.location.search).get("view");
      if (view !== null && view.length > 0) params.set("view", view);
      return params.toString();
    } catch {
      return "";
    }
  };

  /**
   * Copy of the state for the page this tab is on.
   *
   * The loader script runs after Rocket.Chat's client has already written its own
   * state into the entry (measured 09.12.2026): on a reload the entry is empty
   * by the time it is read, and the search would be gone. The copy is only used
   * when it belongs to the very address the tab is on, so a different page
   * starts clean and an ended search (which clears it) stays ended.
   *
   * It is also bound to the person who made the search. Without that, a logout
   * in this tab (which leaves `sessionStorage` standing) would hand the term to
   * the next person who logs in here: the address no longer tells the two apart,
   * because it no longer carries the search (2.0.0).
   */
  const backedUpSearch = (): string => {
    try {
      const raw = win.sessionStorage.getItem(BACKUP_KEY);
      if (raw === null) return "";
      const parsed = JSON.parse(raw) as { search?: unknown; where?: unknown; userId?: unknown };
      if (typeof parsed.search !== "string" || typeof parsed.where !== "string") return "";
      const userId = sessions.current().userId;
      if (userId === undefined || parsed.userId !== userId) return "";
      return parsed.where === win.location.pathname + win.location.search ? parsed.search : "";
    } catch {
      return "";
    }
  };

  const backUp = (search: string): void => {
    try {
      if (search.length === 0) win.sessionStorage.removeItem(BACKUP_KEY);
      else {
        win.sessionStorage.setItem(
          BACKUP_KEY,
          JSON.stringify({
            search,
            where: win.location.pathname + win.location.search,
            userId: sessions.current().userId ?? "",
          }),
        );
      }
    } catch {
      // Without storage the entry alone carries the state.
    }
  };

  /**
   * Is that the client's home page? Only there Rocket.Chat draws
   * Layout_Home_Body and with it the anchor. `/` counts as well, because the instance
   * redirects there; `/channel/home` on the other hand is a room of that name.
   */
  const onHomeRoute = (): boolean => {
    try {
      const path = win.location.pathname.replace(/\/+$/, "");
      if (path === "") return true;
      const segments = path.split("/").filter((segment) => segment.length > 0);
      if (segments[segments.length - 1] !== "home") return false;
      const parent = segments[segments.length - 2] ?? "";
      return !["channel", "group", "direct", "team"].includes(parent);
    } catch {
      return false;
    }
  };

  /**
   * Takes back the marks of the last fill. Necessary as soon as the measured
   * structure no longer applies or the loader leaves: otherwise foreign layout stays
   * hidden for the session, because `display:none!important` asks nobody.
   * The note before it saves the two document queries on every DOM wave of a
   * page on which nothing was ever filled.
   */
  let fillActive = false;

  const clearFillMarks = (): void => {
    if (!fillActive) return;
    fillActive = false;
    doc.querySelectorAll(`[${FILL_ATTR}]`).forEach((node) => node.removeAttribute(FILL_ATTR));
    doc.querySelectorAll(`.${HIDDEN_CLASS}`).forEach((node) => node.classList.remove(HIDDEN_CLASS));
  };

  /**
   * Lets the home page give way: the search takes up the main area.
   *
   * Rocket.Chat 8.9 draws `Layout_Home_Body` in a card of the
   * home page grid (measured: 300 px wide, below five standard cards).
   * The enterprise switch `Layout_Custom_Body_Only` should remove the cards,
   * but has no effect in the measurable instance (own/reports/compat/8.9.md).
   * Therefore the loader itself marks the way from the anchor to the section and
   * hides everything beside it. The links get their height via
   * [data-rc-search-fill]; the role in the way stands on them as value.
   */
  const fillHomeBody = (anchor: HTMLElement): void => {
    clearFillMarks();
    const chain: HTMLElement[] = [];
    let node: HTMLElement | null = anchor;
    while (node !== null) {
      chain.push(node);
      if (node.tagName === "SECTION") break;
      node = node.parentElement;
    }
    // Only in the measured structure: one page (section) in the main area. The
    // boundary is the `main`: a section above it would be an app-wide container
    // whose siblings to hide would take foreign controls along. Without a fitting
    // structure foreign layout stays untouched — then the height of the frame
    // in the anchor alone applies.
    const main = anchor.closest("main");
    const page = chain[chain.length - 1];
    if (main === null || page === undefined || page === main || !main.contains(page) || chain.length < 3) return;

    chain.forEach((element, index) => {
      const role =
        index === 0
          ? "anchor"
          : index === 1
            ? "body"
            : element.classList.contains("rcx-card")
              ? "card"
              : "chain";
      element.setAttribute(FILL_ATTR, role);
      const parent = element.parentElement;
      if (parent === null) return;
      for (const sibling of Array.from(parent.children)) {
        if (sibling !== element) sibling.classList.add(HIDDEN_CLASS);
      }
    });
    fillActive = true;
  };

  const renderHome = (anchor: HTMLElement, search: string): void => {
    let frame = anchor.querySelector<HTMLIFrameElement>(`iframe[${HOME_FRAME_ATTR}]`);
    if (frame === null) {
      frame = doc.createElement("iframe");
      frame.setAttribute(HOME_FRAME_ATTR, "");
      frame.title = BUTTON_LABEL;
      // Without a fitting home page structure nobody fills the height: the frame
      // then stands in a card and needs its own minimum height, otherwise
      // it collapses to a few pixels.
      frame.style.minHeight = "480px";
      anchor.replaceChildren(frame);
      // Login and state after every load: in the same origin the
      // localStorage is shared, with an own hostname it is the only way.
      frame.addEventListener("load", () => {
        if (homeFrame !== frame) return;
        sendTokens(frame);
        // The freshest state the loader holds: its entry can be newer than
        // `lastHomeSearch` (a reload of the frame alone must not fall back to a
        // stale value and lose an explicit choice). An empty entry means "no
        // information", so the remembered report answers next.
        sendMessage(frame, { type: "rc-search:state", search: carriedSearch() || lastHomeSearch || "", generation });
        // The cursor belongs in the search row (ticket K-020). Sent twice, with
        // a gap: the first shot can arrive before the page has drawn its
        // search row. Both without `front` — they do not close an
        // agent panel that the person opened themselves.
        sendMessage(frame, { type: "rc-search:focus" });
        win.setTimeout(() => {
          if (homeFrame === frame) sendMessage(frame, { type: "rc-search:focus" });
        }, 900);
      });
    }
    homeFrame = frame;
    frame.src = appUrl(basePath, "home", search);
    lastHomeSearch = search;
    fillHomeBody(anchor);
    // In the filled main area the anchor determines the height. The minimum height
    // applies only to the card case — otherwise it would clip with a low window.
    frame.style.minHeight = anchor.hasAttribute(FILL_ATTR) ? "" : "480px";
  };

  const clearPendingHome = (): void => {
    pendingHome = undefined;
    if (pendingHomeTimer !== undefined) {
      clearTimeout(pendingHomeTimer);
      pendingHomeTimer = undefined;
    }
  };

  /**
   * Opens the search in the anchor. The button hangs on the header and is already there
   * while the home page — and with it Layout_Home_Body — is still being drawn.
   * A click in this window is no reason to switch to the overlay:
   * the intent stays and is redeemed as soon as the anchor appears.
   * On all other addresses an anchor never arises; there the overlay applies.
   * If the anchor stays away entirely (Layout_Home_Body not set), the click
   * becomes visible after the deadline: as an overlay that the later anchor replaces.
   */
  const openHome = (search: string): void => {
    const anchor = doc.querySelector<HTMLElement>(HOME_ANCHOR);
    if (anchor) {
      clearPendingHome();
      closeOverlay();
      renderHome(anchor, search);
      return;
    }
    if (!onHomeRoute()) {
      clearPendingHome();
      openOverlay(search);
      return;
    }
    pendingHome = search;
    if (pendingHomeTimer !== undefined) return;
    if (config.displayMode !== "home") {
      // Other modes have no main area: there the overlay is the way.
      pendingHomeTimer = setTimeout(() => {
        pendingHomeTimer = undefined;
        if (disposed || pendingHome === undefined) return;
        openOverlay(pendingHome);
      }, HOME_ANCHOR_GRACE_MS);
      return;
    }
    // Mode home: wait, instead of showing an overlay that shortly afterwards jumps
    // into the main area (Carsten, 22.12.2026). After twenty seconds without an
    // anchor the overlay stays the last resort.
    const started = Date.now();
    const waitForAnchor = (): void => {
      pendingHomeTimer = setTimeout(() => {
        pendingHomeTimer = undefined;
        if (disposed || pendingHome === undefined) return;
        if (doc.querySelector(HOME_ANCHOR) !== null || !onHomeRoute()) {
          flushPendingHome();
          return;
        }
        if (Date.now() - started >= HOME_ANCHOR_GIVE_UP_MS) {
          openOverlay(pendingHome);
          return;
        }
        waitForAnchor();
      }, 250);
    };
    waitForAnchor();
  };

  /**
   * Puts the search state back into the history entry when something else has
   * replaced it.
   *
   * Rocket.Chat's client writes its own state into the entry while it boots
   * (measured 09.12.2026): the entry the loader had just equipped then carries
   * no search anymore, and a reload or a step back would lose it. The observer
   * runs on every DOM wave anyway; the comparison is cheap and the write only
   * happens when the state is really gone.
   */
  const ensureCarried = (search: string | undefined): void => {
    if (search === undefined || search.length === 0) return;
    const wanted = new URLSearchParams(search).toString();
    if (new URLSearchParams(readCarried(win.history)).toString() === wanted) return;
    writeAddress(search, false);
  };

  /**
   * Redeems a waiting click and restores a frame that the
   * client lost on redrawing Layout_Home_Body. Runs at every
   * DOM wave of the observer.
   */
  const flushPendingHome = (): void => {
    const anchor = doc.querySelector<HTMLElement>(HOME_ANCHOR);
    if (anchor === null) {
      // Without an anchor there is no main area anymore: the marks of the last
      // fill must go back, even if this run redeems nothing anymore.
      clearFillMarks();
      // Whoever left the home page does not wait for its anchor.
      if (!onHomeRoute()) {
        clearPendingHome();
        lastHomeSearch = undefined;
        homeFrame = undefined;
      }
      return;
    }
    const search = pendingHome ?? lastHomeSearch ?? overlaySearch;
    if (search === undefined) return;
    ensureCarried(search);
    if (pendingHome === undefined && overlay === undefined) {
      if (anchor.querySelector(`iframe[${HOME_FRAME_ATTR}]`) !== null) {
        // The frame stands; the cards may have been redrawn.
        fillHomeBody(anchor);
        return;
      }
      // The client has re-set the block and lost the frame in doing so.
      renderHome(anchor, search);
      return;
    }
    // The anchor has been delivered: it replaces a waiting overlay (click before
    // the home page was drawn) and gets its search state.
    clearPendingHome();
    closeOverlay();
    renderHome(anchor, search);
  };

  /**
   * Ends the search in the main area: the frame goes, the home cards return
   * (ticket K-032). The noted state falls with it, otherwise the
   * observer would put the frame back in at the next DOM wave.
   */
  const closeHomeSearch = (): void => {
    const frame = homeFrame;
    // The ended search must not come back through the tab-local copy on the next
    // reload (measured in the consequence review, 09.12.2026): the address no
    // longer tells "search open" from "search ended", both are `/home`.
    backUp("");
    // On the arrow the focus stands in the frame; without a move it would fall to <body> and
    // the person would lose their place in keyboard operation (ticket K-032).
    const hadFocus = frame !== undefined && doc.activeElement === frame;
    homeFrame = undefined;
    lastHomeSearch = undefined;
    clearPendingHome();
    frame?.remove();
    clearFillMarks();
    if (hadFocus) {
      const next =
        doc.querySelector<HTMLElement>(`.${NAV_BUTTON_CLASS}`) ?? doc.querySelector<HTMLElement>(`.${FLOATING_CLASS}`);
      next?.focus();
    }
  };

  const decide = (search: string, fromUrl = false): void => {
    if (disposed) return;
    const hasAnchor = doc.querySelector(HOME_ANCHOR) !== null;
    if (config.displayMode === "standalone") {
      // A search text from the address does not navigate out of the chat.
      if (fromUrl) return;
      // The state crosses the document change in the tab, not in the address
      // (2.0.0): the search page would otherwise be requested with the term.
      giveHandoff(win.sessionStorage, search);
      win.location.assign(appUrl(basePath, "standalone", search));
      return;
    }
    // Ticket K-006, condition "no overlay" (Carsten, 02.12.2026): If the
    // home page is set, the search belongs there — even if the button was pressed
    // in a channel. The overlay remains only the fallback without a
    // home page (display mode overlay).
    if (config.displayMode === "home" && !onHomeRoute()) {
      // A jump that did not stay: Rocket.Chat sent the person away from the
      // start page again (First_Channel_After_Login). Jumping once more would
      // loop; the search opens above the current page instead.
      if (homeJumpAt !== undefined && Date.now() - homeJumpAt < HOME_JUMP_GUARD_MS) {
        homeJumpAt = undefined;
        clearPendingHome();
        openOverlay(search);
        return;
      }
      homeJumpAt = Date.now();
      // The client's own way (Rocket.Chat 8.9 navigates with pushState and fires
      // popstate itself, client/router/index.tsx): no full page load, so
      // Rocket.Chat does not run its after-login redirect again. The loader keeps
      // running across the jump, so it redeems the intent itself — on the start
      // page, waiting for the anchor like a click there would.
      win.history.pushState(null, "", "/home");
      // The state belongs to the new entry, not to its address (2.0.0).
      writeCarried(win.history, win.location, search, false, KEPT_ADDRESS_KEYS);
      win.dispatchEvent(new PopStateEvent("popstate"));
      decide(search, fromUrl);
      return;
    }
    // A link in the address opens the anchor, but forces no overlay on
    // anyone who did not click it. If the anchor does not stand yet (the
    // home page is only being drawn), the intent stays and is
    // redeemed as soon as it appears (ticket K-015: reload of a link).
    if (fromUrl && !hasAnchor && config.displayMode !== "home") {
      if (onHomeRoute()) pendingHome = search;
      return;
    }
    // Plan section 4: If the anchor is present, the loader automatically takes
    // the mode home — regardless of what the configuration says.
    if (config.displayMode === "home" || hasAnchor) openHome(search);
    else {
      clearPendingHome();
      openOverlay(search);
    }
  };

  const waitForConfig = (): Promise<void> => {
    if (configWait === undefined) {
      configWait = new Promise<void>((resolve) => {
        configWaitTimer = setTimeout(() => {
          configWaitTimer = undefined;
          resolve();
        }, CONFIG_WAIT_MS);
        void configReady.then(() => {
          if (configWaitTimer !== undefined) {
            clearTimeout(configWaitTimer);
            configWaitTimer = undefined;
          }
          resolve();
        });
      });
    }
    return configWait;
  };

  /**
   * `open` is the public interface and gets a search text (the
   * content of the header field). Internally the state travels as a query string,
   * because filters from the address carry it as well.
   */
  const openState = (search: string, fromUrl: boolean): void => {
    if (disposed) return;
    if (configResolved) {
      decide(search, fromUrl);
      return;
    }
    // Before the service's first answer the mode is unknown. Since K-006
    // the decision hangs on it, also outside the home page: with `home`
    // the trigger belongs on the home page, only afterwards the overlay remains.
    // Therefore every trigger waits in a limited way for the answer; if it stays away,
    // the default (overlay) applies afterwards — the click does not disappear.
    if (doc.querySelector(HOME_ANCHOR) !== null) {
      openHome(search);
      return;
    }
    void waitForConfig()
      .then(() => decide(search, fromUrl))
      .catch(() => undefined);
  };

  /**
   * `q` is search text (header field) — or, with `fromUrl`, already a
   * query string with all filters. Two forms in one parameter are
   * a trap; a caller with pure text and `fromUrl` loses its text
   * silently. Internally the character string travels throughout.
   */
  const open = (q = "", fromUrl = false): void => {
    if (disposed) return;
    // The event is the public interface (plan task 5.1): whoever opens the
    // search programmatically triggers the same way.
    try {
      win.dispatchEvent(new CustomEvent("rc-search:open", { detail: { q } }));
    } catch {
      // CustomEvent is available everywhere, in exotic hosts not.
    }
    openState(fromUrl ? stateSearch(new URLSearchParams(q)) : q.length > 0 ? `q=${encodeURIComponent(q)}` : "", fromUrl);
  };

  /* ------------------------------------------- Header and magnifier icon */

  /**
   * The click on the icon: the search in the main area, without a term, with the
   * cursor in the search row. If it already stands, the click brings it to the front —
   * the search page folds the agent panel back to the hit list.
   */
  const openSearch = (): void => {
    if (disposed) return;
    if (onHomeRoute() && homeFrame !== undefined && doc.querySelector(HOME_ANCHOR) !== null) {
      // The click brings the search to the front: panel closed, cursor into the field.
      sendMessage(homeFrame, { type: "rc-search:focus", front: true });
      return;
    }
    open("");
  };

  /** Places the magnifier icon into the navigation bar (Carsten, 02.12.2026). */
  const mountNavButton = (): void => {
    const button = ensureNavButton(doc, config.language);
    if (button === undefined) return;
    button.onclick = (event) => {
      event.preventDefault();
      openSearch();
    };
    button.onkeydown = (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      openSearch();
    };
  };

  const onKeydown = (event: KeyboardEvent): void => {
    // The parts of the setting decide which modifier keys apply — and
    // only those. Without this check "Strg+Alt+S" would already open with Strg+S and
    // swallow the browser's save; "Strg+Alt+S" itself would never open.
    const parts = config.shortcut.toLowerCase().split("+").map((part) => part.trim());
    const has = (...words: string[]): boolean => parts.some((part) => words.includes(part));
    const matches =
      has("strg", "ctrl", "control", "cmd", "command") === event.ctrlKey &&
      has("umschalt", "shift") === event.shiftKey &&
      has("alt", "option") === event.altKey &&
      event.key.toLowerCase() === (parts[parts.length - 1] ?? "f");
    // Strg+K becomes free with the removal of the search field and does the same
    // (Carsten, 02.12.2026).
    const withK = event.ctrlKey && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "k";
    if (!matches && !withK) return;
    event.preventDefault();
    openSearch();
  };
  win.addEventListener("keydown", onKeydown);

  /**
   * Renews the login at a frame's request (ticket K-027). A
   * restart of the service invalidates the own tokens in memory; the frame
   * notices it by the 401 and cannot fetch one — only the loader can exchange.
   * The block after a rejected exchange is released for this (the
   * Rocket.Chat token still applies), the route's throttling is not.
   */
  const renewForFrame = (frame: HTMLIFrameElement): void => {
    void sessions
      .renew({ force: true })
      .then((tokens) => {
        if (disposed) return;
        sendMessage(frame, tokenMessage(tokens));
        scheduleRenewal();
      })
      .catch(() => {
        // After dispose() the frame is gone; a last POST must nevertheless
        // not run into a message to a detached window.
        if (disposed) return;
        sendMessage(frame, tokenMessage(sessions.current()));
      });
  };

  /** The own frame from which a message came; foreign windows do not count. */
  const frameForSource = (source: MessageEventSource | null): HTMLIFrameElement | undefined => {
    if (source === null) return undefined;
    const overlayFrame = overlay?.querySelector<HTMLIFrameElement>("iframe") ?? undefined;
    return [homeFrame, adminFrame, overlayFrame].find(
      (frame) => frame !== undefined && (frame.contentWindow as unknown as MessageEventSource | null) === source,
    );
  };

  const onMessage = (event: MessageEvent): void => {
    const data = event.data as { type?: unknown; search?: unknown; push?: unknown; generation?: unknown } | null;
    if (data === null || typeof data !== "object") return;
    // Only messages from the own origin may close the view.
    if (data.type === "rc-search:close") {
      if (event.origin !== win.location.origin) return;
      // The "back to the home page" arrow of the search page in the main area (ticket
      // K-032). Accepted is only the own frame and only from its
      // origin; older callers without a window in the message keep the way
      // via the overlay.
      const source = frameForSource(event.source);
      if (source !== undefined && source === homeFrame && event.origin === originOf(source)) {
        // First the address, then the frame: writeAddress notes the
        // written state, and a noted state would let the observer
        // put the frame back in right away.
        if (carriedSearch().length > 0) writeAddress("", true);
        closeHomeSearch();
        return;
      }
      if (source !== undefined && source === adminFrame) {
        // The way back of the administration in the content area (ticket K-077): the frame
        // goes, the administration page stands there again, the address loses the
        // view.
        closeAdminView(true);
        return;
      }
      closeOverlay(true);
      return;
    }
    if (data.type === "rc-search:need-session") {
      // The own search page in the anchor or in the overlay asks for a new token.
      // Accepted is only a window that this loader itself has set,
      // and only from its origin — otherwise any foreign page could trigger the exchange
      // and consume the throttle.
      const frame = frameForSource(event.source);
      if (frame === undefined) return;
      const frameOrigin = originOf(frame);
      if (frameOrigin === undefined || event.origin !== frameOrigin) return;
      renewForFrame(frame);
      return;
    }
    if (data.type !== "rc-search:state") return;
    const frame = homeFrame;
    if (frame === undefined || typeof data.search !== "string") return;
    // Only the own frame writes the address: origin and — where the browser
    // provides it — also the window must be right.
    const frameOrigin = originOf(frame);
    if (frameOrigin === undefined || event.origin !== frameOrigin) return;
    if (event.source !== null && event.source !== (frame.contentWindow as unknown as Window | null)) return;
    // A state from an older address generation was under way when back or
    // forward moved the history: it must not reset the address.
    if (typeof data.generation === "number" && data.generation < generation) return;
    const search = stateSearch(new URLSearchParams(data.search));
    // Nothing to do only when the entry already carries exactly this state. It
    // can have lost it — Rocket.Chat's client writes its own state while it boots
    // (measured 09.12.2026) — so `lastHomeSearch` alone is no proof.
    if (
      search === lastHomeSearch &&
      new URLSearchParams(readCarried(win.history)).toString() === new URLSearchParams(search).toString()
    ) {
      return;
    }
    writeAddress(search, data.push === true);
  };
  win.addEventListener("message", onMessage);

  /**
   * Back and forward belong to the address of the Rocket.Chat page. The frame gets
   * the state from here; it does not write it back itself.
   *
   * On the same event sits also the home click (ticket K-032): Rocket.Chat
   * 8.9 writes every navigation with `history.pushState` and afterwards triggers itself
   * a PopStateEvent (client/router/index.tsx, measured). If the address then
   * carries no search state anymore, the home page is reached — the search in the
   * main area ends and the cards return.
   */
  const onPopState = (): void => {
    if (disposed) return;
    // Back and forward also decide about the administration in the content area
    // (K-077). A history jump brings an address and no noted path:
    // it alone decides whether the view stands (K-080).
    adminViewPath = undefined;
    flushAdminView();
    const search = carriedSearch();
    generation += 1;
    const frame = homeFrame;
    const onHome = onHomeRoute();
    if (frame !== undefined && onHome && search.length === 0) {
      closeHomeSearch();
      return;
    }
    // Without a search state in the address there is nothing to note: "" means "search
    // stands open, without a term" and would let flushPendingHome hang an empty
    // frame into the next anchor (K-057). undefined means: no frame.
    // The empty state only renderHome and writeAddress set — there one stands.
    // Only on the home page: a search key on another address (for instance
    // a shared link to /admin/…?q=…) does not belong in the main area
    // (finding of the consequence review, K-077).
    lastHomeSearch = onHome && search.length > 0 ? search : undefined;
    if (frame === undefined) {
      // Back into the search that was just ended: its state still stands in
      // the address (the home click places an entry above it).
      if (onHome && search.length > 0) openState(search, true);
      return;
    }
    if (!onHome) return;
    sendMessage(frame, { type: "rc-search:state", search, generation });
  };
  win.addEventListener("popstate", onPopState);

  /**
   * Keeps the header in order: search field off, magnifier icon in its place.
   * Runs at start, at every DOM wave of the observer and on an
   * explicitly set mode.
   */
  const attach = (): void => {
    attachHeader(doc, config.language);
    mountNavButton();
    syncAdminEntry();
    const inputs = findSearchInputs(doc);
    if (inputs.length > 0 && navGroup(doc) !== undefined) {
      // The bar carries the icon; a floating button beside it would be a
      // second way for the same search.
      doc.querySelectorAll(`.${FLOATING_CLASS}`).forEach((node) => node.remove());
    }
    if (navGroup(doc) === undefined) createFloatingButton(doc);
    report(inputs.length > 0);
  };

  // Debounced: a rebuild of the client produces many mutations, and attach() as
  // flushPendingHome() run over the whole document (finding of the review
  // 03.12.2026: the debouncing had been lost in the rebuild).
  let observerTimer: ReturnType<typeof win.setTimeout> | undefined;
  const observer = new MutationObserver(() => {
    if (disposed || observerTimer !== undefined) return;
    observerTimer = win.setTimeout(() => {
      observerTimer = undefined;
      if (disposed) return;
      attach();
      flushPendingHome();
      flushAdminView();
    }, 50);
  });
  observer.observe(doc.documentElement, { childList: true, subtree: true });

  attach();

  // A shared link (/home?q=…&rooms=…) opens the search directly in the anchor,
  // with all filters. On the home page the anchor can still be missing; the
  // intent stays and is redeemed as soon as it appears.
  //
  // Since 2.0.0 the state of a reload is carried in the history entry. An old
  // link still names it in the address: it is taken once — the request that
  // delivered it is logged anyway — and the address is cleaned in the same beat,
  // so that every later request of this page carries nothing.
  const legacy = legacySearch(win.location.search);
  // The standalone page and the start path hand the state over across the
  // document change (2.0.0): the address of that navigation must not carry it.
  //
  // A view alone opens nothing (K-057), but `view=admin` is an exception: the
  // administration in the content area (K-077) lives in the frame, and its
  // address names no content — without this the view would not come back on a
  // reload.
  const viewOnly = new URLSearchParams(win.location.search).get("view") === "admin" ? "view=admin" : "";
  const initialSearch =
    carriedSearch() || backedUpSearch() || legacy || takeHandoff(win.sessionStorage) || viewOnly;
  if (legacy.length > 0) {
    try {
      // `kept` stays empty: the legacy state names content only, and a non-empty
      // `kept` would delete `view` — the one key an old link needs to keep.
      writeCarried(win.history, win.location, initialSearch, false, []);
    } catch {
      // Without history the old link still opens the search once.
    }
  }
  let wantsOpen = false;
  try {
    wantsOpen = win.sessionStorage.getItem(OPEN_FLAG) === "1";
    if (wantsOpen) win.sessionStorage.removeItem(OPEN_FLAG);
  } catch {
    wantsOpen = false;
  }
  if (initialSearch.length > 0 && onHomeRoute()) {
    openState(initialSearch, true);
  } else if (wantsOpen && onHomeRoute()) {
    // The click from another page: the search belongs in the main area,
    // even without a term.
    openState("", true);
  }
  // K-077: the administration in the content area of an administration page stands in the
  // address and comes back from it on reload. The area is only
  // drawn first; `flushAdminView` tries it and the observer repeats it.
  // K-080: the address alone decides — a noted yes would survive the
  // client's area change, which comes without popstate.
  flushAdminView();

  // Load the configuration afterwards; until then the default values apply (overlay,
  // button). An error changes nothing about that. The login goes along: the person's
  // language stands in the answer only with it (ticket K-030) — the loader fetches
  // it beforehand as its own token, not as the Rocket.Chat token. The exchange
  // is limited: if it hangs, the loader continues to work with the state that it
  // already has, instead of waiting for the configuration (finding of the security
  // review 03.12.2026: the fetch without a time limit blocked).
  const tokensForConfig = async (): Promise<Tokens> => {
    let timer: ReturnType<typeof win.setTimeout> | undefined;
    const limit = new Promise<Tokens>((resolve) => {
      timer = win.setTimeout(() => resolve(sessions.current()), CONFIG_WAIT_MS);
    });
    try {
      return await Promise.race([sessions.ensure(), limit]);
    } finally {
      if (timer !== undefined) win.clearTimeout(timer);
    }
  };
  const loadConfig = deps.fetchConfig ?? (async () => ({}));
  void Promise.resolve()
    .then(tokensForConfig)
    .then((tokens) => loadConfig(tokens))
    .then((remote) => {
      if (disposed) return;
      config = { ...config, ...remote };
      // A mode change can make the floating button superfluous.
      attach();
      // The mode arrived after a click that had to fall back to the default:
      // the search then stands in the overlay although it belongs in the main
      // area. Move it there now (measured 09.12.2026 — a slow configuration
      // answer turned the main area into an overlay).
      if (config.displayMode === "home" && overlay !== undefined && overlaySearch !== undefined && onHomeRoute()) {
        const search = overlaySearch;
        closeOverlay();
        openHome(search);
      }
      finishConfig();
    })
    .catch(() => {
      finishConfig();
    });

  const handle: LoaderHandle = {
    get config() {
      return config;
    },
    setConfig(next) {
      config = { ...config, ...next };
      // An explicitly set mode decides immediately; waiting for the service's
      // answer would be a detour here. For other fields it stays
      // authoritative.
      if (next.displayMode !== undefined) finishConfig();
      attach();
    },
    open(q) {
      open(q ?? "");
    },
    dispose() {
      disposed = true;
      clearPendingHome();
      // The frame in the anchor hangs on a node of the client; it must go along,
      // otherwise a dead page stays in the main area.
      homeFrame?.remove();
      lastHomeSearch = undefined;
      homeFrame = undefined;
      if (configWaitTimer !== undefined) {
        clearTimeout(configWaitTimer);
        configWaitTimer = undefined;
      }
      observer.disconnect();
      if (renewTimer !== undefined) {
        win.clearTimeout(renewTimer);
        renewTimer = undefined;
      }
      win.removeEventListener("keydown", onKeydown);
      win.removeEventListener("message", onMessage);
      win.removeEventListener("popstate", onPopState);
      closeOverlay();
      clearAdminView();
      removeAdminEntries(doc);
      doc.querySelectorAll(`.${NAV_BUTTON_CLASS}, .${FLOATING_CLASS}`).forEach((node) => node.remove());
      doc.querySelectorAll(`[${HEADER_HIDDEN_ATTR}]`).forEach((node) => node.removeAttribute(HEADER_HIDDEN_ATTR));
      clearFillMarks();
      delete guard.__rcSearchHandle;
    },
  };
  guard.__rcSearchHandle = handle;
  return handle;
}
