// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German filter labels from de.json as data.

/**
 * The room chip loads its list when it is opened (card K-065).
 *
 * What is checked is what Carsten wanted: the list stands there without a key
 * press and can be scrolled (reloading through `offset`); typing narrows it
 * locally first and asks the service only when nothing local fits any more. The
 * ranking of the local hits stays the service's (exact, beginning, substring —
 * K-045), otherwise the exactly typed room would not be found at the top.
 */

import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it } from "vitest";
import { FilterChips } from "../../web/app/filters.tsx";
import { createTranslator } from "../../web/app/i18n.ts";
import german from "../../web/i18n/de.json";
import type { Api, ClientConfig, RoomInfo, UserSuggestion } from "../../web/app/api.ts";
import type { UIState } from "../../web/app/state.ts";

const t = createTranslator("de");

const config = {
  displayMode: "standalone",
  enterBehavior: "submit",
  shortcut: "/",
  language: "de",
  filters: {
    rooms: true,
    authors: false,
    time: false,
    attachments: false,
    threads: false,
    sort: false,
    defaultSort: "newest",
    agePresets: [],
    order: [],
  },
  facets: true,
  suggestions: false,
} satisfies ClientConfig;

function baseState(): UIState {
  return {
    q: "Rechnung",
    rooms: [],
    authors: [],
    authorsFree: [],
    after: "",
    before: "",
    hasFile: false,
    threads: "include",
    sort: "newest",
    view: "search",
    embed: "",
  };
}

/** One hundred and twenty rooms: more than two pages. */
const manyRooms: RoomInfo[] = Array.from({ length: 120 }, (_unused, index) => ({
  id: `r-${String(index).padStart(3, "0")}`,
  name: `room-${String(index).padStart(3, "0")}`,
  type: "c",
}));

interface RoomCall {
  query: string;
  limit?: number;
  offset?: number;
}

/** A stand-in for the room interface with pages; it notes every call. */
function fakeApi(calls: RoomCall[] = [], rooms: RoomInfo[] = manyRooms): Api {
  return {
    rooms: async (query: string, page: { limit?: number; offset?: number } = {}) => {
      calls.push({ query, ...page });
      const limit = page.limit ?? 50;
      const offset = page.offset ?? 0;
      const needle = query.trim().toLowerCase();
      const matched = rooms.filter(
        (room) =>
          room.name.toLowerCase().includes(needle) || (room.key ?? "").toLowerCase().includes(needle),
      );
      const slice = matched.slice(offset, offset + limit);
      const next = offset + limit < matched.length ? offset + limit : undefined;
      return { rooms: slice, ...(next !== undefined ? { next } : {}) };
    },
    users: async () => ({ users: [] as UserSuggestion[] }),
  } as unknown as Api;
}

let host: HTMLElement | undefined;

/** Mounts the chip and applies every change the way the page does. */
function show(
  initial: UIState,
  api: Api = fakeApi(),
  changes: Partial<UIState>[] = [],
): HTMLElement {
  host = document.createElement("div");
  document.body.appendChild(host);
  let current = initial;
  const draw = (): void => {
    render(
      h(FilterChips, {
        t,
        api,
        state: current,
        config,
        language: "de",
        onChange: (patch: Partial<UIState>) => {
          current = { ...current, ...patch };
          changes.push(patch);
          draw();
        },
        onReset: () => undefined,
        facetRoomNames: new Map(),
        authorLabels: new Map(),
      }),
      host as HTMLElement,
    );
  };
  draw();
  return host;
}

/** Waits out the debounced query and lets the answer arrive. */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 320));
  });
}

async function openRoomField(container: HTMLElement): Promise<HTMLInputElement> {
  const field = container.querySelector<HTMLElement>('[data-filter="rooms"]');
  const opener = field?.querySelector<HTMLButtonElement>("button.rcs-chip");
  await act(async () => {
    opener?.click();
  });
  const input = container.querySelector<HTMLInputElement>("#rcs-room-filter");
  expect(input, "the room chip's field is there").not.toBeNull();
  return input as HTMLInputElement;
}

