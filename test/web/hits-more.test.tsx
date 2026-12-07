// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German dictionary texts (results.*) as data.

/**
 * Loading more on scroll (card K-036).
 *
 * jsdom knows no IntersectionObserver. The replacement below collects the
 * observers and can be triggered by hand — the way the browser does it when
 * scrolling to the end of the list.
 */

import { h, render } from "preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CITE_EVENT, HitList, type HitListProps, type MoreResult } from "../../web/app/hits.tsx";
import { createTranslator } from "../../web/app/i18n.ts";
import type { SearchHit, SearchResponse } from "../../web/app/api.ts";

const t = createTranslator("de");

function hit(id: string): SearchHit {
  return {
    id,
    rid: "mrs-own-channel",
    roomName: "mrs-own-channel",
    author: { username: "testperson", name: "Testperson" },
    ts: "2026-11-30T10:00:00.000Z",
    snippet: "A <em>hit</em>",
    hasFile: false,
    isThreadReply: false,
  };
}

function list(nextCursor?: string): SearchResponse {
  return {
    total: 60,
    hits: [hit("mrs-hit-1"), hit("mrs-hit-2")],
    facets: { rooms: [], authors: [] },
    warnings: [],
    tookMs: 3,
    ...(nextCursor === undefined ? {} : { nextCursor }),
  };
}

interface FakeObserver {
  callback: IntersectionObserverCallback;
  options: IntersectionObserverInit | undefined;
  targets: Element[];
  disconnected: boolean;
}

let observers: FakeObserver[] = [];
/**
 * The browser tells a new observer right away whether the target is in view.
 * jsdom computes no layout; the test therefore switches that off (the default)
 * and on only for the case that needs it.
 */
let reportOnObserve = false;

class Observer {
  private entry: FakeObserver;

  constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
    this.entry = { callback, options, targets: [], disconnected: false };
    observers.push(this.entry);
  }

  observe(target: Element): void {
    this.entry.targets.push(target);
    if (!reportOnObserve) return;
    const entry = this.entry;
    queueMicrotask(() =>
      entry.callback([{ isIntersecting: true, target } as unknown as IntersectionObserverEntry], {} as IntersectionObserver),
    );
  }

  unobserve(target: Element): void {
    this.entry.targets = this.entry.targets.filter((candidate) => candidate !== target);
  }

  disconnect(): void {
    this.entry.disconnected = true;
  }

  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

/** Tells every live observer that its target has come into view. */
function scrollToEnd(): void {
  for (const entry of observers.filter((value) => !value.disconnected)) {
    entry.callback(
      entry.targets.map((target) => ({ isIntersecting: true, target }) as unknown as IntersectionObserverEntry),
      {} as IntersectionObserver,
    );
  }
}

function liveObservers(): FakeObserver[] {
  return observers.filter((entry) => !entry.disconnected);
}

let host: HTMLElement | undefined;

async function flush(): Promise<void> {
  // Preact runs effects delayed in jsdom (roughly 100 to 240 ms).
  await new Promise((resolve) => setTimeout(resolve, 260));
}

/** The list's shared inputs; the test swaps single ones of them. */
function propsFor(
  result: SearchResponse,
  onLoadMore: () => void | Promise<MoreResult>,
  extra: Partial<HitListProps> = {},
): HitListProps {
  return {
    t,
    language: "de",
    result,
    context: undefined,
    onContext: () => undefined,
    onLoadMore,
    loadingMore: false,
    listKey: "search-1",
    ...extra,
  };
}

function show(
  result: SearchResponse,
  onLoadMore: () => void | Promise<MoreResult>,
  extra: Partial<HitListProps> = {},
): HTMLElement {
  host = document.createElement("div");
  document.body.appendChild(host);
  render(h(HitList, propsFor(result, onLoadMore, extra)), host);
  return host;
}

beforeEach(() => {
  observers = [];
  reportOnObserve = false;
  window.IntersectionObserver = Observer as unknown as typeof IntersectionObserver;
});

