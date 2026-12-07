// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The error codes of the service (K-101a).
 *
 * The code is the stable part of an error response: the interface turns it into
 * a sentence in the person's language, so a code without a text shows a key,
 * and a text without a code can never be shown. This test holds both sides
 * together, the same way the agent's stream codes are held.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ERROR_CODES } from "../../src/http/codes.ts";

const root = new URL("../..", import.meta.url).pathname;
const book = (language: string): Record<string, string> =>
  JSON.parse(readFileSync(join(root, "web/i18n", `${language}.json`), "utf8")) as Record<string, string>;

const german = book("de");
const english = book("en");
const codes = Object.values(ERROR_CODES);

describe("error codes", () => {
  it("are unique and snake_case", () => {
    expect(new Set(codes).size, "duplicate code in ERROR_CODES").toBe(codes.length);
    const wrong = codes.filter((code) => !/^[a-z]+(_[a-z]+)*$/.test(code));
    expect(wrong, "codes must be snake_case").toEqual([]);
  });

  it("have a text in both languages", () => {
    for (const code of codes) {
      expect(german[`errors.${code}`], `de.json misses errors.${code}`).toBeTypeOf("string");
      expect(english[`errors.${code}`], `en.json misses errors.${code}`).toBeTypeOf("string");
    }
  });

  it("have no text in the books that no code produces", () => {
    const written = Object.keys(german)
      .filter((key) => key.startsWith("errors."))
      .map((key) => key.slice("errors.".length))
      .sort();
    // `unknown` is the fallback for a code the interface does not know.
    expect(written, "a text without a code").toEqual([...codes, "unknown"].sort());
  });
});
