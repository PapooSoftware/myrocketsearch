// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German dictionary labels of the sort select as data.

/**
 * Sort select of the summary line (2.1.0, draft point 4).
 *
 * It replaces the segmented control next to the filters: one Fuselage select box
 * that names the current order, opens the three orders, keeps the ids
 * `#rcs-sort-<mode>` of the buttons and their `aria-pressed` promise, and
 * carries the current value on the trigger in `data-sort` (the browser specs
 * read it there).
 */

import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it } from "vitest";
import { SortSelect } from "../../web/app/filters.tsx";
import { createTranslator } from "../../web/app/i18n.ts";

const t = createTranslator("de");
let host: HTMLElement | undefined;

afterEach(() => {
  host?.remove();
  host = undefined;
});

/** Mounts the select and applies every choice like the page does. */
function show(
  value: "newest" | "relevance" | "oldest",
  changes: Array<"newest" | "relevance" | "oldest"> = [],
): HTMLElement {
  host = document.createElement("div");
  document.body.appendChild(host);
  let current = value;
  const draw = (): void => {
    render(
      h(SortSelect, {
        t,
        value: current,
        onChange: (mode: "newest" | "relevance" | "oldest") => {
          current = mode;
          changes.push(mode);
          draw();
        },
      }),
      host as HTMLElement,
    );
  };
  draw();
  return host;
}

function click(element: Element | null): void {
  act(() => {
    (element as HTMLElement).click();
  });
}

describe("Sortier-Auswahl der Zusammenfassung", () => {
  it("nennt die aktuelle Reihenfolge am geschlossenen Feld", () => {
    const container = show("newest");
    const trigger = container.querySelector("#rcs-sort") as HTMLButtonElement;
    expect(trigger.dataset.sort).toBe("newest");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.textContent).toContain("Neueste");
    expect((container.querySelector(".rcs-sortlist") as HTMLElement).hidden).toBe(true);
  });

  it("öffnet die drei Reihenfolgen und meldet die gewählte", () => {
    const changes: Array<"newest" | "relevance" | "oldest"> = [];
    const container = show("newest", changes);
    click(container.querySelector("#rcs-sort"));
    expect((container.querySelector(".rcs-sortlist") as HTMLElement).hidden).toBe(false);
    expect(container.querySelectorAll("#rcs-sort-newest, #rcs-sort-relevance, #rcs-sort-oldest")).toHaveLength(3);

    click(container.querySelector("#rcs-sort-relevance"));
    expect(changes).toEqual(["relevance"]);
    // The list closes after the choice, the trigger carries the new value.
    expect((container.querySelector(".rcs-sortlist") as HTMLElement).hidden).toBe(true);
    const trigger = container.querySelector("#rcs-sort") as HTMLButtonElement;
    expect(trigger.dataset.sort).toBe("relevance");
    expect((container.querySelector("#rcs-sort-relevance") as HTMLElement).getAttribute("aria-pressed")).toBe(
      "true",
    );
  });

  it("schliesst sich mit Escape ohne die Auswahl zu ändern", () => {
    const changes: Array<"newest" | "relevance" | "oldest"> = [];
    const container = show("oldest", changes);
    click(container.querySelector("#rcs-sort"));
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect((container.querySelector(".rcs-sortlist") as HTMLElement).hidden).toBe(true);
    expect(changes).toEqual([]);
  });
});
