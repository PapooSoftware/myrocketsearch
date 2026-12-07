// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Jump to the cited hit (card K-022).
 *
 * Two cases: the hit already stands in the list, then it is only highlighted. If
 * it does not stand in it (the agent reads more than the one search's list
 * shows), it is loaded and shown as a row — otherwise the click would cause
 * nothing visible.
 */

import { h, render } from "preact";
import { useState } from "preact/hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CITE_EVENT, HitList } from "../../web/app/hits.tsx";
import { createTranslator } from "../../web/app/i18n.ts";
import type { SearchHit, SearchResponse } from "../../web/app/api.ts";

const t = createTranslator("de");

function hit(id: string, overrides: Partial<SearchHit> = {}): SearchHit {
  return {
    id,
    rid: "mrs-own-channel",
    roomName: "mrs-own-channel",
    author: { username: "testperson", name: "Testperson" },
    ts: "2026-11-30T10:00:00.000Z",
    snippet: "A <em>hit</em>",
    hasFile: false,
    isThreadReply: false,
    ...overrides,
  };
}

const result: SearchResponse = {
  total: 1,
  hits: [hit("mrs-hit-1")],
  facets: { rooms: [], authors: [] },
  warnings: [],
  tookMs: 3,
};

let host: HTMLElement | undefined;

async function flush(): Promise<void> {
  // Preact runs effects delayed in jsdom; under load 60 ms were too tight
  // (measured 03.12.2026: the focus test aborted in the parallel run, alone it
  // went through). 200 ms safely cover two rounds of that.
  await new Promise((resolve) => setTimeout(resolve, 200));
}

function show(loadCited?: (id: string) => Promise<SearchHit | undefined>, onContext = vi.fn()): HTMLElement {
  host = document.createElement("div");
  document.body.appendChild(host);
  render(
    h(HitList, {
      t,
      language: "de",
      result,
      context: undefined,
      onContext,
      onLoadMore: () => undefined,
      loadingMore: false,
      loadCited,
    }),
    host,
  );
  return host;
}

function cite(id: string): void {
  window.dispatchEvent(new CustomEvent(CITE_EVENT, { detail: { id } }));
}

/** First wait for the tree's effect, then throw the event. */
async function citeAfterSettled(id: string): Promise<void> {
  await flush();
  cite(id);
  await flush();
}

afterEach(() => {
  // Without unmounting the listener stays on the window: the tree lives on and
  // catches the next test's event as well.
  if (host !== undefined) {
    render(null, host);
    host.remove();
  }
  host = undefined;
});

describe("Jump to the cited hit", () => {
  it("highlights a hit of the list and sets the focus", async () => {
    const loadCited = vi.fn();
    const element = show(loadCited);
    await citeAfterSettled("mrs-hit-1");

    const row = element.querySelector<HTMLElement>('[data-rcs-hit="mrs-hit-1"]');
    expect(row?.classList.contains("rcs-hit--cited")).toBe(true);
    expect(document.activeElement).toBe(row);
    expect(loadCited).not.toHaveBeenCalled();
  });

  it("loads a hit that does not stand in the list", async () => {
    const loadCited = vi.fn(async (id: string) => hit(id, { snippet: "Loaded message" }));
    const element = show(loadCited);
    await citeAfterSettled("mrs-hit-2");

    expect(loadCited).toHaveBeenCalledWith("mrs-hit-2");
    const row = element.querySelector<HTMLElement>('[data-rcs-hit="mrs-hit-2"]');
    expect(row).not.toBeNull();
    expect(row?.classList.contains("rcs-hit--cited")).toBe(true);
    expect(row?.textContent).toContain("Loaded message");
    expect(document.activeElement).toBe(row);
  });

  it("reports when the hit cannot be loaded and lets it be tried again", async () => {
    const loadCited = vi.fn(async () => undefined);
    const element = show(loadCited);
    await citeAfterSettled("mrs-hit-3");

    expect(loadCited).toHaveBeenCalledTimes(1);
    expect(element.querySelector('[data-rcs-hit="mrs-hit-3"]')).toBeNull();
    expect(element.querySelectorAll(".rcs-hit--cited")).toHaveLength(0);
    expect(element.querySelector('[data-rcs-cite-failed="true"]')).not.toBeNull();

    // A second click does not run into the void: the lock falls back.
    await citeAfterSettled("mrs-hit-3");
    expect(loadCited).toHaveBeenCalledTimes(2);
  });

  it("shows the text of the loaded message as text, not as markup", async () => {
    const loadCited = vi.fn(async (id: string) => hit(id, { snippet: "<b>bold</b> and <script>away</script>" }));
    const element = show(loadCited);
    await citeAfterSettled("mrs-hit-5");

    const row = element.querySelector<HTMLElement>('[data-rcs-hit="mrs-hit-5"]');
    expect(row?.querySelector(".rcs-snippet")?.textContent).toContain("<b>bold</b>");
    expect(row?.querySelector(".rcs-snippet b")).toBeNull();
    expect(row?.querySelector("script")).toBeNull();
  });

  it("lets the loaded row open the context", async () => {
    const onContext = vi.fn();
    const loadCited = vi.fn(async (id: string) => hit(id));
    const element = show(loadCited, onContext);
    await citeAfterSettled("mrs-hit-6");

    const button = element.querySelector<HTMLButtonElement>(".rcs-citedrow .rcs-link[aria-expanded]");
    expect(button).not.toBeNull();
    button?.click();
    expect(onContext).toHaveBeenCalledWith("mrs-hit-6");
  });

  it("does not tear the focus back when the frame re-renders", async () => {
    // The frame re-renders on every key press; a new identity of loadCited must
    // not repeat the jump, otherwise the focus jumps back out of the search
    // field into the hit list.
    const scrolled: string[] = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function scrollIntoView(this: Element) {
      scrolled.push(this.getAttribute("data-rcs-hit") ?? "?");
    };
    host = document.createElement("div");
    document.body.appendChild(host);
    const probe = document.createElement("input");
    document.body.appendChild(probe);

    const rerender = { current: (): void => undefined };
    function Harness() {
      const [, setTick] = useState(0);
      rerender.current = () => setTick((value) => value + 1);
      return h(HitList, {
        t,
        language: "de",
        result,
        context: undefined,
        onContext: () => undefined,
        onLoadMore: () => undefined,
        loadingMore: false,
        // Deliberately a new function per render, as in App.
        loadCited: async (id: string) => hit(id),
      });
    }
    render(h(Harness, {}), host);

    try {
      await flush();
      cite("mrs-hit-1");
      await flush();
      expect(scrolled, "scrolled once").toHaveLength(1);

      probe.focus();
      rerender.current();
      await flush();
      await flush();
      expect(document.activeElement, "focus stays in the search field").toBe(probe);
      expect(scrolled, "no second jump").toHaveLength(1);
    } finally {
      Element.prototype.scrollIntoView = original;
      render(null, host);
      host.remove();
      probe.remove();
      host = undefined;
    }
  });

  it("replaces the loaded hit on the next jump", async () => {
    const loadCited = vi.fn(async (id: string) => hit(id));
    const element = show(loadCited);
    await citeAfterSettled("mrs-hit-2");
    await citeAfterSettled("mrs-hit-4");

    expect(element.querySelector('[data-rcs-hit="mrs-hit-2"]')).toBeNull();
    expect(element.querySelector('[data-rcs-hit="mrs-hit-4"]')).not.toBeNull();
  });
});
