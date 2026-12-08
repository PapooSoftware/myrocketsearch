// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German renewal notice and app.loading text as data.

/**
 * Renewing the session after a service restart (ticket K-027).
 *
 * The service keeps its own session tokens (`rcs1.…`) in memory only.
 * After a restart the token in the frame is worthless, the Rocket.Chat token
 * behind it however is still valid. The frame reports the 401 as
 * `rc-search:need-session`, the loader discards its stored token,
 * exchanges anew and sends `rc-search:tokens`; only then does the page repeat
 * the search.
 *
 * Both are checked here: the loader's message including its exceptions (foreign
 * origin, foreign window, throttle of the exchange) and the behaviour of the page
 * (ask once, show the notice with "Erneut versuchen" only after the second 401).
 */

import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../web/app/app.tsx";
import { applyLoaderMessage, postNeedSession } from "../../web/app/session-renew.ts";
import { createSessionClient, SESSION_STORAGE_KEY, type SessionClient } from "../../web/loader/session.ts";
import { startLoader, OVERLAY_ATTR, type LoaderHandle } from "../../web/loader/index.ts";

/* ---------------------------------------------------- Message to the loader */

describe("Request to the loader", () => {
  it("sends only the type to the origin of the parent window", () => {
    // No credentials in the message: they lie in the loader's localStorage,
    // and the page does not know them in the case of its own hostname.
    const sent: Array<{ message: unknown; origin: string }> = [];
    const parent = { postMessage: (message: unknown, origin: string) => sent.push({ message, origin }) };

    postNeedSession(parent, "https://chat.example.org");

    expect(sent).toEqual([{ message: { type: "rc-search:need-session" }, origin: "https://chat.example.org" }]);
  });
});

describe("Answer of the loader", () => {
  it("takes over the credentials and asks for a repetition", () => {
    const tokens: { userId?: string; token?: string } = { userId: "u1", token: "rcs1.alt" };

    const answer = applyLoaderMessage(tokens, {
      type: "rc-search:tokens",
      userId: "u1",
      token: "rcs1.neu",
    });

    expect(tokens).toEqual({ userId: "u1", token: "rcs1.neu" });
    expect(answer, "the search is repeated").toBe(true);
  });

  it("repeats an answer without credentials as well", () => {
    // No Rocket.Chat token any more: the loader cannot exchange and sends
    // nothing. Without the repetition the page would stay silent — the notice with
    // "Erneut versuchen" would never come into being (finding of the self-check, K-027).
    const tokens: { userId?: string; token?: string } = { userId: "u1", token: "rcs1.alt" };

    const answer = applyLoaderMessage(tokens, { type: "rc-search:tokens", userId: undefined, token: undefined });

    expect(tokens, "nothing overwritten").toEqual({ userId: "u1", token: "rcs1.alt" });
    expect(answer, "here as well the search is repeated").toBe(true);
  });

  it("leaves foreign messages alone", () => {
    const tokens: { userId?: string; token?: string } = { userId: "u1", token: "rcs1.alt" };

    expect(applyLoaderMessage(tokens, { type: "rc-search:focus" })).toBe(false);
    expect(applyLoaderMessage(tokens, null)).toBe(false);
    expect(tokens).toEqual({ userId: "u1", token: "rcs1.alt" });
  });
});

/* ------------------------------------------------------- Session client */

interface Answer {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  json(): Promise<unknown>;
}

function answer(status: number, body: unknown, headers?: Record<string, string>): Answer {
  return {
    ok: status >= 200 && status < 300,
    status,
    ...(headers !== undefined
      ? { headers: { get: (name: string) => headers[name.toLowerCase()] ?? null } }
      : {}),
    json: async () => body,
  };
}

