// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: the German sample words (rechnung/rechnungslisten) are the behaviour under test.

/**
 * The per-suggestion count asks `term` against `msg.exact` (src/search/suggest.ts).
 * That only holds while this analyzer neither decompounds nor stems the word:
 * otherwise „rechnung“ would count documents with „rechnungslisten“ again and
 * the rule from K-014 would be broken in silence. The test pins the chain.
 *
 * K-096: the mapping names the analyzer through a slot; the profile substituted
 * at index creation decides the name. The rule holds for every profile, so the
 * check runs over all of them.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LANG_PROFILES, loadIndexDefinition } from "../../src/index/mapping.ts";

const root = new URL("../..", import.meta.url).pathname;

interface Analysis {
  analyzer: Record<string, { tokenizer: string; filter: string[] }>;
  filter: Record<string, { type: string }>;
}

function analysisOf(profile: string): Analysis {
  const file = JSON.parse(readFileSync(join(root, "opensearch/analyzers", `${profile}.json`), "utf8")) as {
    settings: { analysis: Analysis };
  };
  return file.settings.analysis;
}

const analyzers = analysisOf("de");

describe("analyzer of the whole-word count", () => {
  it("msg.exact uses the same analyzer when writing and when searching", async () => {
    for (const profile of LANG_PROFILES) {
      const mapping = (await loadIndexDefinition(profile)).mappings as {
        properties: { msg: { fields: Record<string, { analyzer?: string; search_analyzer?: string }> } };
      };
      const field = mapping.properties.msg.fields.exact;
      expect(field?.analyzer, profile).toBe(`${profile}_exact`);
      expect(field?.search_analyzer, profile).toBe(`${profile}_exact`);
    }
  });

  it("de_exact decompounds and does not stem", () => {
    const analyzer = analyzers.analyzer.de_exact;
    expect(analyzer, "de_exact missing").toBeDefined();
    expect(analyzer?.tokenizer).toBe("standard");
    expect(analyzer?.filter).toEqual(["lowercase"]);
    // No decompounding of compound words, no stem, no normalization: the term
    // stays one term.
    const kinds = analyzer?.filter.map((name) => analyzers.filter[name]?.type ?? name) ?? [];
    expect(kinds).not.toContain("dictionary_decompounder");
    expect(kinds).not.toContain("german_normalization");
    expect(kinds).not.toContain("stemmer");
  });

  it("the exact analyzer of every profile neither decompounds nor stems", () => {
    for (const profile of LANG_PROFILES) {
      const analysis = analysisOf(profile);
      const exact = analysis.analyzer[`${profile}_exact`];
      expect(exact, `${profile}_exact missing`).toBeDefined();
      expect(exact?.tokenizer, profile).toBe("standard");
      // Lowercase only: ASCII folding would already fold `Müller` to `Muller`
      // and the exact count would then differ from what the word search finds.
      expect(exact?.filter, profile).toEqual(["lowercase"]);
    }
  });
});
