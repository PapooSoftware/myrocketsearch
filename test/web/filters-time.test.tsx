// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German time presets (Heute, letzte 7 Tage) as data.

/**
 * Time-range chip with the default "Heute" (K-042).
 *
 * The default `0` does not mean "the last zero days" but "today only": it writes
 * `after` to today's date in local time and leaves `before` empty. Together with
 * the people filter that yields "everything from X from today".
 */

import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FilterChips } from "../../web/app/filters.tsx";
import { createTranslator } from "../../web/app/i18n.ts";
import type { Api, ClientConfig } from "../../web/app/api.ts";
import type { UIState } from "../../web/app/state.ts";

/**
 * The clock stands still: the chip reads the day when clicked, and a run across
 * midnight should not depend on when the test hits it. Only `Date` is faked —
 * the effect timers stay real (Preact in jsdom).
 */
const NOW = new Date(2026, 11, 3, 8, 0, 0);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

const t = createTranslator("de");

const config = {
  displayMode: "standalone",
  enterBehavior: "submit",
  shortcut: "/",
  language: "de",
  filters: {
    rooms: false,
    authors: false,
    time: true,
    attachments: false,
    threads: false,
    sort: false,
    defaultSort: "newest",
    agePresets: [0, 7, 30, 365],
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

const api = {} as Api;

let host: HTMLElement | undefined;

/** Mounts the time-range chip and applies every change like the page does. */
function show(initial: UIState, changes: Partial<UIState>[] = []): HTMLElement {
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
        facetAuthorCounts: new Map(),
        authorLabels: new Map(),
      }),
      host as HTMLElement,
    );
  };
  draw();
  return host;
}

async function openTimeField(container: HTMLElement): Promise<void> {
  const field = container.querySelector<HTMLElement>('[data-filter="time"]');
  const opener = field?.querySelector<HTMLButtonElement>("button.rcs-chip");
  await act(async () => {
    opener?.click();
  });
  expect(container.querySelector("#rcs-after"), "the field of the time-range chip is open").not.toBeNull();
}

afterEach(() => {
  if (host !== undefined) render(null, host);
  host = undefined;
  document.body.innerHTML = "";
});

describe('Time-range chip: default "Heute" (K-042)', () => {
  it('the first preset is called "Heute" and writes today\'s date', async () => {
    const changes: Partial<UIState>[] = [];
    const container = show(baseState(), changes);
    await openTimeField(container);

    const presets = container.querySelectorAll(".rcs-preset");
    expect(presets[0]?.textContent?.trim()).toBe("Heute");
    expect(presets[1]?.textContent?.trim()).toBe("letzte 7 Tage");

    await act(async () => {
      (presets[0] as HTMLButtonElement).click();
    });
    expect(changes.at(-1)).toEqual({ after: "2026-12-03", before: "" });
  });

  it("the remaining presets keep counting days back", async () => {
    const changes: Partial<UIState>[] = [];
    const container = show(baseState(), changes);
    await openTimeField(container);

    await act(async () => {
      (container.querySelector("#rcs-age-7") as HTMLButtonElement).click();
    });
    expect(changes.at(-1)).toEqual({ after: "2026-11-26", before: "" });
  });

  it('when "Heute" is set, the chip names the day and highlights the preset', async () => {
    const container = show({ ...baseState(), after: "2026-12-03", before: "" });
    const chip = container.querySelector('[data-chips="time"] .rcs-chip--on');
    expect(chip?.textContent).toContain("Heute");

    await openTimeField(container);
    expect(container.querySelector("#rcs-age-0")?.getAttribute("aria-pressed")).toBe("true");
  });
});