describe("Session client: lock and throttle", () => {
  let calls: Array<{ method: string }>;
  let clock = 1_000;

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    calls = [];
    clock = 1_000;
    window.localStorage.setItem("Meteor.userId", "u1");
    window.localStorage.setItem("Meteor.loginToken", "MeteorToken");
  });

  function client(handler: (call: { method: string }) => Answer): SessionClient {
    return createSessionClient({
      basePath: "/rc-search",
      localStorage: window.localStorage,
      sessionStorage: window.sessionStorage,
      now: () => clock,
      fetchImpl: async (_url, init) => {
        const call = { method: init?.method ?? "GET" };
        calls.push(call);
        return handler(call);
      },
    });
  }

  function posts(): number {
    return calls.filter((call) => call.method === "POST").length;
  }

  it("releases the lock after a rejected exchange only on an explicit request", async () => {
    // After a restart of the service the first exchange is rejected, because the
    // service is not ready yet; the Rocket.Chat token itself stays valid.
    // Without the release the page would stay without a session for five seconds.
    let attempt = 0;
    const sessions = client((call) => {
      if (call.method !== "POST") return answer(204, undefined);
      attempt += 1;
      return attempt === 1
        ? answer(503, { message: "Service starting" })
        : answer(200, { token: "rcs1.neu", userId: "u1", expiresAt: 2_000_000 });
    });

    expect(await sessions.ensure(), "the first exchange fails").toEqual({ userId: "u1", token: "MeteorToken" });
    expect(await sessions.renew(), "the lock holds the second attempt back").toEqual({
      userId: "u1",
      token: "MeteorToken",
    });
    expect(posts(), "no second exchange within the lock").toBe(1);

    expect(await sessions.renew({ force: true }), "the page's request releases the lock").toEqual({
      userId: "u1",
      token: "rcs1.neu",
    });
    expect(posts()).toBe(2);
  });

  it("does not bypass the throttle of the exchange, not even on an explicit request", async () => {
    // 429 of the route (10 exchange attempts per person and minute): the reported
    // waiting time applies, a second attempt only comes afterwards. It is longer than
    // the short lock after a rejected exchange — otherwise the test would only
    // prove the old lock.
    const sessions = client(() => answer(429, { message: "Too many session requests" }, { "retry-after": "600" }));

    expect(await sessions.ensure()).toEqual({ userId: "u1", token: "MeteorToken" });
    expect(posts()).toBe(1);

    clock += 10_000;
    expect(await sessions.renew({ force: true }), "no exchange before the reported time has passed").toEqual({
      userId: "u1",
      token: "MeteorToken",
    });
    expect(posts(), "the throttle stays").toBe(1);

    clock += 600_000;
    await sessions.renew({ force: true });
    expect(posts(), "after the reported time the way is free").toBe(2);
  });

  it("keeps the short lock after a 429 without a reported time", async () => {
    // The service does not set a Retry-After header today (src/header/routes.ts);
    // then the short lock applies. Without it every click would run straight
    // back into the throttle.
    const sessions = client(() => answer(429, { message: "Too many session requests" }));

    expect(await sessions.ensure()).toEqual({ userId: "u1", token: "MeteorToken" });
    clock += 2_000;
    await sessions.renew({ force: true });
    expect(posts(), "no exchange within the lock").toBe(1);

    clock += 4_000;
    await sessions.renew({ force: true });
    expect(posts(), "after the lock the way is free").toBe(2);
  });
});

/* ------------------------------------------------------------------ Loader */

interface GlobalWithLoader {
  __rcSearchLoaded?: boolean;
  __rcSearchHandle?: LoaderHandle;
}

const HOME_ANCHOR_DOM = '<div id="rc-search-root"></div>';

let handle: LoaderHandle | undefined;

/** The frame that the loader places into the anchor. */
function homeFrame(): HTMLIFrameElement {
  return document.querySelector<HTMLIFrameElement>("#rc-search-root iframe[data-rc-search-home]") as HTMLIFrameElement;
}

/** Replaces the frame's window so that postMessage becomes observable. */
function watchFrame(frame: HTMLIFrameElement): Array<Record<string, unknown>> {
  const seen: Array<Record<string, unknown>> = [];
  const target = { postMessage: (data: Record<string, unknown>) => seen.push(data) };
  Object.defineProperty(frame, "contentWindow", { configurable: true, value: target });
  return seen;
}

function fakeSessions(overrides: Partial<SessionClient> = {}): SessionClient {
  const tokens = { userId: "u1", token: "rcs1.alt" };
  return {
    current: () => tokens,
    expiresAt: () => Date.now() + 900_000,
    ensure: async () => tokens,
    renew: async () => ({ userId: "u1", token: "rcs1.neu" }),
    revoke: async () => undefined,
    ...overrides,
  };
}

function start(sessions: SessionClient, displayMode = "home"): LoaderHandle {
  handle = startLoader({
    doc: document,
    win: window,
    basePath: "/rc-search",
    fetchConfig: async () => ({ displayMode }),
    reportAnchor: () => undefined,
    sessions,
  });
  return handle;
}

