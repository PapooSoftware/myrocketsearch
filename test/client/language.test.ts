// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Language choice of the interface (card K-030): account language, then the
 * `ui.language` setting, then English. German and English are maintained; any
 * other value is not a choice but a fallback.
 */

import { describe, expect, it } from "vitest";
import { readdirSync } from "node:fs";
import { UI_LANGUAGES, resolveLanguage } from "../../src/client/language.ts";

describe("Language choice of the interface", () => {
  it("takes the account language when it is a maintained language", () => {
    expect(resolveLanguage("en", "de")).toBe("en");
    expect(resolveLanguage("de", "en")).toBe("de");
  });

  it("falls back to ui.language when the account has no language", () => {
    expect(resolveLanguage(undefined, "de")).toBe("de");
    expect(resolveLanguage("", "en")).toBe("en");
  });

  it("falls back to ui.language when the account has a foreign language", () => {
    expect(resolveLanguage("fr", "de")).toBe("de");
    expect(resolveLanguage("zh-CN", "en")).toBe("en");
  });

  it("falls back to English when ui.language yields nothing either", () => {
    expect(resolveLanguage(undefined, undefined)).toBe("en");
    expect(resolveLanguage(undefined, "")).toBe("en");
    expect(resolveLanguage("fr", "fr")).toBe("en");
  });

  it("recognises the language with a region or in upper case", () => {
    expect(resolveLanguage("en-US", "de")).toBe("en");
    expect(resolveLanguage("DE", "")).toBe("de");
    expect(resolveLanguage(" de-AT ", "en")).toBe("de");
  });

  it("knows exactly the languages for which a file exists in web/i18n", () => {
    // Without this binding the list here and the files there would be two
    // truths: a language in UI_LANGUAGES without a file shows the key.
    const files = readdirSync(new URL("../../web/i18n", import.meta.url))
      .filter((name) => name.endsWith(".json"))
      .map((name) => name.slice(0, -".json".length))
      .sort();
    expect([...UI_LANGUAGES].sort()).toEqual(files);
  });
});
