// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German dictionary texts (empty.*, filters.*) as data.

/**
 * Empty state of the hit list. The requirement from K-015: without a filter set,
 * the sentence "Der Suchbegriff kommt vor, aber nicht mit dieser Auswahl." is not
 * true — there is no selection that one could remove. The test pins both cases to
 * the rendered text.
 */

import { h, render } from "preact";
import { afterEach, describe, expect, it } from "vitest";
import { EmptyState } from "../../web/app/panels.tsx";
import { createTranslator } from "../../web/app/i18n.ts";
import german from "../../web/i18n/de.json";
import type { SearchResponse } from "../../web/app/api.ts";

const t = createTranslator("de");

const empty: SearchResponse = { total: 0, hits: [], facets: { rooms: [], authors: [] }, warnings: [], tookMs: 3 };

let host: HTMLElement | undefined;

function show(props: Parameters<typeof EmptyState>[0]): string {
  host = document.createElement("div");
  document.body.appendChild(host);
  render(h(EmptyState, props), host);
  return host.textContent ?? "";
}

afterEach(() => {
  if (host !== undefined) render(null, host);
  host = undefined;
  document.body.innerHTML = "";
});

describe("Empty state", () => {
  it("says without a filter that the term does not occur", () => {
    const text = show({ t, result: empty, hasFilters: false, hasQuery: true, onDropFilter: () => undefined, onDropAll: () => undefined });
    expect(text).toContain(german["empty.introNoFilter"]);
    expect(text).not.toContain(german["empty.intro"]);
  });

  it("says with a filter that the selection is too narrow, and offers to remove it", () => {
    const relax = { ...empty, relaxedOptions: [{ filter: "rooms", total: 12 }], relaxedTotal: 40 };
    const text = show({ t, result: relax, hasFilters: true, hasQuery: true, onDropFilter: () => undefined, onDropAll: () => undefined });
    expect(text).toContain(german["empty.intro"]);
    expect(text).toContain(german["empty.withoutAll"]);
    expect(text).not.toContain(german["empty.introNoFilter"]);
  });

  it("says without a search term that the selection hits nothing", () => {
    const text = show({ t, result: empty, hasFilters: true, hasQuery: false, onDropFilter: () => undefined, onDropAll: () => undefined });
    expect(text).toContain(german["empty.introNoTerm"]);
  });

  it("names the new filters of code and file search (K-071)", () => {
    // A raw clause name ("image", "filetype") in the button would be no German for
    // readers; the label comes from the translation table.
    const relax = {
      ...empty,
      relaxedOptions: [{ filter: "image", total: 4 }, { filter: "filetype", total: 7 }],
      relaxedTotal: 11,
    };
    const text = show({ t, result: relax, hasFilters: true, hasQuery: true, onDropFilter: () => undefined, onDropAll: () => undefined });
    expect(text).toContain(german["filters.images"]);
    expect(text).toContain(german["filters.filetype"]);
    expect(text).not.toContain("image");
  });

  it("the button passes the clause name on for removal", () => {
    // The empty state offers the action; whether it WORKS is decided by the
    // caller. Without the pass-through the button would have no effect.
    const dropped: string[] = [];
    const relax = { ...empty, relaxedOptions: [{ filter: "video", total: 2 }], relaxedTotal: 2 };
    show({
      t,
      result: relax,
      hasFilters: true,
      hasQuery: true,
      onDropFilter: (filter: string) => dropped.push(filter),
      onDropAll: () => undefined,
    });
    const button = host?.querySelector("button");
    button?.click();
    expect(dropped).toEqual(["video"]);
  });
});
