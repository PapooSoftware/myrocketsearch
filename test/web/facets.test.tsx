// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German facet labels from de.json as data.

/**
 * The right column in the main area (card K-017). Below about 1000 pixels of
 * frame width the column becomes a collapsible bar above the hit list. What is
 * checked here is the state of the bar: labelling, ARIA, opening and closing, and
 * that the facets stay in the tree — the width itself is measured by Playwright.
 */

import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it } from "vitest";
import { Facets, type FacetsProps } from "../../web/app/panels.tsx";
import { createTranslator } from "../../web/app/i18n.ts";
import german from "../../web/i18n/de.json";
import type { Facet } from "../../web/app/api.ts";

const t = createTranslator("de");

const rooms: Facet[] = [
  { key: "r1", name: "Channel one", count: 12 },
  { key: "r2", name: "Channel two", count: 4 },
];
const authors: Facet[] = [{ key: "anna", name: "Anna", count: 9 }];

const clicked: string[] = [];

function props(): FacetsProps {
  return {
    t,
    facets: { rooms, authors },
    rooms: [],
    authors: [],
    onRoom: (key) => clicked.push(`room:${key}`),
    onAuthor: (key) => clicked.push(`author:${key}`),
  };
}

let host: HTMLElement | undefined;

function show(): HTMLElement {
  host = document.createElement("div");
  document.body.appendChild(host);
  render(h(Facets, props()), host);
  return host;
}

function toggle(container: HTMLElement): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>(".rcs-facets-toggle");
  expect(button, "the bar has a toggle").not.toBeNull();
  return button as HTMLButtonElement;
}

afterEach(() => {
  if (host !== undefined) render(null, host);
  host = undefined;
  clicked.length = 0;
  document.body.innerHTML = "";
});

describe("Right column as a bar", () => {
  it("names rooms and people and is collapsed", () => {
    const container = show();
    const button = toggle(container);

    expect(button.textContent).toContain(german["facets.rooms"]);
    expect(button.textContent).toContain(german["facets.authors"]);
    // Collapsed as the starting position: in the main area the column should not
    // push the list away before someone opens it.
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector(".rcs-facets")?.classList.contains("rcs-facets--collapsed")).toBe(true);
  });

  it("connects the toggle with the content via aria-controls", () => {
    const container = show();
    const button = toggle(container);
    const id = button.getAttribute("aria-controls");

    expect(id, "aria-controls names a target").toBeTruthy();
    const body = container.querySelector(`#${id as string}`);
    expect(body, "the named target stands in the tree").not.toBeNull();
    expect(body?.classList.contains("rcs-facets-body")).toBe(true);
  });

  it("opens on click and closes again", async () => {
    const container = show();
    const button = toggle(container);
    const aside = container.querySelector(".rcs-facets");

    await act(async () => button.click());
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(aside?.classList.contains("rcs-facets--collapsed")).toBe(false);

    await act(async () => button.click());
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(aside?.classList.contains("rcs-facets--collapsed")).toBe(true);
  });

  it("keeps the facets in the tree so that the wide column shows them", async () => {
    const container = show();
    // Collapsed, the content is hidden by CSS only: the facet buttons stay in the
    // tree, because from 1000 pixels on the column shows them without any doing,
    // and a re-render must not lose the selection.
    const room = Array.from(container.querySelectorAll<HTMLElement>(".rcs-facet")).find((element) =>
      element.textContent?.includes("Channel one"),
    );
    expect(room, "the room facet stands in the tree").toBeDefined();

    await act(async () => (room as HTMLElement).click());
    expect(clicked).toEqual(["room:r1"]);
  });

  it("shows no bar without facets that would have nothing to open", () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    render(
      h(Facets, {
        ...props(),
        facets: { rooms: [], authors: [] },
      }),
      host,
    );

    expect(host.querySelector(".rcs-facets-toggle"), "no toggle without facets").toBeNull();
  });
});
