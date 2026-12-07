// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German alias chips (in:, autor:, hat:anhang, nach:, vor:) as data.

/**
 * The chip row that inserts search syntax (K-096).
 *
 * The chips, the syntax help and the agent prompt show one set of words per
 * interface language: German shows `autor:`/`hat:anhang`/`nach:`, English shows
 * `author:`/`has:attachment`/`after:`. The parser accepts both, so an old link
 * and a saved search keep working — the test proves it for every chip.
 */

import { describe, expect, it } from "vitest";
import { parseQuery } from "../../src/search/parse.ts";
import { createTranslator } from "../../web/app/i18n.ts";
import { syntaxChips } from "../../web/app/syntax.ts";

const tokens = (language: string): string[] =>
  syntaxChips(createTranslator(language)).map((chip) => chip.token);

describe("syntaxChips (K-096)", () => {
  it("names the German words for a German interface", () => {
    expect(tokens("de")).toEqual(["in:", "autor:", "hat:anhang", "nach:", "vor:", '"…"', "-wort"]);
  });

  it("names the English words for an English interface", () => {
    expect(tokens("en")).toEqual(["in:", "author:", "has:attachment", "after:", "before:", '"…"', "-word"]);
  });

  it("every chip inserts something the parser understands", () => {
    // A date operator needs a date, everything else a word: the point is that
    // the chip's own token is understood, not that every value is.
    const dates = new Set(["nach:", "after:", "vor:", "before:"]);
    for (const language of ["de", "en"]) {
      for (const chip of syntaxChips(createTranslator(language))) {
        const value = dates.has(chip.token) ? "2026-12-01" : "example";
        const input = chip.token.endsWith(":") ? `${chip.token}${value}` : chip.token;
        const parsed = parseQuery(input);
        expect(parsed.warnings, `${chip.token} in ${language}`).toEqual([]);
      }
    }
  });

  it("keeps a label next to every chip", () => {
    for (const chip of syntaxChips(createTranslator("en"))) {
      expect(chip.label.length, chip.token).toBeGreaterThan(0);
      expect(chip.label, `label of ${chip.token} is translated`).not.toBe("");
    }
  });
});
