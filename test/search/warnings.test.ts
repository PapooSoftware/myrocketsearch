// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: the inputs are German search aliases (nach:, hat:, is:) under test.

/**
 * The notes a search line produces (K-101a).
 *
 * A note is not an error, but it is read by a person, so it travels as a code
 * and the interface renders it in that person's language. This test holds the
 * code list, the English rendering and the two i18n books together: a code
 * without a text shows a key, a text without a code is dead weight.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseQuery } from "../../src/search/parse.ts";
import { QUERY_WARNING_CODES, warningText, type QueryWarningCode } from "../../src/search/warnings.ts";

const root = new URL("../..", import.meta.url).pathname;
const book = (language: string): Record<string, string> =>
  JSON.parse(readFileSync(join(root, "web/i18n", `${language}.json`), "utf8")) as Record<string, string>;

const german = book("de");
const english = book("en");

/** Every code the parser can produce, each with one input that produces it. */
const PRODUCERS: Array<[QueryWarningCode, string]> = [
  ["quotes_unclosed", '"offen'],
  ["filter_without_value", "in:"],
  ["unknown_value", "hat:pinnd"],
  ["unknown_value_as_text", "is:pinnd"],
  ["unknown_filter", "nonsense:value"],
  ["not_negatable", "-nach:2026-01-01"],
  ["invalid_date", "nach:2026-13-40"],
  ["no_extension", "filetype:."],
];

describe("warnings", () => {
  it("names the code and its values, not a sentence", () => {
    const [warning] = parseQuery("nach:2026-13-40").warnings;
    expect(warning).toEqual({ code: "invalid_date", params: { value: "2026-13-40", key: "nach" } });
  });

  it("has a text in both languages for every code", () => {
    const parsed = new Set<QueryWarningCode>();
    for (const [code, input] of PRODUCERS) {
      const codes = parseQuery(input).warnings.map((warning) => warning.code);
      expect(codes, `input ${input}`).toContain(code);
      parsed.add(code);
      expect(german[`warnings.${code}`], `de.json misses warnings.${code}`).toBeTypeOf("string");
      expect(english[`warnings.${code}`], `en.json misses warnings.${code}`).toBeTypeOf("string");
    }
    // Every code of the module is produced by one of the inputs above: otherwise
    // a new code would reach the interface without a text (fallback: "unknown").
    expect([...parsed].sort(), "a code without an input in PRODUCERS").toEqual([...QUERY_WARNING_CODES].sort());
    const written = Object.keys(german)
      .filter((key) => key.startsWith("warnings."))
      .map((key) => key.slice("warnings.".length))
      .sort();
    // `unknown` is the fallback for a code the interface does not know.
    expect(written, "a text without a code").toEqual([...parsed, "unknown"].sort());
  });

  it("renders English for the log and the agent", () => {
    expect(warningText({ code: "filter_without_value", params: { key: "in" } })).toBe(
      'Filter "in:" without a value was ignored.',
    );
    expect(warningText({ code: "quotes_unclosed", params: {} })).toContain("quote");
  });
});
