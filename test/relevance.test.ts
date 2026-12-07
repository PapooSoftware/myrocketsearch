// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture

import { describe, expect, it } from "vitest";
import { matchesWordBoundary, normalizeVariants } from "../eval/support.ts";

describe("matchesWordBoundary", () => {
  it("matches the searched word inside the sentence", () => {
    expect(matchesWordBoundary("Die Rechnung ist bezahlt", "Rechnung")).toBe(true);
  });

  it("matches regardless of upper and lower case", () => {
    expect(matchesWordBoundary("die RECHNUNG liegt vor", "rechnung")).toBe(true);
  });

  it("matches umlauts in both spellings", () => {
    expect(matchesWordBoundary("Die Kündigung erfolgt", "Kuendigung")).toBe(true);
    expect(matchesWordBoundary("Die Kuendigung erfolgt", "Kündigung")).toBe(true);
  });

  it("matches inflected forms", () => {
    expect(matchesWordBoundary("Die Kündigungen liegen vor", "Kündigung")).toBe(true);
    expect(matchesWordBoundary("Alle Rechnungen bezahlt", "Rechnung")).toBe(true);
  });

  it("does not match when the word is only contained in another word", () => {
    // Exactly this case made the substring baseline unusable: 18 of the 326
    // "Kündigung" hits were Ankündigungen.
    expect(matchesWordBoundary("Eine Ankündigung folgt", "Kündigung")).toBe(false);
    expect(matchesWordBoundary("Die Vertragskündigung", "Kündigung")).toBe(false);
  });

  it("does not match compound words", () => {
    expect(matchesWordBoundary("Die Kampagnenkontrolle war gut", "Kontrolle")).toBe(false);
  });

  it("requires all words when there are several", () => {
    expect(matchesWordBoundary("Rechnung und Vertrag liegen vor", "Rechnung Vertrag")).toBe(true);
    expect(matchesWordBoundary("Nur die Rechnung liegt vor", "Rechnung Vertrag")).toBe(false);
  });

  it("returns false for empty search text", () => {
    expect(matchesWordBoundary("irgendwas", "   ")).toBe(false);
  });

  it("treats regex metacharacters in the search text as text", () => {
    // Search text comes from the request, not from the code: it must not become
    // a pattern (no crash, no hit through a wildcard). The text deliberately does
    // NOT contain the probes, otherwise a hit would be correct.
    const text = "Der Preis ist hoch und die Rechnung liegt vor";
    for (const probe of ["a.*b", "4.*1", "(", "[a-z]+", "foo|bar", "a{2,}b", "^Rechnung$"]) {
      expect(() => matchesWordBoundary(text, probe)).not.toThrow();
      expect(matchesWordBoundary(text, probe)).toBe(false);
    }
  });

  it("does not match across an underscore compound", () => {
    // "lookup_kunde" is a single token for the tokenizer.
    expect(matchesWordBoundary("der lookup_kunde wurde gelöscht", "Kunde")).toBe(false);
  });
});

describe("normalizeVariants", () => {
  it("returns the spelling without and with ae/oe/ue", () => {
    expect(normalizeVariants("Kündigung")).toEqual(["kündigung", "kuendigung"]);
  });

  it("treats ß like ss", () => {
    expect(normalizeVariants("Straße")).toContain("strasse");
  });

  it("does not merge different words", () => {
    // With an a/o/u form, "Bär" would equal "Bar" and "schön" would equal "schon".
    expect(matchesWordBoundary("Der Bär läuft", "Bar")).toBe(false);
    expect(matchesWordBoundary("Das ist schön", "schon")).toBe(false);
  });
});
