// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German filter badge and hints from de.json as data.

/**
 * The contact chip with suggestions from the interface and free input
 * (card K-018).
 *
 * What is checked is what the chip does: the suggestions come from
 * GET /api/users/suggest (no longer from the hit facets) and name the
 * number of shared rooms; Enter without a marked suggestion sets the
 * typed text as free input, and only the chip of the free input carries
 * the "frei" badge. Removing clears both lists.
 */

import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it } from "vitest";
import { FilterChips } from "../../web/app/filters.tsx";
import { createTranslator } from "../../web/app/i18n.ts";
import german from "../../web/i18n/de.json";
import type { Api, ClientConfig, UserSuggestion } from "../../web/app/api.ts";
import type { UIState } from "../../web/app/state.ts";

const t = createTranslator("de");

const config = {
  displayMode: "standalone",
  enterBehavior: "submit",
  shortcut: "/",
  language: "de",
  filters: {
    rooms: false,
    authors: true,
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
    q: "invoice",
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

const suggestions: UserSuggestion[] = [
  { username: "anna", name: "Anna Example", sharedRooms: 3 },
  { username: "anton", name: "Anton Second", sharedRooms: 1 },
];

/** Sixty people: more than one page, so that the reloading becomes visible. */
const manyPeople: UserSuggestion[] = Array.from({ length: 60 }, (_unused, index) => ({
  username: `person-${String(index).padStart(2, "0")}`,
  name: `Person ${String(index).padStart(2, "0")}`,
  sharedRooms: 1,
}));

interface UserCall {
  query: string;
  limit?: number;
  offset?: number;
}

/**
 * A stand-in for the people interface with pages. It notes every call — the
 * assertion "exactly one call per opened chip" hangs on that.
 */
function fakeApi(calls: UserCall[] = [], people: UserSuggestion[] = suggestions): Api {
  return {
    users: async (query: string, page: { limit?: number; offset?: number } = {}) => {
      calls.push({ query, ...page });
      const limit = page.limit ?? 50;
      const offset = page.offset ?? 0;
      const needle = query.trim().toLowerCase();
      const matched = people.filter(
        (entry) => entry.name.toLowerCase().includes(needle) || entry.username.toLowerCase().includes(needle),
      );
      const slice = matched.slice(offset, offset + limit);
      const next = offset + limit < matched.length ? offset + limit : undefined;
      return { users: slice, ...(next !== undefined ? { next } : {}) };
    },
  } as unknown as Api;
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

const optionsIn = (container: HTMLElement): Element[] => [
  ...container.querySelectorAll('[role="option"]'),
];

let host: HTMLElement | undefined;

/**
 * Mounts the chip and applies every change the way the page does (take the
 * state over, redraw, note the change).
 */
function show(
  initial: UIState,
  api: Api = fakeApi(),
  changes: Partial<UIState>[] = [],
  authorLabels: Map<string, string> = new Map(),
  facetAuthorCounts: Map<string, number> = new Map(),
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
        facetRoomCounts: new Map(),
        facetAuthorCounts,
        authorLabels,
      }),
      host as HTMLElement,
    );
  };
  draw();
  return host;
}

/** Waits out the debounced query (250 ms) and lets the answer arrive. */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 320));
  });
}

