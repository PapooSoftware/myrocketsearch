// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German dictionary texts and German relative-time output as data.

/**
 * The "Gespeicherte Suchen" block in the right column (card K-024).
 *
 * What is checked is what can be checked without a browser: the term, the short
 * form of the filters, the relative time, the marker for an agent history, the
 * actions behind the buttons and the folding open and shut including ARIA. The
 * position of the column is measured by the browser test
 * (own/e2e/saved-searches.spec.ts).
 */

import { h, render } from "preact";
import { afterEach, describe, expect, it } from "vitest";
import { createTranslator } from "../../web/app/i18n.ts";
import { relativeTime } from "../../web/app/state.ts";
import { SavedSearches, type SavedSearchesProps } from "../../web/app/saved.tsx";
import type { SavedEntry } from "../../web/app/api.ts";

const t = createTranslator("de");

const now = Date.parse("2026-12-03T03:00:00.000Z");

function entry(overrides: Partial<SavedEntry> = {}): SavedEntry {
  return {
    id: "entry-1",
    q: "invoice",
    rooms: ["r1"],
    authors: [],
    authorsFree: [],
    after: "",
    before: "",
    hasFile: false,
    threads: "include",
    sort: "newest",
    createdAt: "2026-12-03T01:00:00.000Z",
    updatedAt: "2026-12-03T01:00:00.000Z",
    lastSeen: "2026-12-03T01:00:00.000Z",
    ...overrides,
  };
}

const calls: string[] = [];

let host: HTMLElement | undefined;

function props(overrides: Partial<SavedSearchesProps> = {}): SavedSearchesProps {
  return {
    t,
    language: "de",
    now,
    entries: [entry()],
    roomNames: new Map([["r1", "Channel one"]]),
    authorLabels: new Map([["mira", "Mira Sample"]]),
    onOpen: (item) => calls.push(`open:${item.id}`),
    onRefresh: (item) => calls.push(`refresh:${item.id}`),
    onSave: () => calls.push("save"),
    onDelete: (item) => calls.push(`delete:${item.id}`),
    onClearAgent: (item) => calls.push(`clearAgent:${item.id}`),
    onClearAll: () => calls.push("clearAll"),
    ...overrides,
  };
}

/**
 * Builds the block anew. A previous tree is torn down — two trees beside each
 * other leave duplicate ids in the document, and jsdom then no longer finds
 * `#id` in the subtree.
 */