/** Reports to the loader like the page inside the anchor. */
function needSession(frame: HTMLIFrameElement, source: unknown = frame.contentWindow): void {
  window.dispatchEvent(
    new MessageEvent("message", {
      data: { type: "rc-search:need-session" },
      origin: window.location.origin,
      source: source as MessageEventSource,
    }),
  );
}

describe("Loader: request for a new session token", () => {
  beforeEach(() => {
    document.body.innerHTML = HOME_ANCHOR_DOM;
    window.history.replaceState(null, "", "/home");
    const global = window as unknown as GlobalWithLoader;
    delete global.__rcSearchLoaded;
    delete global.__rcSearchHandle;
  });

  afterEach(() => {
    handle?.dispose();
    handle = undefined;
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("discards the stored token, exchanges anew and sends the result", async () => {
    const renew = vi.fn(async () => ({ userId: "u1", token: "rcs1.neu" }));
    const loader = start(fakeSessions({ renew }));
    loader.open("invoice");
    const frame = homeFrame();
    const seen = watchFrame(frame);

    needSession(frame);

    await vi.waitFor(() => {
      expect(seen).toContainEqual({ type: "rc-search:tokens", userId: "u1", token: "rcs1.neu" });
    });
    expect(renew, "the request releases the lock of the exchange").toHaveBeenCalledWith({ force: true });
  });

  it("listens only to its own frame in its own origin", async () => {
    const renew = vi.fn(async () => ({ userId: "u1", token: "rcs1.neu" }));
    const loader = start(fakeSessions({ renew }));
    loader.open("invoice");
    const frame = homeFrame();
    watchFrame(frame);

    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "rc-search:need-session" },
        origin: "https://foreign.example.org",
        source: frame.contentWindow as unknown as MessageEventSource,
      }),
    );
    needSession(frame, { postMessage: () => undefined });

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(renew, "neither foreign origin nor foreign window").not.toHaveBeenCalled();
  });

  it("sends the known state when the exchange fails", async () => {
    const loader = start(
      fakeSessions({
        renew: async () => {
          throw new Error("service not reachable");
        },
      }),
    );
    loader.open("invoice");
    const frame = homeFrame();
    const seen = watchFrame(frame);

    needSession(frame);

    await vi.waitFor(() => {
      expect(seen).toContainEqual({ type: "rc-search:tokens", userId: "u1", token: "rcs1.alt" });
    });
  });

  it("listens to the frame in the overlay as well", async () => {
    // In the overlay there is no anchor frame: the request must arrive anyway.
    // (In home mode a click outside the start page deliberately goes to
    // /home, hence overlay mode here.)
    window.history.replaceState(null, "", "/channel/general");
    // Without an anchor in the document (the anchor forces home mode).
    document.body.innerHTML = "";
    const renew = vi.fn(async () => ({ userId: "u1", token: "rcs1.neu" }));
    const loader = start(fakeSessions({ renew }), "overlay");
    loader.open("invoice");
    // The overlay frame only comes into being once the display configuration is there.
    await vi.waitFor(() => {
      expect(document.querySelector(`[${OVERLAY_ATTR}] iframe`), "the overlay frame stands").not.toBeNull();
    });
    const frame = document.querySelector<HTMLIFrameElement>(`[${OVERLAY_ATTR}] iframe`) as HTMLIFrameElement;
    const seen = watchFrame(frame);

    needSession(frame);

    await vi.waitFor(() => {
      expect(seen).toContainEqual({ type: "rc-search:tokens", userId: "u1", token: "rcs1.neu" });
    });
    expect(renew).toHaveBeenCalledWith({ force: true });
  });
});

/* -------------------------------------------------------------------- Page */

const config = {
  displayMode: "home",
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
  suggestions: false,
};

const RESULT = {
  total: 1,
  hits: [
    {
      id: "m1",
      rid: "r1",
      roomName: "Channel",
      author: { username: "anna" },
      ts: "2026-11-30T09:00:00.000Z",
      snippet: "invoice checked",
      hasFile: false,
      isThreadReply: false,
    },
  ],
  facets: { rooms: [], authors: [] },
  warnings: [],
  tookMs: 3,
};