async function openAuthorField(container: HTMLElement): Promise<HTMLInputElement> {
  const field = container.querySelector<HTMLElement>('[data-filter="authors"]');
  const opener = field?.querySelector<HTMLButtonElement>("button.rcs-chip");
  await act(async () => {
    opener?.click();
  });
  const input = container.querySelector<HTMLInputElement>("#rcs-author-filter");
  expect(input, "the contact chip's field is there").not.toBeNull();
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

afterEach(() => {
  if (host !== undefined) render(null, host);
  host = undefined;
  document.body.innerHTML = "";
});

describe("Contact chip: suggestions from the interface", () => {
  it("shows only users of the interface with the number of shared rooms", async () => {
    const calls: UserCall[] = [];
    const container = show(baseState(), fakeApi(calls));
    const input = await openAuthorField(container);
    await settle();
    await type(input, "an");
    await settle();

    expect(calls.map((call) => call.query), "the list already stands; 'an' filters it locally").toEqual([""]);
    const options = container.querySelectorAll('[role="option"]');
    expect(options).toHaveLength(2);
    expect(options[0]?.textContent).toContain("Anna Example");
    expect(options[0]?.querySelector(".rcs-suggestion-count")?.textContent).toBe("3");
    expect(options[1]?.textContent).toContain("Anton Second");
    expect(options[1]?.querySelector(".rcs-suggestion-count")?.textContent).toBe("1");
  });

  it("sets the username on a choice, without the 'frei' badge", async () => {
    const changes: Partial<UIState>[] = [];
    const container = show(baseState(), fakeApi(), changes);
    const input = await openAuthorField(container);
    await type(input, "anna");
    await settle();

    const option = container.querySelector<HTMLElement>('[role="option"]');
    await act(async () => {
      option?.click();
    });

    expect(changes.at(-1)).toEqual({ authors: ["anna"], authorsFree: [] });
    const chip = container.querySelector('[data-chips="authors"] .rcs-chip--on');
    expect(chip?.textContent, "the chip shows the name").toContain("Anna Example");
    expect(chip?.textContent, "the chip does not name the username").not.toContain("anna");
    expect(chip?.querySelector(".rcs-chip-tag"), "no free input").toBeNull();
  });

  it("sets the typed text as free input on Enter without a marked suggestion", async () => {
    const changes: Partial<UIState>[] = [];
    const container = show(baseState(), fakeApi(), changes);
    const input = await openAuthorField(container);
    await type(input, "mrs-synth-inactive");
    await settle();
    expect(container.querySelectorAll('[role="option"]')).toHaveLength(0);

    await press(input, "Enter");

    expect(changes.at(-1)).toEqual({
      authors: ["mrs-synth-inactive"],
      authorsFree: ["mrs-synth-inactive"],
    });
  });

  it("marks the chip of a free input and clears both lists on removal", async () => {
    const state = { ...baseState(), authors: ["mrs-synth-inactive", "anna"], authorsFree: ["mrs-synth-inactive"] };
    const changes: Partial<UIState>[] = [];
    const container = show(state, fakeApi(), changes);

    const chips = [...container.querySelectorAll<HTMLElement>('[data-chips="authors"] .rcs-chip--on')];
    expect(chips).toHaveLength(2);
    const freeChip = chips.find((chip) => chip.textContent?.includes("mrs-synth-inactive"));
    const normalChip = chips.find((chip) => chip.textContent?.includes("anna"));
    expect(freeChip?.querySelector(".rcs-chip-tag")?.textContent).toBe(german["filters.freeBadge"]);
    expect(normalChip?.querySelector(".rcs-chip-tag"), "the chosen person carries no badge").toBeNull();

    const remove = freeChip?.querySelector<HTMLButtonElement>(".rcs-chip-x");
    await act(async () => {
      remove?.click();
    });
    expect(changes.at(-1)).toEqual({ authors: ["anna"], authorsFree: [] });
  });

  it("sets the typed text as free input on Enter with a visible but unmarked list", async () => {
    // Card K-018: "Enter without a marked suggestion sets the typed text".
    // The list may stay open — nothing is marked.
    const changes: Partial<UIState>[] = [];
    const container = show(baseState(), fakeApi(), changes);
    const input = await openAuthorField(container);
    await type(input, "anna");
    await settle();
    expect(container.querySelectorAll('[role="option"]').length, "the list is visible").toBeGreaterThan(0);

    await press(input, "Enter");

    expect(changes.at(-1)).toEqual({ authors: ["anna"], authorsFree: ["anna"] });
  });

  it("Escape closes the list, the next Enter sets the typed text free", async () => {
    const changes: Partial<UIState>[] = [];
    const container = show(baseState(), fakeApi(), changes);
    const input = await openAuthorField(container);
    await type(input, "anna");
    await settle();
    expect(container.querySelectorAll('[role="option"]').length).toBeGreaterThan(0);

    await press(input, "Escape");
    expect(container.querySelectorAll('[role="option"]').length, "Escape closes the list").toBe(0);

    await press(input, "Enter");
    expect(changes.at(-1)).toEqual({ authors: ["anna"], authorsFree: ["anna"] });
  });

  it("Escape stays in the field even when the suggestion list is still empty", async () => {
    // Otherwise Escape reaches the page handler and closes more than the
    // list — measured in the browser: afterwards the next Enter went to the
    // search instead of the chip (K-018).
    const seen: string[] = [];
    const onWindowKey = (event: KeyboardEvent): void => {
      seen.push(event.key);
    };
    window.addEventListener("keydown", onWindowKey);
    try {
      const container = show(baseState(), fakeApi(), []);
      const input = await openAuthorField(container);
      await press(input, "Escape");
      expect(seen).not.toContain("Escape");
      const field = container.querySelector<HTMLElement>('[data-filter="authors"] .rcs-fpop');
      expect(field?.hidden, "the popover stays open").toBe(false);
    } finally {
      window.removeEventListener("keydown", onWindowKey);
    }
  });

  it("does not treat a name with a comma as a free filter", async () => {
    // A comma separates the values in the address; such a name would become
    // two people on reload. The chip therefore does not accept it.
    const changes: Partial<UIState>[] = [];
    const container = show(baseState(), fakeApi(), changes);
    const input = await openAuthorField(container);
    await type(input, "Miller, Max");
    await settle();
    await press(input, "Enter");
    expect(changes).toEqual([]);
    await expect(container.textContent).toContain(german["filters.freeCommaHint"]);
  });

  it("names the singular for the only shared room", async () => {
    const container = show(baseState(), fakeApi());
    const input = await openAuthorField(container);
    await type(input, "anton");
    await settle();
    const option = container.querySelector('[role="option"] .rcs-suggestion-count');
    expect(option?.getAttribute("aria-label")).toBe(german["filters.sharedRoomsOne"]);
    expect(option?.getAttribute("title")).toBe(german["filters.sharedRoomsOne"]);
  });

  it("hides the hint after Escape", async () => {
    const container = show(baseState(), fakeApi());
    const input = await openAuthorField(container);
    await type(input, "zzz");
    await settle();
    await expect(container.querySelector(".rcs-fpop-hint")).not.toBeNull();
    await press(input, "Escape");
    expect(container.querySelector(".rcs-fpop-hint"), "Escape closes list and hint").toBeNull();
  });

  it("ArrowDown and Enter take the marked suggestion instead of a free input", async () => {
    const changes: Partial<UIState>[] = [];
    const container = show(baseState(), fakeApi(), changes);
    const input = await openAuthorField(container);
    await type(input, "ant");
    await settle();

    await press(input, "ArrowDown");
    await press(input, "Enter");

    expect(changes.at(-1)).toEqual({ authors: ["anton"], authorsFree: [] });
  });
});

describe("Contact chip: the list when it opens (K-065)", () => {
  it("shows the members on opening, without a key press", async () => {
    const calls: UserCall[] = [];
    const container = show(baseState(), fakeApi(calls));
    await openAuthorField(container);
    await settle();

    const options = optionsIn(container);
    expect(options).toHaveLength(2);
    expect(options[0]?.textContent).toContain("Anna Example");
    // One call, and it is the first page of the list.
    expect(calls).toEqual([{ query: "", limit: 50, offset: 0 }]);
  });

  it("typing narrows the existing list without asking the service", async () => {
    const calls: UserCall[] = [];
    const container = show(baseState(), fakeApi(calls));
    const input = await openAuthorField(container);
    await settle();
    const before = optionsIn(container).length;

    await type(input, "ant");
    await settle();

    expect(before).toBe(2);
    const options = optionsIn(container);
    expect(options).toHaveLength(1);
    expect(options[0]?.textContent).toContain("Anton Second");
    expect(calls, "no second call on a local hit").toHaveLength(1);
  });

  it("asks the service exactly once when nothing fits locally", async () => {
    // The person that is wanted lies behind the first page: nothing is found
    // locally, the service answers.
    const calls: UserCall[] = [];
    const container = show(baseState(), fakeApi(calls, manyPeople));
    const input = await openAuthorField(container);
    await settle();
    await type(input, "person-59");
    await settle();

    expect(calls).toEqual([
      { query: "", limit: 50, offset: 0 },
      { query: "person-59", limit: 50, offset: 0 },
    ]);
    const options = optionsIn(container);
    expect(options).toHaveLength(1);
    expect(options[0]?.textContent).toContain("Person 59");
  });

  it("loads the next page when scrolling to the end", async () => {
    const calls: UserCall[] = [];
    const container = show(baseState(), fakeApi(calls, manyPeople));
    await openAuthorField(container);
    await settle();
    const list = container.querySelector<HTMLElement>("#rcs-author-options");
    expect(list, "the list is there").not.toBeNull();
    expect(optionsIn(container)).toHaveLength(50);

    await scrollToEnd(list as HTMLElement);

    expect(calls.at(-1)).toEqual({ query: "", limit: 50, offset: 50 });
    expect(optionsIn(container)).toHaveLength(60);
  });

  it("does not ask again from the cache when it is opened a second time", async () => {
    const calls: UserCall[] = [];
    const container = show(baseState(), fakeApi(calls));
    const field = container.querySelector<HTMLElement>('[data-filter="authors"]');
    const opener = field?.querySelector<HTMLButtonElement>("button.rcs-chip");
    await openAuthorField(container);
    await settle();
    // Close and open again.
    await act(async () => {
      opener?.click();
    });
    await act(async () => {
      opener?.click();
    });
    await settle();

    expect(optionsIn(container)).toHaveLength(2);
    expect(calls, "the list comes from the cache").toHaveLength(1);
  });

  it("clears the cache when the login changes without a reload", async () => {
    // The loader writes new login values into the same object (session-renew);
    // the cache may not keep showing the list of the previous person.
    const calls: UserCall[] = [];
    let who: string | undefined = "u-1";
    const api = {
      ...(fakeApi(calls) as unknown as Record<string, unknown>),
      identity: () => who,
    } as unknown as Api;
    const container = show(baseState(), api);
    const field = container.querySelector<HTMLElement>('[data-filter="authors"]');
    const opener = field?.querySelector<HTMLButtonElement>("button.rcs-chip");
    await openAuthorField(container);
    await settle();
    await act(async () => {
      opener?.click();
    });
    who = "u-2";
    await act(async () => {
      opener?.click();
    });
    await settle();

    expect(calls, "the list of the new person is fetched").toHaveLength(2);
  });
});

describe("Contact chip: the hit facet's authors as a second source (K-045)", () => {
  // The facet is the second source: whoever writes in the current hits can be
  // chosen even when they no longer share a room (and is therefore missing in
  // the member source).
  const facetOnly = new Map([["mira", "Mira Example"]]);

  it("names a person who appears only in the hits, without a counter for shared rooms", async () => {
    const container = show(baseState(), fakeApi(), [], facetOnly);
    const input = await openAuthorField(container);
    await type(input, "mira");
    await settle();

    const rows = container.querySelectorAll('[role="option"]');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toContain("Mira Example");
    expect(
      rows[0]?.querySelector(".rcs-suggestion-count"),
      "without a shared room no counter stands there",
    ).toBeNull();
  });

  it("shows the person from the facet only when the input fits", async () => {
    const container = show(baseState(), fakeApi(), [], facetOnly);
    const input = await openAuthorField(container);
    await type(input, "anna");
    await settle();

    const labels = [...container.querySelectorAll('[role="option"]')].map((row) => row.textContent ?? "");
    expect(labels.some((label) => label.includes("Mira Example")), "Mira does not fit 'anna'").toBe(false);
    expect(labels.some((label) => label.includes("Anna Example"))).toBe(true);
  });

  it("lists a person from both sources once and keeps the number of shared rooms", async () => {
    const container = show(baseState(), fakeApi(), [], new Map([["anna", "Anna Example"]]));
    const input = await openAuthorField(container);
    await type(input, "anna");
    await settle();

    const rows = container.querySelectorAll('[role="option"]');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.querySelector(".rcs-suggestion-count")?.textContent).toBe("3");
  });

  it("shows the facet's author even while the member source is still answering", async () => {
    // The facet lies in the browser; waiting for the throttled query would be
    // an artificial pause before the first suggestion.
    const pending = { users: () => new Promise<UserSuggestion[]>(() => undefined) } as unknown as Api;
    const container = show(baseState(), pending, [], facetOnly);
    const input = await openAuthorField(container);
    await type(input, "mira");

    const rows = container.querySelectorAll('[role="option"]');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toContain("Mira Example");
  });

  it("keeps the mark on the username when the member source answers later", async () => {
    // The facet stands at once, the throttled answer arrives afterwards and
    // puts a person in front of the marked one. The marker belongs to the
    // person, not to the place — otherwise Enter takes on a foreign person.
    let deliver: ((users: UserSuggestion[]) => void) | undefined;
    const delayed = {
      users: () =>
        new Promise<UserSuggestion[]>((resolve) => {
          deliver = resolve;
        }),
    } as unknown as Api;
    const changes: Partial<UIState>[] = [];
    const container = show(baseState(), delayed, changes, facetOnly);
    const input = await openAuthorField(container);
    await type(input, "mi");
    // The query is issued after 150 ms; only then is there a promise that
    // arrives later.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 220));
    });
    expect(container.querySelectorAll('[role="option"]')).toHaveLength(1);

    await press(input, "ArrowDown");
    const before = [...container.querySelectorAll('[role="option"]')].find(
      (row) => row.getAttribute("data-active") === "true",
    );
    expect(before?.textContent).toContain("Mira Example");

    await act(async () => {
      deliver?.([{ username: "mina", name: "Mina Before", sharedRooms: 2 }]);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const marked = [...container.querySelectorAll('[role="option"]')].find(
      (row) => row.getAttribute("data-active") === "true",
    );
    expect(marked?.textContent, "the mark stays with Mira").toContain("Mira Example");

    await press(input, "Enter");
    expect(changes.at(-1)).toEqual({ authors: ["mira"], authorsFree: [] });
    // Preact runs effects with a delay; without this wait a timer fires after
    // the test environment has been torn down and reports `window is not defined`.
    await settle();
  });

  it("chooses a person from the facet without the 'frei' badge", async () => {
    const changes: Partial<UIState>[] = [];
    const container = show(baseState(), fakeApi(), changes, facetOnly);
    const input = await openAuthorField(container);
    await type(input, "mira");
    await settle();

    await act(async () => {
      container.querySelector<HTMLElement>('[role="option"]')?.click();
    });

    expect(changes.at(-1)).toEqual({ authors: ["mira"], authorsFree: [] });
    const chip = container.querySelector('[data-chips="authors"] .rcs-chip--on');
    expect(chip?.textContent).toContain("Mira Example");
    expect(chip?.querySelector(".rcs-chip-tag")).toBeNull();
  });
});

