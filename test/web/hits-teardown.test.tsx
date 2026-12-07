// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * K-082: the teardown of the hit list tolerates a missing environment.
 *
 * Preact runs effect setup and teardown delayed in jsdom (through a timer of
 * about 100 ms). The test files tear their tree down in `afterEach` and do not
 * wait for it; at the end of a file the jsdom environment is then already gone,
 * and a teardown that touches `window` reports "window is not defined" as an
 * unhandled error. The list's two effects clear a listener and a timer — both
 * are run here right away with `act`, once with and once without a window.
 *
 * The global is really removed for that (not set to `undefined`): only that way
 * a solution that writes `window?.removeEventListener(...)` still throws —
 * optional chaining only takes effect after the access to the missing binding.
 */

import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CITE_EVENT, HitList, scheduleFrame, type HitListProps } from "../../web/app/hits.tsx";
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
    snippet: "A hit",
    hasFile: false,
    isThreadReply: false,
  };
}

const result: SearchResponse = {
  total: 1,
  hits: [hit("mrs-hit-1")],
  facets: { rooms: [], authors: [] },
  warnings: [],
  tookMs: 3,
};

const props: HitListProps = {
  t,
  language: "de",
  result,
  context: undefined,
  onContext: () => undefined,
  onLoadMore: () => undefined,
  loadingMore: false,
  listKey: "search-1",
  onExport: () => Promise.resolve(),
};

let host: HTMLElement | undefined;

function mount(): HTMLElement {
  host = document.createElement("div");
  document.body.appendChild(host);
  // `act` runs mount effects right away instead of after 100 to 240 ms.
  act(() => {
    render(h(HitList, props), host as HTMLElement);
  });
  return host;
}

/** Runs `run` while the global `window` does not exist. */
function withoutWindow(run: () => void): void {
  const win = window;
  const removed = delete (globalThis as { window?: unknown }).window;
  expect(removed, "the global window is removable").toBe(true);
  try {
    run();
  } finally {
    // Not through vi.stubGlobal: a stub would fall away with
    // vi.unstubAllGlobals and the global would stay gone for the following
    // tests.
    Object.defineProperty(globalThis, "window", { value: win, configurable: true, writable: true });
  }
}

/** Tears the tree down while there is no window — the case from the run. */
function unmountWithoutWindow(element: HTMLElement): void {
  withoutWindow(() => {
    act(() => {
      render(null, element);
    });
  });
}

function cite(id: string): void {
  act(() => {
    window.dispatchEvent(new CustomEvent(CITE_EVENT, { detail: { id } }));
  });
}

beforeEach(() => {
  // Without reduced motion the observer hangs on the end of the list; that is
  // not the topic here, so matchMedia reports it as set.
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: true,
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
});

afterEach(() => {
  if (host !== undefined) {
    // In `act`: otherwise Preact pushes the teardown back by ~100 ms and it
    // possibly lands in the environment that is already torn down — exactly the
    // error from K-082.
    act(() => {
      render(null, host as HTMLElement);
    });
    host.remove();
  }
  host = undefined;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Teardown without a window", () => {
  it("removes the listener for citations even when the global window is gone", () => {
    // Without remembering the window the teardown throws as soon as the global
    // is missing: "window is not defined", respectively a TypeError on access
    // to undefined.
    const element = mount();
    unmountWithoutWindow(element);
    // The teardown removes the listener at the remembered window: the event no
    // longer reaches a torn-down tree.
    const frames: FrameRequestCallback[] = [];
    const frameSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback);
      return 7;
    });
    try {
      window.dispatchEvent(new CustomEvent(CITE_EVENT, { detail: { id: "mrs-hit-1" } }));
    } finally {
      frameSpy.mockRestore();
    }
    expect(frames, "the torn-down tree no longer listens in").toHaveLength(0);
  });

  it("clears the timer of the highlight and aborts the paint", () => {
    // No real 4 s timer: the timer is replaced by a recorder.
    const armed: Array<number | undefined> = [];
    const cancelled: number[] = [];
    const timeoutSpy = vi
      .spyOn(window, "setTimeout")
      .mockImplementation(((_handler: () => void, delay?: number) => {
        armed.push(delay);
        return 4711;
      }) as unknown as typeof window.setTimeout);
    const frameSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      callback(0);
      return 1;
    });
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((frame: number) => {
      cancelled.push(frame);
    });
    try {
      const element = mount();
      cite("mrs-hit-1");
      expect(armed, "the highlight sets its timer").toContain(4000);
      unmountWithoutWindow(element);
      expect(cancelled, "the teardown discards the highlight's paint").toEqual([1]);
    } finally {
      cancelSpy.mockRestore();
      frameSpy.mockRestore();
      timeoutSpy.mockRestore();
    }
  });

  it("tolerates a window whose methods are already gone at teardown", () => {
    // When the environment is torn down its methods disappear together with the
    // window. A window of its own stands here for that: that way no listener is
    // left behind at the real window, and the case is kept apart from the
    // neighbouring tests. The listener is run by hand so that both teardown
    // paths (listener and timer) run without the missing methods.
    let onCite: ((event: Event) => void) | undefined;
    const fake = {
      matchMedia: (query: string) => ({
        matches: true,
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => false,
      }),
      addEventListener: (_type: string, handler: (event: Event) => void) => {
        onCite = handler;
      },
      requestAnimationFrame: (callback: FrameRequestCallback) => {
        callback(0);
        return 1;
      },
      setTimeout: () => 1,
      location: { origin: "https://chat.example" },
    };
    vi.stubGlobal("window", fake);
    const element = mount();
    act(() => {
      onCite?.(new CustomEvent(CITE_EVENT, { detail: { id: "mrs-hit-1" } }));
    });
    expect(onCite, "the listener hangs on the window").toBeTypeOf("function");
    expect(() =>
      act(() => {
        render(null, element);
      }),
    ).not.toThrow();
  });
});

describe("Two citations in quick succession", () => {
  it("discards the first paint instead of letting both run into the tree", () => {
    const cancelled: number[] = [];
    let next = 1;
    const frameSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => next++);
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((frame: number) => {
      cancelled.push(frame);
    });
    try {
      mount();
      cite("mrs-hit-1");
      cite("mrs-hit-2");
      expect(cancelled, "the first paint is discarded").toEqual([1]);
    } finally {
      cancelSpy.mockRestore();
      frameSpy.mockRestore();
    }
  });
});

describe("Scheduling the next paint", () => {
  it("returns a cancel that discards exactly this frame", () => {
    // The evidence does not depend on Preact's effect chain: the function gets
    // its window passed in, the frame comes back as 42.
    const scheduled: FrameRequestCallback[] = [];
    const cancelled: number[] = [];
    const win = {
      requestAnimationFrame: (callback: FrameRequestCallback) => {
        scheduled.push(callback);
        return 42;
      },
      cancelAnimationFrame: (frame: number) => cancelled.push(frame),
    };

    const cancel = scheduleFrame(win, () => undefined);
    expect(scheduled, "the callback lies in the next picture").toHaveLength(1);
    cancel();
    expect(cancelled, "the cancel hits exactly this frame").toEqual([42]);
  });
});