/** The saved entry the mock reports back after a write. */
const SAVED_ENTRY = {
  id: "s1",
  q: "invoice",
  rooms: [],
  authors: [],
  authorsFree: [],
  after: "",
  before: "",
  hasFile: false,
  threads: "include",
  sort: "newest",
  createdAt: "2026-12-03T09:00:00.000Z",
  updatedAt: "2026-12-03T09:00:00.000Z",
  lastSeen: "2026-12-03T09:00:00.000Z",
};

let host: HTMLElement | undefined;
let searchStatus = 401;
let searches = 0;
let savedStatus = 200;
let savedWrites = 0;
/** The term of every write, in order — the catch-up must replay the clicked one. */
let savedScopes: string[] = [];

function stubFetch(): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      // No real Response: under fake timers `response.text()` hangs on undici's
      // stream pump and never resolves.
      const json = (body: unknown, status = 200): Response =>
        ({
          ok: status >= 200 && status < 300,
          status,
          json: async () => body,
          text: async () => JSON.stringify(body),
          headers: new Headers({ "content-type": "application/json" }),
        }) as unknown as Response;
      if (url.includes("/api/client/config")) return json(config);
      // Before the search: the path of the suggestions starts with that of the search.
      if (url.includes("/api/search/suggest")) return json({ terms: [], typed: 0, tookMs: 9 });
      if (url.includes("/api/search")) {
        searches += 1;
        return searchStatus === 200 ? json(RESULT) : json({ message: "Session invalid or expired." }, 401);
      }
      if (url.includes("/api/admin/me")) return json({ admin: false });
      if (url.includes("/api/saved")) {
        if (init?.method === "POST") {
          savedWrites += 1;
          const body = JSON.parse(String(init.body)) as { state: { q: string } };
          savedScopes.push(body.state.q);
          // A rejected write answers like an expired session; the page catches
          // up once after the renewal.
          return savedStatus === 200
            ? json({ entry: { ...SAVED_ENTRY, q: body.state.q } })
            : json({ message: "Session invalid or expired." }, 401);
        }
        return json({ entries: [] });
      }
      if (url.includes("/api/agent/config")) return json({ enabled: false });
      if (url.includes("/api/status")) return json({ lastIndexedAt: null, stream: { lastEventAt: null, idleSeconds: null } });
      return json({});
    }),
  );
}

async function tick(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/**
 * Lets the page work until a search has answered. Preact's effects run delayed in
 * jsdom via a timer (no requestAnimationFrame), the answer afterwards in a
 * microtask — a single fixed jump therefore lands sometimes before and sometimes
 * after it.
 */
async function settle(previousSearches = -1): Promise<void> {
  for (let step = 0; step < 20; step += 1) {
    await tick(100);
    if (searches > previousSearches && !(host?.textContent ?? "").includes("Suche läuft")) return;
  }
}

/** Lets the page work until `check` holds, at most three seconds of page time. */
async function until(check: () => boolean): Promise<void> {
  for (let step = 0; step < 30; step += 1) {
    if (check()) return;
    await tick(100);
  }
}

async function show(onNeedSession?: () => void): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.appendChild(host);
  render(
    h(App, {
      basePath: "",
      getTokens: () => ({ userId: "u1", token: "rcs1.abgelaufen" }),
      ...(onNeedSession !== undefined ? { onNeedSession } : {}),
    }),
    host,
  );
  await settle();
  return host;
}

/** The loader sends a fresh token; main.tsx turns it into this event. */
function refresh(): void {
  window.dispatchEvent(new CustomEvent("rc-search:refresh"));
}

