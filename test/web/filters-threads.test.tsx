// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German thread labels from de.json as data.

/**
 * The closed Threads box names its value (draft, point 3: "Threads: einschließen").
 *
 * What is checked is what Carsten asked for: the label stands in the hint tone,
 * the chosen value in the title tone, for all three choices — including
 * "einschließen", which used to leave the box reading only "Threads".
 */

import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it } from "vitest";
import { FilterChips } from "../../web/app/filters.tsx";
import { createTranslator } from "../../web/app/i18n.ts";
import german from "../../web/i18n/de.json";
import type { Api, ClientConfig } from "../../web/app/api.ts";
import type { UIState } from "../../web/app/state.ts";

const t = createTranslator("de");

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
    threads: true,
    sort: false,
    defaultSort: "newest",
    agePresets: [],
    order: [],
  },
  facets: true,
  suggestions: false,
} satisfies ClientConfig;

function baseState(threads: UIState["threads"]): UIState {
  return {
    q: "Rechnung",
    rooms: [],
    authors: [],
    authorsFree: [],
    after: "",
    before: "",
    hasFile: false,
    threads,
    sort: "newest",
    view: "search",
    embed: "",
  };
}

const api = { rooms: async () => ({ rooms: [] }), users: async () => ({ users: [] }) } as unknown as Api;

let host: HTMLElement | undefined;

function show(state: UIState, changes: Partial<UIState>[] = []): HTMLElement {
  host = document.createElement("div");
  document.body.appendChild(host);
  let current = state;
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

/** The key and the value of the closed box, as the draft separates them. */
function closedBox(container: HTMLElement): { key: string; value: string } {
  const trigger = container.querySelector<HTMLElement>('[data-filter="threads"] button.rcs-chip');
  expect(trigger, "the Threads box is there").not.toBeNull();
  return {
    key: trigger?.querySelector(".rcs-chip-key")?.textContent?.trim() ?? "",
    value: trigger?.querySelector(".rcs-select-val")?.textContent?.trim() ?? "",
  };
}

afterEach(() => {
  if (host !== undefined) render(null, host);
  host = undefined;
  document.body.innerHTML = "";
});

describe("Threads box: the closed state names the value", () => {
  it("shows 'Threads: einschließen' on the default", () => {
    const container = show(baseState("include"));
    expect(closedBox(container)).toEqual({
      key: `${german["filters.threads"]}:`,
      value: german["filters.threadsInclude"],
    });
  });

  it("shows 'Threads: nur Threads' on the thread-only choice", () => {
    const container = show(baseState("only"));
    expect(closedBox(container)).toEqual({
      key: `${german["filters.threads"]}:`,
      value: german["filters.threadsOnly"],
    });
  });

  it("shows 'Threads: ausschließen' on the excluded threads", () => {
    const container = show(baseState("exclude"));
    expect(closedBox(container)).toEqual({
      key: `${german["filters.threads"]}:`,
      value: german["filters.threadsExclude"],
    });
  });

  it("keeps the three choices and their pressed state in the popover", async () => {
    const changes: Partial<UIState>[] = [];
    const container = show(baseState("include"), changes);
    const trigger = container.querySelector<HTMLButtonElement>('[data-filter="threads"] button.rcs-chip');
    await act(async () => {
      trigger?.click();
    });

    const options = [...container.querySelectorAll<HTMLButtonElement>('[data-filter="threads"] .rcs-option')];
    expect(options).toHaveLength(3);
    expect(options.map((option) => option.textContent?.trim())).toEqual([
      german["filters.threadsInclude"],
      german["filters.threadsExclude"],
      german["filters.threadsOnly"],
    ]);
    expect(container.querySelector("#rcs-threads-include")?.getAttribute("aria-pressed")).toBe("true");

    await act(async () => {
      container.querySelector<HTMLButtonElement>("#rcs-threads-only")?.click();
    });
    expect(changes.at(-1)).toEqual({ threads: "only" });
    expect(closedBox(container).value, "the closed box follows the choice").toBe(german["filters.threadsOnly"]);
  });
});