async function show(overrides: Partial<SavedSearchesProps> = {}): Promise<HTMLElement> {
  if (host !== undefined) {
    render(null, host);
    host.remove();
  }
  host = document.createElement("div");
  document.body.appendChild(host);
  render(h(SavedSearches, props(overrides)), host);
  await flush();
  return host;
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function click(element: Element | null | undefined): Promise<void> {
  expect(element, "the target element stands in the tree").not.toBeNull();
  (element as HTMLElement).click();
  await flush();
}

afterEach(() => {
  calls.length = 0;
  if (host !== undefined) {
    render(null, host);
    host.remove();
    host = undefined;
  }
});

describe("relativeTime", () => {
  it("names minutes, hours and days", () => {
    expect(relativeTime("2026-12-03T02:58:00.000Z", "de", now)).toBe("vor 2 Minuten");
    expect(relativeTime("2026-12-03T01:00:00.000Z", "de", now)).toBe("vor 2 Stunden");
    expect(relativeTime("2026-11-30T03:00:00.000Z", "de", now)).toBe("vor 3 Tagen");
  });

  it("stays empty for an unusable timestamp", () => {
    expect(relativeTime("", "de", now)).toBe("");
    expect(relativeTime("no date", "de", now)).toBe("");
  });
});

describe("SavedSearches", () => {
  it("shows the term, the filters as a short form and the relative time", async () => {
    const view = await show();
    expect(view.textContent).toContain("invoice");
    expect(view.textContent).toContain("Channel one");
    expect(view.textContent).toContain("vor 2 Stunden");
  });

  it("names an entry without term and without agent question after its content", async () => {
    const view = await show({ entries: [entry({ q: "" })] });
    expect(view.textContent).toContain("Ohne Suchbegriff");
  });

  it("names an entry without a term by the first words of the agent question", async () => {
    const withAgent = entry({
      q: "",
      agent: { question: "Wie hoch war die Rechnung im letzten Quartal?", at: "2026-12-03T01:05:00.000Z" },
    });
    const view = await show({ entries: [withAgent] });
    expect(view.querySelector(".rcs-savedq")?.textContent).toBe("Wie hoch war die Rechnung…");
    expect(view.textContent, "the generic hint is gone").not.toContain("Ohne Suchbegriff");
  });

  it("leaves the question alone when it is no longer than five words", async () => {
    const withAgent = entry({
      q: "",
      agent: { question: "Wie hoch war die Rechnung", at: "2026-12-03T01:05:00.000Z" },
    });
    const view = await show({ entries: [withAgent] });
    expect(view.querySelector(".rcs-savedq")?.textContent).toBe("Wie hoch war die Rechnung");
  });

  it("collapses whitespace and line breaks of the question", async () => {
    const withAgent = entry({
      q: "",
      agent: { question: "  Wo steht\n\ndas?\tUnd\twarum?  ", at: "2026-12-03T01:05:00.000Z" },
    });
    const view = await show({ entries: [withAgent] });
    expect(view.querySelector(".rcs-savedq")?.textContent).toBe("Wo steht das? Und warum?");
  });

  it("keeps the term as the label when the entry carries one", async () => {
    const withAgent = entry({
      q: "invoice",
      agent: { question: "Wie hoch war die Rechnung im letzten Quartal?", at: "2026-12-03T01:05:00.000Z" },
    });
    const view = await show({ entries: [withAgent] });
    expect(view.querySelector(".rcs-savedq")?.textContent).toBe("invoice");
  });

  it("cuts a question of one very long word and keeps surrogate pairs intact", async () => {
    const long = entry({
      q: "",
      agent: {
        question: "Donaudampfschifffahrtsgesellschaftskapitaenswitwenrentenversicherungsanstalt",
        at: "2026-12-03T01:05:00.000Z",
      },
    });
    const view = await show({ entries: [long] });
    const label = view.querySelector(".rcs-savedq")?.textContent ?? "";
    expect(label.length, "bounded in length").toBeLessThanOrEqual(61);
    expect(label.endsWith("…"), "marked as cut").toBe(true);
    expect(label.slice(0, -1), "the cut is a prefix of the question").toBe(
      "Donaudampfschifffahrtsgesellschaftskapitaenswitwenrentenvers",
    );

    const emoji = entry({
      q: "",
      agent: { question: "🚀".repeat(70), at: "2026-12-03T01:05:00.000Z" },
    });
    const emojiView = await show({ entries: [emoji] });
    const emojiLabel = emojiView.querySelector(".rcs-savedq")?.textContent ?? "";
    expect(emojiLabel).toBe(`${"🚀".repeat(60)}…`);
    expect(emojiLabel, "no lone surrogate").not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it("cuts between characters a reader sees, not inside them", async () => {
    // A heart with the emoji selector, a family of three joined by ZWJ and a
    // flag of two regional indicators: each of them is one character for the
    // reader and several code points for the string.
    const joined = entry({
      q: "",
      agent: { question: `a${"❤️".repeat(70)}`, at: "2026-12-03T01:05:00.000Z" },
    });
    const view = await show({ entries: [joined] });
    expect(view.querySelector(".rcs-savedq")?.textContent).toBe(`a${"❤️".repeat(59)}…`);

    const family = entry({
      q: "",
      agent: { question: "👨‍👩‍👧".repeat(70), at: "2026-12-03T01:05:00.000Z" },
    });
    const familyView = await show({ entries: [family] });
    expect(familyView.querySelector(".rcs-savedq")?.textContent).toBe(`${"👨‍👩‍👧".repeat(60)}…`);

    const flag = entry({
      q: "",
      agent: { question: "🇩🇪".repeat(70), at: "2026-12-03T01:05:00.000Z" },
    });
    const flagView = await show({ entries: [flag] });
    expect(flagView.querySelector(".rcs-savedq")?.textContent).toBe(`${"🇩🇪".repeat(60)}…`);
  });

  it("keeps right-to-left text whole", async () => {
    const arabic = entry({
      q: "",
      agent: { question: "ما هو المبلغ الإجمالي للفاتورة في الربع الأخير؟", at: "2026-12-03T01:05:00.000Z" },
    });
    const view = await show({ entries: [arabic] });
    expect(view.querySelector(".rcs-savedq")?.textContent).toBe("ما هو المبلغ الإجمالي للفاتورة…");
  });

  it("uses the same label for the delete button of an entry without a term", async () => {
    const withAgent = entry({
      q: "",
      agent: { question: "Wie hoch war die Rechnung im letzten Quartal?", at: "2026-12-03T01:05:00.000Z" },
    });
    const view = await show({ entries: [withAgent] });
    expect(view.querySelector("[data-rcs-saved-delete]")?.getAttribute("title")).toBe(
      "Eintrag „Wie hoch war die Rechnung…“ löschen",
    );
  });

  it("marks an entry with an agent history", async () => {
    const withAgent = entry({
      agent: { question: "How much?", answer: "120 Euro [1].", citations: [], at: "2026-12-03T01:05:00.000Z" },
    });
    const view = await show({ entries: [withAgent] });
    expect(view.querySelector("[data-rcs-saved-agent='true']"), "the marker").not.toBeNull();
    const plain = await show({ entries: [entry()] });
    expect(plain.querySelector("[data-rcs-saved-agent='true']")).toBeNull();
  });

  it("opens an entry with one click", async () => {
    const view = await show();
    await click(view.querySelector(".rcs-savedopen"));
    expect(calls).toEqual(["open:entry-1"]);
  });

  it("saves the current search through the button", async () => {
    const view = await show();
    const button = [...view.querySelectorAll("button")].find((element) => element.textContent?.includes("Suche speichern"));
    await click(button);
    expect(calls).toEqual(["save"]);
  });

  it("deletes an entry through its own button", async () => {
    const view = await show();
    await click(view.querySelector("[data-rcs-saved-delete]"));
    expect(calls).toEqual(["delete:entry-1"]);
  });

  it('offers "Antwort löschen" only with a history present', async () => {
    const withAgent = entry({
      agent: { question: "How much?", answer: "120 Euro [1].", citations: [], at: "2026-12-03T01:05:00.000Z" },
    });
    const view = await show({ entries: [withAgent] });
    await click(view.querySelector("[data-rcs-saved-clear-agent]"));
    expect(calls).toEqual(["clearAgent:entry-1"]);
  });

  it('does not show "Antwort löschen" without a history', async () => {
    const view = await show();
    expect(view.querySelector("[data-rcs-saved-clear-agent]")).toBeNull();
  });

  it('offers "Suche aktualisieren" only on the opened entry', async () => {
    const closed = await show();
    expect(closed.querySelector("[data-rcs-saved-refresh]")).toBeNull();
    const opened = await show({ activeId: "entry-1" });
    await click(opened.querySelector("[data-rcs-saved-refresh]"));
    expect(calls).toEqual(["refresh:entry-1"]);
  });

  it("folds the list shut through the button and reports the state via ARIA", async () => {
    const view = await show();
    const toggle = view.querySelector(".rcs-savedtoggle");
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    await click(toggle);
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(view.querySelector(".rcs-savedlist")).toBeNull();
    await click(toggle);
    expect(view.querySelector(".rcs-savedlist")).not.toBeNull();
  });

  it("empties the whole list only after a confirmation", async () => {
    const view = await show();
    const button = view.querySelector("[data-rcs-saved-clear-all]");
    await click(button);
    expect(calls, "the first click only asks").toEqual([]);
    expect(button?.textContent).toContain("Wirklich alles löschen");
    await click(button);
    expect(calls).toEqual(["clearAll"]);
  });

  it('does not show "Verlauf löschen" without entries', async () => {
    const view = await show({ entries: [] });
    expect(view.querySelector("[data-rcs-saved-clear-all]")).toBeNull();
  });

  it("points with aria-controls at an existing body", async () => {
    const view = await show();
    const toggle = view.querySelector(".rcs-savedtoggle");
    const id = toggle?.getAttribute("aria-controls") ?? "";
    expect(view.querySelector(`#${id}`), "the body stands in the tree").not.toBeNull();
  });

  it("says with an empty list that nothing is saved yet", async () => {
    const view = await show({ entries: [] });
    expect(view.textContent).toContain("Noch nichts gespeichert");
    expect(view.querySelector(".rcs-savedlist")).toBeNull();
  });

  it("reports a load error without inventing the list", async () => {
    const view = await show({ entries: [], error: true });
    expect(view.textContent).toContain("konnten nicht geladen oder geändert werden");
  });

  it("shows the dot and the number of new hits", async () => {
    const view = await show({ entries: [entry({ newCount: 3 })] });
    const badge = view.querySelector("[data-rcs-saved-count]");
    expect(badge, "the counter stands on the entry").not.toBeNull();
    expect(badge?.textContent).toContain("3");
    expect(badge?.textContent).toContain("neue Treffer");
  });

  it("shows no dot without growth", async () => {
    const zero = await show({ entries: [entry({ newCount: 0 })] });
    expect(zero.querySelector("[data-rcs-saved-count]")).toBeNull();
    const unknown = await show({ entries: [entry()] });
    expect(unknown.querySelector("[data-rcs-saved-count]")).toBeNull();
  });

  it("says with a fixed period that nothing new can come", async () => {
    const view = await show({ entries: [entry({ before: "2026-11-01", fixedPeriod: true })] });
    const hint = view.querySelector("[data-rcs-saved-fixed]");
    expect(hint, "the hint stands on the entry").not.toBeNull();
    expect(hint?.textContent).toContain("Fester Zeitraum");
    const open = await show({ entries: [entry()] });
    expect(open.querySelector("[data-rcs-saved-fixed]")).toBeNull();
  });
});

describe("List with many entries (K-035)", () => {
  /** Six entries: from five on the list gets a height of its own. */
  function many(count: number): SavedEntry[] {
    return Array.from({ length: count }, (_, index) =>
      entry({ id: `entry-${index + 1}`, q: `Term ${index + 1}`, updatedAt: `2026-12-03T0${index}:00:00.000Z` }),
    );
  }

  it("limits the height from five entries on and makes the list reachable by keyboard", async () => {
    const view = await show({ entries: many(5) });
    const list = view.querySelector(".rcs-savedlist");
    expect(list, "the list stands in the tree").not.toBeNull();
    expect(list?.classList.contains("rcs-savedlist--scroll"), "own height").toBe(true);
    // The focused box scrolls with the arrow keys; without tabindex it would
    // not be reachable with the keyboard.
    expect(list?.getAttribute("tabindex"), "reachable with the keyboard").toBe("0");
  });

  it("leaves a short list in the flow of the column", async () => {
    const view = await show({ entries: many(4) });
    const list = view.querySelector(".rcs-savedlist");
    expect(list?.classList.contains("rcs-savedlist--scroll"), "no own height").toBe(false);
    expect(list?.getAttribute("tabindex"), "no own stop for the keyboard").toBeNull();
  });

  it('leaves the head and "Verlauf löschen" outside the scrolling area', async () => {
    const view = await show({ entries: many(6) });
    const list = view.querySelector(".rcs-savedlist") as HTMLElement;
    expect(list.querySelector(".rcs-savedtoggle"), "the head does not scroll along").toBeNull();
    expect(list.querySelector("[data-rcs-saved-clear-all]"), "the delete button does not scroll along").toBeNull();
    expect(view.querySelector(".rcs-savedtoggle"), "the head stands in the column").not.toBeNull();
    expect(view.querySelector("[data-rcs-saved-clear-all]"), "the delete button stands in the column").not.toBeNull();
  });
});