describe("Page: renewing the session", () => {
  beforeEach(() => {
    searchStatus = 401;
    searches = 0;
    savedStatus = 200;
    savedWrites = 0;
    savedScopes = [];
    stubFetch();
    vi.useFakeTimers();
    window.history.replaceState(null, "", "/?q=invoice");
  });

  afterEach(() => {
    if (host !== undefined) render(null, host);
    host = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("asks the loader once instead of once per request", async () => {
    const asked: number[] = [];
    const container = await show(() => asked.push(searches));

    expect(asked, "the first 401 asks the loader").toHaveLength(1);
    // The loader's answer comes as an event; the search runs again and
    // fails again. A second attempt must not trigger a second call.
    refresh();
    await settle(1);

    expect(asked, "one request per session, not per request").toHaveLength(1);
    expect(searches, "the search was repeated").toBeGreaterThanOrEqual(2);
    expect(container.textContent, "notice only when the exchange fails as well").toContain(
      "Bitte in Rocket.Chat anmelden",
    );
    expect(container.querySelector(".rcs-notice-retry"), "notice with a button").not.toBeNull();
  });

  it("triggers the exchange once more with 'Erneut versuchen'", async () => {
    const asked: string[] = [];
    const container = await show(() => asked.push("ask"));
    expect(asked, "the first 401 asks the loader").toHaveLength(1);
    refresh();
    await settle(1);

    const button = container.querySelector<HTMLButtonElement>(".rcs-notice-retry");
    expect(button, "the button stands in the notice").not.toBeNull();
    expect(button?.textContent).toBe("Erneut versuchen");
    button?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await tick(10);

    expect(asked, "one further attempt per click").toHaveLength(2);
    expect(container.querySelector(".rcs-notice-retry"), "the notice stays on a click").not.toBeNull();
  });

  it("shows the notice without a button when there is no loader", async () => {
    const container = await show();

    expect(container.textContent).toContain("Bitte in Rocket.Chat anmelden");
    expect(container.querySelector(".rcs-notice-retry"), "without a loader there is nothing to trigger").toBeNull();
  });

  it("shows the notice when the loader does not answer at all", async () => {
    // Two frames without a loader (the page in a foreign iframe) and
    // operation with its own hostname: the request goes nowhere. After the deadline
    // the notice stands instead of an empty area (check 5.2, K-027).
    const asked: string[] = [];
    const container = await show(() => asked.push("ask"));
    expect(asked, "the request is made").toHaveLength(1);

    await tick(11_000);

    expect(container.textContent, "no empty area").toContain("Bitte in Rocket.Chat anmelden");
    expect(container.querySelector(".rcs-notice-retry"), "a repetition is possible").not.toBeNull();
  });

  it("asks again on the next restart after a successful search", async () => {
    // The reset in app.tsx (sessionAsked/sessionFailed) hangs on a single
    // assignment; without it the second service restart in the same
    // tab would immediately show the notice instead of renewing silently.
    const asked: string[] = [];
    const container = await show(() => asked.push("ask"));
    expect(asked).toHaveLength(1);

    searchStatus = 200;
    refresh();
    await settle(1);
    expect(container.querySelector(".rcs-hit"), "the search was successful").not.toBeNull();

    // Second restart: ask first (no notice), then fail.
    searchStatus = 401;
    refresh();
    await settle(2);
    expect(asked, "the new attempt asks again").toHaveLength(2);
    expect(container.querySelector(".rcs-notice-retry"), "no notice yet").toBeNull();

    refresh();
    await settle(3);
    expect(container.querySelector(".rcs-notice-retry"), "now with a button").not.toBeNull();
  });

  it("repeats the search after rc-search:refresh and shows the hits", async () => {
    const container = await show();
    expect(container.querySelector(".rcs-hit"), "no hit at first").toBeNull();
    expect(searches, "one search has run").toBeGreaterThanOrEqual(1);

    searchStatus = 200;
    refresh();
    await settle(1);

    expect(container.querySelector(".rcs-hit"), "the hits are there").not.toBeNull();
    expect(container.textContent, "no login notice any more").not.toContain("Bitte in Rocket.Chat anmelden");
  });

  it("catches up a save the person triggered, with the clicked scope", async () => {
    // A search saves itself no more (1.1.0 point 12); the write happens on the
    // click of "Suche speichern". Is that write rejected with 401, it is caught up
    // once after the renewal — with the scope of the click, not with whatever
    // stands on screen by then.
    searchStatus = 200;
    savedStatus = 401;
    const container = await show();
    await tick(1_000);
    expect(savedWrites, "no write without a click").toBe(0);

    await act(async () => {
      (container.querySelector(".rcs-savednew") as HTMLButtonElement).click();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(savedWrites, "the clicked save is rejected").toBe(1);

    // The person navigates on while the write is rejected.
    await act(async () => {
      window.dispatchEvent(new CustomEvent("rc-search:apply", { detail: { search: "q=other" } }));
    });
    await until(() => searches > 1);

    savedStatus = 200;
    refresh();
    await until(() => savedWrites > 1);
    expect(savedScopes, "the catch-up repeats the clicked scope").toEqual(["invoice", "invoice"]);

    refresh();
    await tick(1_000);
    expect(savedWrites, "no further write after that").toBe(2);
  });
});
