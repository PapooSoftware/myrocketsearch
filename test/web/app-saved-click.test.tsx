// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German interface strings of the page under test.

/**
 * A search reaches the saved list only through "Suche speichern" (1.1.0 point 12).
 *
 * The page used to save every search about a second after it ran; that path is
 * gone. What is checked here: no write without a click — not after the delay of
 * the removed timer, not after a new search —, exactly one write per click, and
 * the catch-up after a rejected click replays the clicked scope, not the one on
 * screen. The agent path (a finished run attaches its history by itself) is not
 * touched by the page and is covered by src/agent and test/agent.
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
  suggestions: false,
};

const RESULT = {
  total: 1,
  hits: [
    {
      id: "m1",
      room: { id: "r1", name: "Channel one" },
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

let host: HTMLElement | undefined;
let savedWrites: Array<Record<string, unknown>> = [];
let savedStatus = 200;

function entryOf(state: Record<string, unknown>, id: string): Record<string, unknown> {
  return {
    id,
    ...state,
    createdAt: "2026-12-03T09:00:00.000Z",
    updatedAt: "2026-12-03T09:00:00.000Z",
    lastSeen: "2026-12-03T09:00:00.000Z",
  };
}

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
      if (url.includes("/api/search/suggest")) return json({ terms: [], typed: 0, tookMs: 9 });
      if (url.includes("/api/search")) return json(RESULT);
      if (url.includes("/api/admin/me")) return json({ admin: false });
      if (url.includes("/api/saved")) {
        if (init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as { state: Record<string, unknown> };
          savedWrites.push(body.state);
          if (savedStatus !== 200) return json({ message: "Session invalid or expired." }, savedStatus);
          return json({ entry: entryOf(body.state, `s${savedWrites.length}`) });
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

/** Lets the page run until the search has answered; effects arrive ~100 ms delayed in jsdom. */
async function settle(): Promise<void> {
  for (let step = 0; step < 20; step += 1) {
    await tick(100);
    if (host?.querySelector(".rcs-hit") !== null && host?.querySelector(".rcs-hit") !== undefined) return;
  }
}

async function show(query = "/?q=invoice", getTokens = () => ({ userId: "u1", token: "rcs1.ok" })): Promise<HTMLElement> {
  window.history.replaceState(null, "", query);
  host = document.createElement("div");
  document.body.appendChild(host);
  render(h(App, { basePath: "", getTokens }), host);
  await settle();
  return host;
}

function saveButton(): HTMLButtonElement {
  const button = host?.querySelector<HTMLButtonElement>(".rcs-savednew");
  expect(button, "the save button stands in the block").not.toBeNull();
  return button as HTMLButtonElement;
}

async function clickSave(): Promise<void> {
  await act(async () => {
    saveButton().click();
    await vi.advanceTimersByTimeAsync(0);
  });
}

describe("Saving a search", () => {
  beforeEach(() => {
    savedWrites = [];
    savedStatus = 200;
    stubFetch();
    vi.useFakeTimers();
  });

  afterEach(() => {
    if (host !== undefined) render(null, host);
    host = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("saves nothing without a click, even long after the search ran", async () => {
    const container = await show();
    expect(container.querySelector(".rcs-hit"), "the search answered").not.toBeNull();

    // Far past the 800 ms of the removed timer, plus a state change of its own.
    await tick(5_000);

    expect(savedWrites, "no write without a click").toEqual([]);
    expect(container.querySelectorAll(".rcs-saveditem"), "the list stays empty").toHaveLength(0);
  });

  it("saves the current search once through the button", async () => {
    const container = await show();
    await clickSave();

    expect(savedWrites, "one write per click").toHaveLength(1);
    expect(savedWrites[0]?.q).toBe("invoice");
    const items = container.querySelectorAll(".rcs-saveditem");
    expect(items, "the entry appears in the list").toHaveLength(1);
    expect(items[0]?.textContent).toContain("invoice");
  });

  it("does not save a second search that arrives through the address", async () => {
    await show();
    await clickSave();
    expect(savedWrites).toHaveLength(1);

    // The loader reports a new state (back/forward, shared link) — exactly the
    // state change the removed effect used to save.
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent("rc-search:apply", { detail: { search: "q=second" } }),
      );
    });
    await tick(5_000);

    expect(savedWrites, "the new search is not saved by itself").toHaveLength(1);
    expect(savedWrites[0]?.q, "the written scope is the clicked one").toBe("invoice");
  });

  it("leaves the mark off an entry once the person searches on", async () => {
    // "Refresh search" and the highlight belong to the entry that matches the
    // address. The marked entry is found by its refresh button.
    const container = await show();
    await clickSave();
    expect(container.querySelector("[data-rcs-saved-refresh]"), "the saved entry is marked").not.toBeNull();

    await act(async () => {
      window.dispatchEvent(new CustomEvent("rc-search:apply", { detail: { search: "q=second" } }));
    });
    await tick(300);

    expect(container.querySelector("[data-rcs-saved-refresh]"), "the mark follows the address").toBeNull();
  });

  it("offers no save without a term and without a filter, and names the reason", async () => {
    const container = await show("/?");
    const button = saveButton();
    expect(button.disabled, "the button is off").toBe(true);
    expect(button.getAttribute("title"), "the reason stands on the button").toBe(
      "Nichts zu speichern – Begriff oder Filter fehlt.",
    );
    expect(button.textContent, "the reason is readable for screen readers").toContain("Begriff oder Filter fehlt");

    await clickSave();
    expect(savedWrites, "nothing to save").toEqual([]);
    expect(container.querySelector(".rcs-saveditem"), "no empty entry").toBeNull();
  });

  it("offers the save with a filter and without a term", async () => {
    // A filter alone is a search worth keeping — exactly the entry that the
    // label names by its question (point 13).
    await show("/?has=file");
    expect(saveButton().disabled, "a filter is enough to save").toBe(false);
    await clickSave();
    expect(savedWrites, "the filtered search is written").toHaveLength(1);
    expect(savedWrites[0]?.hasFile).toBe(true);
  });

  it("does not catch up a rejected save for another person", async () => {
    savedStatus = 401;
    await show();
    await clickSave();
    expect(savedWrites, "the clicked save is rejected").toHaveLength(1);

    // Same tab, same page: the loader delivered a session of another person.
    savedStatus = 200;
    render(
      h(App, { basePath: "", getTokens: () => ({ userId: "u2", token: "rcs1.other" }) }),
      host as HTMLElement,
    );
    await tick(300);
    window.dispatchEvent(new CustomEvent("rc-search:refresh"));
    await tick(2_000);

    expect(savedWrites, "the remembered scope belongs to somebody else").toHaveLength(1);
  });
});