/*
 * The rows of the Person popup (draft, point 3): the same pattern as the rooms —
 * a checkbox (checked = chosen) and the hit count of the current result. The
 * number of shared rooms keeps its place and its meaning: it names the sort
 * order of the suggestion list (K-045), not the hits.
 */

describe("Contact chip: the rows of the popup", () => {
  const rowsIn = (container: HTMLElement): HTMLElement[] => optionsIn(container) as HTMLElement[];

  it("shows a checkbox on every row, checked only for a chosen person", async () => {
    const container = show({ ...baseState(), authors: ["anton"] }, fakeApi());
    await openAuthorField(container);
    await settle();

    const rows = rowsIn(container);
    const chosen = rows.find((row) => row.textContent?.includes("Anton Second"));
    const other = rows.find((row) => row.textContent?.includes("Anna Example"));
    expect(chosen, "a chosen person stays in the list").toBeDefined();
    expect(chosen?.querySelector(".rcs-tick")?.classList.contains("rcs-tick--on"), "chosen = checked").toBe(true);
    expect(chosen?.getAttribute("aria-selected"), "the choice is the selection").toBe("true");
    expect(other?.querySelector(".rcs-tick")?.classList.contains("rcs-tick--on")).toBe(false);
    expect(other?.getAttribute("aria-selected")).toBe("false");
  });

  it("names the hit count of the current result beside the shared rooms", async () => {
    const counts = new Map([["anna", 233]]);
    const container = show(baseState(), fakeApi(), [], new Map(), counts);
    await openAuthorField(container);
    await settle();

    const rows = rowsIn(container);
    const counted = rows.find((row) => row.textContent?.includes("Anna Example"));
    const uncounted = rows.find((row) => row.textContent?.includes("Anton Second"));
    expect(counted?.querySelector(".rcs-suggestion-hits")?.textContent?.trim()).toBe("233");
    expect(counted?.querySelector(".rcs-suggestion-count")?.textContent, "the shared rooms stay").toBe("3");
    expect(uncounted?.querySelector(".rcs-suggestion-hits"), "no count, no number").toBeNull();
    expect(uncounted?.querySelector(".rcs-suggestion-count")?.textContent, "the shared rooms stay").toBe("1");
  });

  it("removes a chosen person on a click on her checked row", async () => {
    const changes: Partial<UIState>[] = [];
    const container = show({ ...baseState(), authors: ["anna"] }, fakeApi(), changes);
    await openAuthorField(container);
    await settle();

    const row = rowsIn(container).find((entry) => entry.textContent?.includes("Anna Example"));
    await act(async () => {
      row?.click();
    });

    expect(changes.at(-1)).toEqual({ authors: [], authorsFree: [] });
  });
});
