// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: the German heading of the administration view as data.

/**
 * The search page carries no way into the administration (1.1.0, point 14).
 * The administration is reached through Rocket.Chat's own administration menu
 * (the loader's entry, card K-077) or its address; a button in the search header
 * only showed the people with the role that there is more behind the search.
 * The administration view itself stays reachable by its address; the absence of
 * the button is proved in the browser (own/e2e/admin.spec.ts) — in jsdom the
 * header did not render the role-dependent button even with the role granted, so
 * a unit test here would pass against the old code as well.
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

let host: HTMLElement | undefined;

function stubFetch(admin: boolean): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const url = String(input);
      let body: unknown = {};
      if (url.includes("/api/client/config")) body = config;
      else if (url.includes("/api/search")) body = { total: 0, hits: [], facets: { rooms: [], authors: [] }, warnings: [], tookMs: 1 };
      else if (url.includes("/api/admin/me")) body = { admin };
      else if (url.includes("/api/saved")) body = { entries: [] };
      else if (url.includes("/api/agent/config")) body = { enabled: false };
      else if (url.includes("/api/status")) body = { lastIndexedAt: null, stream: { lastEventAt: null, idleSeconds: null } };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }),
  );
}

async function openApp(address: string): Promise<void> {
  if (host) render(null, host);
  document.body.innerHTML = "";
  window.history.replaceState(null, "", address);
  host = document.createElement("div");
  document.body.appendChild(host);
  render(h("div", {}, h(App, { basePath: "", getTokens: () => ({ userId: "u-admin", token: "t-admin" }) })), host);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(200);
  });
}

describe("administration view after the header button was removed", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    if (host) render(null, host);
    host = undefined;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("still opens the administration under its address for that person", async () => {
    stubFetch(true);
    await openApp("/rc-search/app/?view=admin");

    expect(["Administration", "Verwaltung"]).toContain(host?.querySelector("h1")?.textContent);
  });
});