async function type(input: HTMLInputElement, text: string): Promise<void> {
  await act(async () => {
    input.value = text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function press(input: HTMLInputElement, key: string): Promise<void> {
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

/** Scrolls a list to the end and lets the answer arrive (jsdom measures nothing). */
async function scrollToEnd(list: HTMLElement): Promise<void> {
  Object.defineProperty(list, "scrollHeight", { configurable: true, value: 400 });
  Object.defineProperty(list, "clientHeight", { configurable: true, value: 200 });
  Object.defineProperty(list, "scrollTop", { configurable: true, value: 200 });
  await act(async () => {
    list.dispatchEvent(new Event("scroll"));
  });
  await settle();
}

const optionsIn = (container: HTMLElement): Element[] => [...container.querySelectorAll('[role="option"]')];

afterEach(() => {
  if (host !== undefined) render(null, host);
  host = undefined;
  document.body.innerHTML = "";
});

describe("Room chip: the list when it opens (K-065)", () => {
  it("shows the first page on opening, without a key press", async () => {
    const calls: RoomCall[] = [];
    const container = show(baseState(), fakeApi(calls));
    await openRoomField(container);
    await settle();

    const options = optionsIn(container);
    expect(options).toHaveLength(50);
    expect(options[0]?.textContent).toContain("room-000");
    expect(calls, "one call, first page").toEqual([{ query: "", limit: 50, offset: 0 }]);
  });

  it("loads the next page when scrolling to the end and stops at the end", async () => {
    const calls: RoomCall[] = [];
    const container = show(baseState(), fakeApi(calls));
    await openRoomField(container);
    await settle();
    const list = container.querySelector<HTMLElement>("#rcs-room-options");
    expect(list, "the list is there").not.toBeNull();

    await scrollToEnd(list as HTMLElement);
    expect(calls.at(-1)).toEqual({ query: "", limit: 50, offset: 50 });
    expect(optionsIn(container)).toHaveLength(100);

    await scrollToEnd(list as HTMLElement);
    expect(optionsIn(container)).toHaveLength(120);

    const callsBefore = calls.length;
    await scrollToEnd(list as HTMLElement);
    expect(calls, "the list is exhausted").toHaveLength(callsBefore);
  });

  it("typing narrows the existing list without asking the service", async () => {
    const calls: RoomCall[] = [];
    const container = show(baseState(), fakeApi(calls));
    const input = await openRoomField(container);
    await settle();

    await type(input, "room-01");
    await settle();

    const options = optionsIn(container);
    expect(options).toHaveLength(10);
    expect(options[0]?.textContent).toContain("room-010");
    expect(calls, "no second call on a local hit").toHaveLength(1);
  });

  it("puts the exactly typed room before the partial hits (K-045)", async () => {
    const calls: RoomCall[] = [];
    const rooms: RoomInfo[] = [
      { id: "r-a", name: "a-vacation", type: "c" },
      { id: "r-u", name: "vacation", type: "c" },
      { id: "r-p", name: "vacationplan", type: "p" },
    ];
    const container = show(baseState(), fakeApi(calls, rooms));
    const input = await openRoomField(container);
    await settle();

    await type(input, "vacation");
    await settle();

    const labels = optionsIn(container).map((option) => option.querySelector("span")?.textContent?.trim() ?? "");
    expect(labels).toEqual(["vacation", "vacationplan", "a-vacation"]);
    expect(calls, "the order comes without the service").toHaveLength(1);
  });

  it("asks the service exactly once when nothing local fits", async () => {
    const calls: RoomCall[] = [];
    const rooms = [...manyRooms, { id: "r-tent", name: "campsite", type: "c" }];
    const container = show(baseState(), fakeApi(calls, rooms));
    const input = await openRoomField(container);
    await settle();

    await type(input, "campsite");
    await settle();

    expect(calls).toEqual([
      { query: "", limit: 50, offset: 0 },
      { query: "campsite", limit: 50, offset: 0 },
    ]);
    const options = optionsIn(container);
    expect(options).toHaveLength(1);
    expect(options[0]?.textContent).toContain("campsite");
  });

  it("chooses the marked room with arrow and Enter and closes the list", async () => {
    const changes: Partial<UIState>[] = [];
    const container = show(baseState(), fakeApi(), changes);
    const input = await openRoomField(container);
    await settle();

    await press(input, "ArrowDown");
    await press(input, "Enter");

    expect(changes.at(-1)).toEqual({ rooms: ["r-000"] });
    expect(optionsIn(container), "the list closes after the choice").toHaveLength(0);
    const chip = container.querySelector('[data-filter="rooms"] .rcs-chip--on');
    expect(chip?.textContent).toContain("room-000");
  });

  it("does not ask again from the cache when it is opened a second time", async () => {
    const calls: RoomCall[] = [];
    const container = show(baseState(), fakeApi(calls));
    const field = container.querySelector<HTMLElement>('[data-filter="rooms"]');
    const opener = field?.querySelector<HTMLButtonElement>("button.rcs-chip");
    await openRoomField(container);
    await settle();
    await act(async () => {
      opener?.click();
    });
    await act(async () => {
      opener?.click();
    });
    await settle();

    expect(optionsIn(container)).toHaveLength(50);
    expect(calls, "the list comes from the cache").toHaveLength(1);
  });

  it("orders by the technical name even when the display name reads differently (K-045)", async () => {
    const calls: RoomCall[] = [];
    const rooms: RoomInfo[] = [
      { id: "r-a", name: "Zebra", key: "aaa-key", type: "c" },
      { id: "r-z", name: "Anfang", key: "zzz-key", type: "c" },
    ];
    const container = show(baseState(), fakeApi(calls, rooms));
    const input = await openRoomField(container);
    await settle();

    await type(input, "key");
    await settle();

    const labels = optionsIn(container).map((option) => option.querySelector("span")?.textContent?.trim() ?? "");
    expect(labels, "as with the service: the technical name decides").toEqual(["Zebra", "Anfang"]);
    expect(calls, "both hits lie locally").toHaveLength(1);
  });

  it("loads the next page with arrow down at the end of the page", async () => {
    const calls: RoomCall[] = [];
    const container = show(baseState(), fakeApi(calls));
    const input = await openRoomField(container);
    await settle();

    for (let step = 0; step < 50; step += 1) await press(input, "ArrowDown");
    expect(optionsIn(container), "the page is not reloaded yet").toHaveLength(50);

    await press(input, "ArrowDown");
    await settle();

    expect(calls.at(-1)).toEqual({ query: "", limit: 50, offset: 50 });
    expect(optionsIn(container)).toHaveLength(100);
  });

  it("brings the marked row into view", async () => {
    const seen: string[] = [];
    const proto = HTMLElement.prototype as unknown as { scrollIntoView?: (options?: unknown) => void };
    const original = proto.scrollIntoView;
    proto.scrollIntoView = function (this: HTMLElement) {
      seen.push(this.id);
    };
    try {
      const container = show(baseState(), fakeApi());
      const input = await openRoomField(container);
      await settle();
      await press(input, "ArrowDown");
      await settle();
      expect(seen, "the marked row is made visible").toContain("rcs-room-option-0");
    } finally {
      proto.scrollIntoView = original;
    }
  });

  it("does not append a duplicate row when reloading", async () => {
    // If the boundary between two pages shifts, the service delivers the last
    // row of the first page again.
    const first = manyRooms.slice(0, 50);
    const second = [first[49] as RoomInfo, ...manyRooms.slice(50, 55)];
    const api = {
      rooms: async (_query: string, page: { limit?: number; offset?: number } = {}) =>
        (page.offset ?? 0) === 0 ? { rooms: first, next: 50 } : { rooms: second, next: undefined },
    } as unknown as Api;
    const container = show(baseState(), api);
    await openRoomField(container);
    await settle();
    const list = container.querySelector<HTMLElement>("#rcs-room-options");

    await scrollToEnd(list as HTMLElement);

    const labels = optionsIn(container).map((option) => option.querySelector("span")?.textContent?.trim() ?? "");
    expect(labels.filter((label) => label === "room-049"), "the boundary stands once").toHaveLength(1);
    expect(labels).toHaveLength(55);
  });

  it("offers the search in the service on local hits (target 3)", async () => {
    // Page 1 names only room-0xx; a room beyond that is otherwise invisible by
    // typing, although something fits locally.
    const calls: RoomCall[] = [];
    const rooms = [...manyRooms, { id: "r-ccm", name: "ccm19", type: "c" }];
    const container = show(baseState(), fakeApi(calls, rooms));
    const input = await openRoomField(container);
    await settle();

    await type(input, "ccm");
    await settle();
    // Nothing fits locally, so the chip asks anyway. Now the case with a local
    // hit: "room-1" hits room-1xx, the special room that is wanted lies beside it.
    await type(input, "r");
    await settle();
    const offer = [...container.querySelectorAll(".rcs-more button")].find(
      (button) => button.textContent?.trim() === german["filters.searchInService"],
    );
    expect(offer, "the way into the service is there").toBeDefined();
    const callsBefore = calls.length;
    await act(async () => {
      (offer as HTMLButtonElement).click();
    });
    await settle();
    expect(calls.length, "exactly one call on request").toBe(callsBefore + 1);
    expect(calls.at(-1)?.query).toBe("r");
  });

  it("makes the service's answer reachable again after typing back", async () => {
    // The button disappeared as soon as an answer was there: after "room-1x" and
    // back to "room-1" it was neither visible nor requestable again.
    const api = {
      rooms: async (query: string, page: { limit?: number; offset?: number } = {}) => {
        if (query !== "") return { rooms: [{ id: "r-service", name: "service only", type: "c" }], next: undefined };
        const offset = page.offset ?? 0;
        const limit = page.limit ?? 50;
        const slice = manyRooms.slice(offset, offset + limit);
        const next = offset + limit < manyRooms.length ? offset + limit : undefined;
        return { rooms: slice, ...(next !== undefined ? { next } : {}) };
      },
    } as unknown as Api;
    const container = show(baseState(), api);
    const input = await openRoomField(container);
    await settle();
    const offer = (): Element | undefined =>
      [...container.querySelectorAll(".rcs-more button")].find(
        (button) => button.textContent?.trim() === german["filters.searchInService"],
      );
    const labels = (): string[] =>
      optionsIn(container).map((option) => option.querySelector("span")?.textContent?.trim() ?? "");

    // "room-04" hits the loaded first page (room-040 to room-049).
    await type(input, "room-04");
    await settle();
    expect(offer(), "on local hits the way stands open").toBeDefined();
    await act(async () => {
      (offer() as HTMLButtonElement).click();
    });
    await settle();
    expect(labels()).toContain("service only");

    await type(input, "room-04x");
    await settle();
    await type(input, "room-04");
    await settle();
    expect(offer(), "the way is open again").toBeDefined();
    await act(async () => {
      (offer() as HTMLButtonElement).click();
    });
    await settle();
    expect(labels(), "the answer is reachable again").toContain("service only");
  });

  it("reports a failure of the typed search and reloads on request", async () => {
    let broken = true;
    const api = {
      rooms: async (query: string, page: { limit?: number; offset?: number } = {}) => {
        if (query !== "") {
          if (broken) throw new Error("broken");
          return { rooms: [{ id: "r-service", name: "service only", type: "c" }], next: undefined };
        }
        return { rooms: manyRooms.slice(page.offset ?? 0, 5), next: undefined };
      },
    } as unknown as Api;
    const container = show(baseState(), api);
    const input = await openRoomField(container);
    await settle();

    await type(input, "zzz-no-hit");
    await settle();
    const hint = container.querySelector(".rcs-more");
    expect(hint?.textContent, "no silent failure").toContain(german["filters.listFailed"]);

    broken = false;
    await act(async () => {
      hint?.querySelector("button")?.click();
    });
    await settle();

    const labels = optionsIn(container).map((option) => option.querySelector("span")?.textContent?.trim() ?? "");
    expect(labels).toContain("service only");
    expect(container.querySelector(".rcs-more"), "the hint is gone").toBeNull();
  });

  it("takes the error hint away on opening again", async () => {
    let broken = true;
    const api = {
      rooms: async () => {
        if (broken) throw new Error("broken");
        return { rooms: manyRooms.slice(0, 5), next: undefined };
      },
    } as unknown as Api;
    const container = show(baseState(), api);
    const field = container.querySelector<HTMLElement>('[data-filter="rooms"]');
    const opener = field?.querySelector<HTMLButtonElement>("button.rcs-chip");
    await openRoomField(container);
    await settle();
    expect(container.querySelector(".rcs-more"), "the hint is there").not.toBeNull();

    broken = false;
    await act(async () => {
      opener?.click();
    });
    await act(async () => {
      opener?.click();
    });
    await settle();

    expect(container.querySelector(".rcs-more"), "the outdated hint is gone").toBeNull();
    expect(optionsIn(container)).toHaveLength(5);
  });

  it("reports a failure and reloads on request", async () => {
    let broken = true;
    let calls = 0;
    const api = {
      rooms: async () => {
        calls += 1;
        if (broken) throw new Error("broken");
        return { rooms: manyRooms.slice(0, 5), next: undefined };
      },
    } as unknown as Api;
    const container = show(baseState(), api);
    await openRoomField(container);
    await settle();

    const hint = container.querySelector(".rcs-more");
    expect(hint?.textContent, "the hint reports the failure").toContain(german["filters.listFailed"]);

    broken = false;
    await act(async () => {
      hint?.querySelector("button")?.click();
    });
    await settle();

    expect(optionsIn(container)).toHaveLength(5);
    expect(calls).toBe(2);
  });
});
