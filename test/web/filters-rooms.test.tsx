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
    // The chip fetches the names of ids that neither list knows; a chosen room
    // reaches that path even before the first page is loaded.
    roomsById: async (ids: string[]) => ids.map((id) => ({ id, name: id, type: "c" })),
  } as unknown as Api;
}

let host: HTMLElement | undefined;

/** Mounts the chip and applies every change the way the page does. */
function show(
  initial: UIState,
  api: Api = fakeApi(),
  changes: Partial<UIState>[] = [],
  facetRoomCounts: Map<string, number> = new Map(),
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
        facetRoomCounts,
        facetAuthorCounts: new Map(),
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
  it("shows one box: the inner field carries no border and no ring of its own", async () => {
    // Draft, point 3: the popover field is ONE field of 32 px with a 1 px
    // stroke, and the focus is shown once on that box. Without an own class the
    // browser paints the input's default frame plus its focus ring inside it —
    // a box in a box (measured 10.12.2026, .yesmem/tmp/ui-2.1.0/auswahl.png).
    const container = show(baseState());
    const input = await openRoomField(container);
    const box = container.querySelector<HTMLElement>('[data-filter="rooms"] .rcs-fpop-in');

    expect(box, "the field sits in its box").not.toBeNull();
    expect(input.parentElement, "the field is the box's child").toBe(box);
    expect(input.classList.contains("rcs-fpop-input"), "the field carries its own class").toBe(true);
    // `.rcs-input` paints a second ring on :focus-visible — that ring belongs to
    // the box alone (.rcs-fpop-in:focus-within).
    expect(input.classList.contains("rcs-input"), "no class with an own focus ring").toBe(false);
    expect(box?.querySelector("svg"), "the box carries the search icon").not.toBeNull();
    expect(container.querySelectorAll('[data-filter="rooms"] .rcs-fpop-in [class~="rcs-input"]')).toHaveLength(0);
  });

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
    const chip = container.querySelector('[data-chips="rooms"] .rcs-chip--on');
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

/*
 * The rows of the Raum popup (draft, point 3): every row carries a checkbox
 * (checked = chosen), the name, the type and the hit count of the current
 * result. The count comes from the hit facet — a room without a number there
 * shows none, never a 0 and never an older number.
 */

describe("Room chip: the rows of the popup", () => {
  const rowsIn = (container: HTMLElement): HTMLElement[] => optionsIn(container) as HTMLElement[];

  it("shows a checkbox on every row, checked only for a chosen room", async () => {
    const container = show({ ...baseState(), rooms: ["r-001"] });
    await openRoomField(container);
    await settle();

    const rows = rowsIn(container);
    const chosen = rows.find((row) => row.textContent?.includes("room-001"));
    const other = rows.find((row) => row.textContent?.includes("room-000"));
    expect(chosen, "a chosen room stays in the list").toBeDefined();
    expect(chosen?.querySelector(".rcs-tick"), "every row carries a checkbox").not.toBeNull();
    expect(chosen?.querySelector(".rcs-tick")?.classList.contains("rcs-tick--on"), "chosen = checked").toBe(true);
    expect(chosen?.getAttribute("aria-selected"), "the choice is the selection").toBe("true");
    expect(other?.querySelector(".rcs-tick"), "an unchosen row carries the box too").not.toBeNull();
    expect(other?.querySelector(".rcs-tick")?.classList.contains("rcs-tick--on")).toBe(false);
    expect(other?.getAttribute("aria-selected")).toBe("false");
  });

  it("names the hit count of the current result right-aligned", async () => {
    const container = show(baseState(), fakeApi(), [], new Map([["r-000", 412]]));
    await openRoomField(container);
    await settle();

    const rows = rowsIn(container);
    const counted = rows.find((row) => row.textContent?.includes("room-000"));
    const uncounted = rows.find((row) => row.textContent?.includes("room-001"));
    expect(counted?.querySelector(".rcs-suggestion-hits")?.textContent?.trim()).toBe("412");
    expect(uncounted?.querySelector(".rcs-suggestion-hits"), "no count, no number").toBeNull();
    expect(
      uncounted?.querySelector(".rcs-suggestion-hits, .rcs-suggestion-count"),
      "never an invented 0",
    ).toBeNull();
  });

  it("removes a chosen room on a click on its checked row", async () => {
    const changes: Partial<UIState>[] = [];
    const container = show({ ...baseState(), rooms: ["r-000"] }, fakeApi(), changes);
    await openRoomField(container);
    await settle();

    const row = rowsIn(container).find((entry) => entry.textContent?.includes("room-000"));
    await act(async () => {
      row?.click();
    });

    expect(changes.at(-1)).toEqual({ rooms: [] });
  });

  it("keeps the keyboard mark apart from the choice", async () => {
    const container = show(baseState(), fakeApi());
    const input = await openRoomField(container);
    await settle();

    await press(input, "ArrowDown");
    const first = rowsIn(container)[0];
    expect(first?.getAttribute("data-active"), "the mark is the active row").toBe("true");
    expect(first?.getAttribute("aria-selected"), "marked is not chosen").toBe("false");
  });

  it("does not take a chosen room out on an unmarked Enter", async () => {
    // A chosen row stays in the list with a checked box, so row 0 can be one
    // already chosen. An unmarked Enter takes the first unchosen row instead;
    // only a marked row toggles. Without this line the very first Enter after
    // opening would silently drop the filter.
    const changes: Partial<UIState>[] = [];
    const container = show({ ...baseState(), rooms: ["r-000"] }, fakeApi(), changes);
    const input = await openRoomField(container);
    await settle();

    await press(input, "Enter");

    expect(changes.at(-1)).toEqual({ rooms: ["r-000", "r-001"] });
  });

  it("takes a marked chosen room out on Enter", async () => {
    const changes: Partial<UIState>[] = [];
    const container = show({ ...baseState(), rooms: ["r-000"] }, fakeApi(), changes);
    const input = await openRoomField(container);
    await settle();

    await press(input, "ArrowDown");
    await press(input, "Enter");

    expect(changes.at(-1)).toEqual({ rooms: [] });
  });
});