afterEach(async () => {
  if (host !== undefined) {
    render(null, host);
    host.remove();
    // Preact cleans up effects delayed; without this wait the teardown runs
    // after the jsdom environment has ended ("window is not defined").
    await flush();
  }
  host = undefined;
  delete (window as { IntersectionObserver?: unknown }).IntersectionObserver;
  delete (window as { matchMedia?: unknown }).matchMedia;
});

describe("Loading more on scroll", () => {
  it("loads the next page as soon as the end of the list comes into view", async () => {
    const onLoadMore = vi.fn(() => Promise.resolve("loaded" as const));
    const element = show(list("mrs-page-2"), onLoadMore);
    await flush();

    expect(element.querySelector(".rcs-sentinel"), "the sentinel stands at the end of the list").not.toBeNull();
    expect(liveObservers(), "one observer hangs on the sentinel").toHaveLength(1);
    expect(liveObservers()[0]?.options?.rootMargin, "two screen heights of lead").toContain("200%");
    expect(onLoadMore, "without scrolling nothing is loaded").not.toHaveBeenCalled();

    scrollToEnd();
    expect(onLoadMore, "the end of the list triggers exactly one request").toHaveBeenCalledTimes(1);
  });

  it("shows a loading indicator at the end of the list while loading", async () => {
    const page = list("mrs-page-2");
    const element = show(page, () => Promise.resolve("loaded" as const));
    await flush();
    const loading = propsFor(page, () => Promise.resolve("loaded" as const), { loadingMore: true });

    expect(element.querySelector(".rcs-moreloading"), "no indicator before loading").toBeNull();
    // The frame reports the running load through `loadingMore`.
    render(h(HitList, loading), element);
    await flush();
    expect(element.querySelector(".rcs-moreloading")?.textContent, "the indicator stands at the end").toContain(
      "Weitere Treffer werden geladen",
    );
    // No disabled: the focus stays on the button even while the next page
    // runs (otherwise whoever is here with the keyboard loses it).
    const button = element.querySelector<HTMLButtonElement>(".rcs-more button");
    expect(button?.disabled, "the button stays operable").toBe(false);
    button?.focus();
    expect(document.activeElement, "the focus stays on the button").toBe(button);

    render(h(HitList, { ...loading, loadingMore: false }), element);
    await flush();
    expect(element.querySelector(".rcs-moreloading"), "after loading the indicator is gone").toBeNull();
  });

  it("leaves the button alone after an answer for an old list", async () => {
    // After a filter change the answer of an old list arrives: it is not an
    // error of the new one, the button stays "Weitere Treffer laden".
    const stale = vi.fn(() => Promise.resolve("stale" as const));
    const element = show(list("mrs-page-2"), stale);
    await flush();

    scrollToEnd();
    await flush();
    expect(element.querySelector(".rcs-more button")?.textContent).toContain("Weitere Treffer laden");
  });

  it("sends no second request while the first one runs", async () => {
    let finish: (value: boolean) => void = () => undefined;
    const pending = new Promise<boolean>((resolve) => {
      finish = resolve;
    });
    const onLoadMore = vi.fn(() => pending);
    show(list("mrs-page-2"), onLoadMore);
    await flush();

    scrollToEnd();
    scrollToEnd();
    scrollToEnd();
    expect(onLoadMore, "the running load locks the next one").toHaveBeenCalledTimes(1);

    finish(true);
    await flush();
    // Free again: the end of the list may load again (the list is not yet
    // filled), but again only once per view.
    scrollToEnd();
    expect(onLoadMore, "after the load has ended the next one runs").toHaveBeenCalledTimes(2);
  });

  it("turns the button into 'Erneut versuchen' after an error and stops loading by itself", async () => {
    const onLoadMore = vi.fn(() => Promise.resolve("failed" as const));
    const element = show(list("mrs-page-2"), onLoadMore);
    await flush();

    scrollToEnd();
    await flush();
    const button = element.querySelector<HTMLButtonElement>(".rcs-more button");
    expect(button?.textContent, "the button names the second attempt").toContain("Erneut versuchen");

    scrollToEnd();
    await flush();
    expect(onLoadMore, "a failed attempt does not load again by itself").toHaveBeenCalledTimes(1);

    button?.click();
    await flush();
    expect(onLoadMore, "the button loads again on click").toHaveBeenCalledTimes(2);
  });

  it("catches a rejected request like an error", async () => {
    const onLoadMore = vi.fn(() => Promise.reject(new Error("network")));
    const element = show(list("mrs-page-2"), onLoadMore);
    await flush();

    scrollToEnd();
    await flush();
    expect(element.querySelector<HTMLButtonElement>(".rcs-more button")?.textContent).toContain("Erneut versuchen");
  });

  it("starts at the top again after a new search and loads by itself", async () => {
    const failed = vi.fn(() => Promise.resolve("failed" as const));
    const element = show(list("mrs-page-2"), failed);
    await flush();
    scrollToEnd();
    await flush();
    expect(element.querySelector<HTMLButtonElement>(".rcs-more button")?.textContent).toContain("Erneut versuchen");

    render(
      h(HitList, {
        t,
        language: "de",
        result: list("mrs-new-page-2"),
        context: undefined,
        onContext: () => undefined,
        onLoadMore: failed,
        loadingMore: false,
        listKey: "search-2",
      }),
      element,
    );
    await flush();

    expect(
      element.querySelector<HTMLButtonElement>(".rcs-more button")?.textContent,
      "the new list knows no old error",
    ).toContain("Weitere Treffer laden");
    scrollToEnd();
    expect(failed, "the new list loads by itself again").toHaveBeenCalledTimes(2);
  });

  it("keeps the loaded row when the list keeps growing", async () => {
    // The jump to a hit outside the list (K-022) and loading more share the
    // same list: the loaded row must not disappear as soon as the next page
    // appends.
    const page = list("mrs-page-2");
    const loadCited = vi.fn(async (id: string) => hit(id));
    const element = show(page, () => Promise.resolve("loaded" as const), { loadCited });
    await flush();

    window.dispatchEvent(new CustomEvent(CITE_EVENT, { detail: { id: "mrs-hit-9" } }));
    await flush();
    expect(element.querySelector('[data-rcs-hit="mrs-hit-9"]'), "the cited hit stands there").not.toBeNull();

    const grown = { ...page, hits: [...page.hits, hit("mrs-hit-3")], nextCursor: "mrs-page-3" };
    render(h(HitList, propsFor(grown, () => Promise.resolve("loaded" as const), { loadCited })), element);
    await flush();
    expect(element.querySelector('[data-rcs-hit="mrs-hit-9"]'), "the loaded row stays").not.toBeNull();
    expect(element.querySelector('[data-rcs-hit="mrs-hit-3"]'), "the new page stands in the list").not.toBeNull();

    // A new search brings other hits: the row of the old search drops away.
    const fresh = { ...page, hits: [hit("mrs-hit-7")], nextCursor: undefined };
    render(
      h(HitList, propsFor(fresh, () => Promise.resolve("loaded" as const), { loadCited, listKey: "search-2" })),
      element,
    );
    await flush();
    expect(element.querySelector('[data-rcs-hit="mrs-hit-9"]'), "the old row drops away").toBeNull();
  });

  it("does not take a new search for an append, even when the first hits are the same", async () => {
    // A short list without a page cursor cannot grow. A new search that happens
    // to have the same hits in front and finds more of them is still a new
    // list: the loaded row of the old one has to give way.
    const short = { ...list(undefined), hits: [hit("mrs-hit-1")] };
    const loadCited = vi.fn(async (id: string) => hit(id));
    const element = show(short, () => Promise.resolve("loaded" as const), { loadCited });
    await flush();
    window.dispatchEvent(new CustomEvent(CITE_EVENT, { detail: { id: "mrs-hit-9" } }));
    await flush();
    expect(element.querySelector('[data-rcs-hit="mrs-hit-9"]')).not.toBeNull();

    const wider = { ...list("mrs-page-2"), hits: [hit("mrs-hit-1"), hit("mrs-hit-2")] };
    render(h(HitList, propsFor(wider, () => Promise.resolve("loaded" as const), { loadCited })), element);
    await flush();
    expect(element.querySelector('[data-rcs-hit="mrs-hit-9"]'), "the old row drops away").toBeNull();
  });

  it("does not take a new search with another key for an append", async () => {
    // Filter removed: the new search finds more but begins the same way. The
    // key (the search parameters) decides, not the content.
    const page = list("mrs-page-2");
    const loadCited = vi.fn(async (id: string) => hit(id));
    const element = show(page, () => Promise.resolve("loaded" as const), { loadCited });
    await flush();
    window.dispatchEvent(new CustomEvent(CITE_EVENT, { detail: { id: "mrs-hit-9" } }));
    await flush();
    expect(element.querySelector('[data-rcs-hit="mrs-hit-9"]')).not.toBeNull();

    const wider = {
      ...page,
      hits: [...page.hits, hit("mrs-hit-3")],
      nextCursor: "mrs-page-3",
    };
    render(
      h(HitList, propsFor(wider, () => Promise.resolve("loaded" as const), { loadCited, listKey: "search-without-filter" })),
      element,
    );
    await flush();
    expect(element.querySelector('[data-rcs-hit="mrs-hit-9"]'), "the old row drops away").toBeNull();
  });

  it("tries again when a running load blocked the attempt", async () => {
    // The frame reports `undefined` through `onLoadMore` while it is still
    // loading itself (for instance when a filter was set during the load). When
    // the load comes to rest, the observer has to grip again — otherwise the
    // list never loads more by itself.
    let busy = true;
    const onLoadMore = vi.fn(() => (busy ? undefined : Promise.resolve("loaded" as const)));
    const page = list("mrs-page-2");
    const element = show(page, onLoadMore);
    await flush();

    scrollToEnd();
    await flush();
    expect(onLoadMore, "the first attempt is blocked").toHaveBeenCalledTimes(1);

    // From here on the replacement behaves like a browser: a new observer
    // reports right away that the target is in view.
    reportOnObserve = true;
    // The frame's load still runs (loadingMore), then it ends.
    render(h(HitList, propsFor(page, onLoadMore, { loadingMore: true })), element);
    await flush();
    busy = false;
    render(h(HitList, propsFor(page, onLoadMore, { loadingMore: false })), element);
    await flush();

    expect(onLoadMore.mock.calls.length, "after the load has ended the attempt runs again").toBeGreaterThanOrEqual(3);
    expect(onLoadMore.mock.results.at(-1)?.value, "the last attempt was allowed to load").toBeInstanceOf(Promise);
    expect(element.querySelector(".rcs-more button")?.textContent).toContain("Weitere Treffer laden");
  });

  it("renders neither sentinel nor button without a page cursor", async () => {
    const onLoadMore = vi.fn(() => Promise.resolve("loaded" as const));
    const element = show(list(undefined), onLoadMore);
    await flush();

    expect(element.querySelector(".rcs-sentinel")).toBeNull();
    expect(element.querySelector(".rcs-more")).toBeNull();
    expect(liveObservers(), "no observer without a page cursor").toHaveLength(0);
  });

  it("does not load by itself with reduced motion, the button stays", async () => {
    window.matchMedia = ((query: string) => ({
      matches: query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
    const onLoadMore = vi.fn(() => Promise.resolve("loaded" as const));
    const element = show(list("mrs-page-2"), onLoadMore);
    await flush();

    expect(liveObservers(), "no observer with reduced motion").toHaveLength(0);
    const button = element.querySelector<HTMLButtonElement>(".rcs-more button");
    expect(button, "the button stays reachable").not.toBeNull();
    expect(button?.textContent).toContain("Weitere Treffer laden");
    button?.click();
    expect(onLoadMore, "the button still loads on click").toHaveBeenCalledTimes(1);
  });
});
