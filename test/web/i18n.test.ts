// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: Compares the German dictionary values with the English one.

/**
 * Dictionaries and their use.
 *
 * The page is bilingual; a key only one language knows shows the key itself in
 * the other case ("filters.clear"). This test keeps both lists congruent and
 * checks that every literally used key stands in both files. Composed keys
 * (`roomType.${…}`, `filters.…`) it does not check — there the key does not
 * stand literally in the code.
 */

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SETTINGS } from "../../src/config/schema.ts";
import { SECTION_ORDER } from "../../src/admin/settingsView.ts";
import { createTranslator, errorText, optionLabel, settingDescription, warningText } from "../../web/app/i18n.ts";
import { DEFAULT_OPENER, shortcutRows } from "../../web/app/shortcuts.tsx";

const root = new URL("../..", import.meta.url).pathname;
const read = (language: string): Record<string, string> =>
  JSON.parse(readFileSync(join(root, "web/i18n", `${language}.json`), "utf8")) as Record<string, string>;

const german = read("de");
const english = read("en");

/**
 * The error codes the agent service sends itself. Read from the source instead
 * of maintained by hand: that way a new code without a text stands out, and a
 * text nobody sends.
 */
function serverErrorCodes(): string[] {
  const dir = join(root, "src/agent");
  const codes = new Set<string>();
  for (const entry of readdirSync(dir)) {
    if (!entry.endsWith(".ts")) continue;
    const source = readFileSync(join(dir, entry), "utf8");
    for (const match of source.matchAll(/code:\s*"([a-z_]+)"/g)) {
      if (match[1] !== undefined) codes.add(match[1]);
    }
  }
  // "aborted" and "truncated" arise in the client (stream.ts), not in the service.
  codes.delete("aborted");
  codes.delete("truncated");
  return [...codes].sort();
}

/** Error codes that arise in the client (status mapping and stream state). */
const CLIENT_CODES = [
  "auth",
  "busy",
  "forbidden",
  "internal",
  "limit",
  "network",
  "no_provider",
  "protocol",
  "too_large",
  "truncated",
  "unavailable",
];

/** Keys that stand in the code literally as t("…"). */
function usedKeys(): Set<string> {
  const dir = join(root, "web/app");
  const used = new Set<string>();
  // The administration lies in web/app/admin; without the subfolder its keys
  // would count as unused.
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules") continue;
        walk(path);
        continue;
      }
      if (!entry.name.endsWith(".ts") && !entry.name.endsWith(".tsx")) continue;
      const source = readFileSync(path, "utf8");
      for (const match of source.matchAll(/\bt\(\s*"([a-zA-Z][\w.]*)"/g)) {
        if (match[1] !== undefined) used.add(match[1]);
      }
    }
  };
  walk(dir);
  return used;
}

describe("Dictionaries", () => {
  it("know the same keys", () => {
    const onlyGerman = Object.keys(german).filter((key) => !(key in english));
    const onlyEnglish = Object.keys(english).filter((key) => !(key in german));
    expect(onlyGerman, "only in de.json").toEqual([]);
    expect(onlyEnglish, "only in en.json").toEqual([]);
  });

  it("have no empty text in any language", () => {
    for (const [language, book] of [
      ["de", german],
      ["en", english],
    ] as const) {
      const empty = Object.entries(book)
        .filter(([, value]) => value.trim() === "")
        .map(([key]) => key);
      expect(empty, `empty texts in ${language}.json`).toEqual([]);
    }
  });

  it("have no key the code does not use", () => {
    // web/app/syntax.ts uses the chip labels and tokens with a literal t(...)
    // since K-096, so nothing of the syntax group needs an excuse any more.
    const dynamic = new Set<string>();
    // The effects of the shortcut overview (K-050) come from a
    // table (t(row.labelKey) in web/app/shortcuts.tsx). The list is read from the
    // source instead of maintained here: if a row drops out, its
    // permission drops out with it.
    for (const row of shortcutRows(DEFAULT_OPENER)) dynamic.add(row.labelKey);
    const used = usedKeys();
    // Room types come from a template: t(`roomType.${room.type}`), the
    // agent's error texts from the event stream: t(`agent.error.${code}`).
    // The error texts are not excused unchecked: the test below
    // compares them against the codes of service and client.
    const templated = (key: string): boolean =>
      key.startsWith("roomType.") ||
      key.startsWith("agent.error.") ||
      key.startsWith("errors.") ||
      key.startsWith("warnings.") ||
      key.startsWith("settings.") ||
      key.startsWith("admin.section.");
    const unused = Object.keys(german).filter((key) => !used.has(key) && !dynamic.has(key) && !templated(key));
    expect(unused, "no code uses this key").toEqual([]);
  });

  it("have exactly one text for every error code of the service", () => {
    // The error texts hang on a template. Without this comparison every key with
    // the prefix would be excused and a typo would never stand out.
    const codes = [...new Set([...serverErrorCodes(), ...CLIENT_CODES])].sort();
    expect(codes.length, "error codes found").toBeGreaterThan(15);
    for (const code of codes) {
      expect(german, `de.json is missing ${code}`).toHaveProperty([`agent.error.${code}`]);
      expect(english, `en.json is missing ${code}`).toHaveProperty([`agent.error.${code}`]);
    }
    const written = Object.keys(german).filter((key) => key.startsWith("agent.error."));
    expect(written.sort(), "no text without an error code").toEqual(codes.map((code) => `agent.error.${code}`).sort());
  });

  it("contain every key used literally in the code", () => {
    const used = usedKeys();
    expect(used.size, "keys used in the code found").toBeGreaterThan(20);
    const missing = [...used].filter((key) => !(key in german) || !(key in english));
    expect(missing, "keys are missing in the dictionary").toEqual([]);
  });
});

describe("Fallback of the translation (K-030)", () => {
  it("takes the English texts for an unknown language, not the German ones", () => {
    // What is maintained is de and en. An account language such as fr is no
    // choice; the interface falls back on English, not on the German source.
    expect(createTranslator("fr")("boot.retry")).toBe("Try again");
    expect(createTranslator("en-US")("boot.retry")).toBe("Try again");
  });

  it("takes the English text for a missing key", () => {
    // Checked with tables of its own: the shipped ones are complete, the
    // branch would otherwise count as unreachable.
    const t = createTranslator("de", { de: { only: "German only" }, en: { only: "German", extra: "English only" } });
    expect(t("only")).toBe("German only");
    expect(t("extra"), "the key is missing in German").toBe("English only");
    expect(createTranslator("de", { de: {}, en: { extra: "English only" } })("extra")).toBe("English only");
  });

  it("names a description and a choice label in English also for an unknown language", () => {
    // An unknown language code falls back on English (K-030), so also
    // here: the description and the word of a choice value.
    const french = createTranslator("fr");
    expect(settingDescription("ui.language", french)[0]?.text).toBe(english["settings.ui.language.effect"]);
    expect(optionLabel("ui.language", "de", french)).toBe("German");
  });});

describe("Setting descriptions from the dictionaries (K-026)", () => {
  const PARTS = ["effect", "when", "typical", "limits"] as const;

  it("describes every setting of the schema with the four parts", () => {
    // The service no longer sends a text (K-101a): what the administration
    // shows stands in the two books, complete in both languages.
    for (const spec of SETTINGS) {
      for (const part of PARTS) {
        const key = `settings.${spec.key}.${part}`;
        expect(german[key], `de.json is missing ${key}`).toBeTypeOf("string");
        expect(english[key], `en.json is missing ${key}`).toBeTypeOf("string");
      }
    }
  });

  it("has only these parts for every setting of the schema", () => {
    const written = Object.keys(german).filter((key) => /^settings\..+\.(effect|when|typical|limits)$/.test(key));
    const expected = SETTINGS.flatMap((spec) => PARTS.map((part) => `settings.${spec.key}.${part}`));
    expect(written.sort()).toEqual(expected.sort());
  });

  it("labels every choice value of the schema in both languages", () => {
    for (const spec of SETTINGS) {
      for (const option of spec.options ?? []) {
        const key = `settings.${spec.key}.option.${option.value}`;
        expect(german[key], `de.json is missing ${key}`).toBeTypeOf("string");
        expect(english[key], `en.json is missing ${key}`).toBeTypeOf("string");
      }
    }
    const written = Object.keys(german).filter((key) => /^settings\..+\.option\..+$/.test(key));
    const expected = SETTINGS.flatMap((spec) => (spec.options ?? []).map((option) => `settings.${spec.key}.option.${option.value}`));
    expect(written.sort()).toEqual(expected.sort());
  });

  it("shows the four parts with the interface's labels", () => {
    const germanTranslator = createTranslator("de");
    const parts = settingDescription("ui.language", germanTranslator);
    expect(parts.map((part) => part.label)).toEqual([
      german["admin.desc.effect"],
      german["admin.desc.when"],
      german["admin.desc.typical"],
      german["admin.desc.limits"],
    ]);
    expect(parts[0]?.text).toBe(german["settings.ui.language.effect"]);
    const englishParts = settingDescription("ui.language", createTranslator("en"));
    expect(englishParts[3]?.text).toBe(english["settings.ui.language.limits"]);
  });

  it("shows the word of a choice value, otherwise the abbreviation", () => {
    const germanTranslator = createTranslator("de");
    expect(optionLabel("ui.language", "de", germanTranslator)).toBe("Deutsch");
    // A value from an older version has no word: the abbreviation stays.
    expect(optionLabel("ui.language", "xx", germanTranslator)).toBe("xx");
  });
});

describe("Sections of the administration (K-101a)", () => {
  it("has a heading in both languages for every id of the order", () => {
    // The service sends ids (general … operations); the heading comes
    // from the book. A missing id would otherwise show "filters" naked.
    for (const section of SECTION_ORDER) {
      const key = `admin.section.${section}`;
      expect(german[key], `de.json is missing ${key}`).toBeTypeOf("string");
      expect(english[key], `en.json is missing ${key}`).toBeTypeOf("string");
    }
  });

  it("has no heading for a section that does not exist", () => {
    const written = Object.keys(german)
      .filter((key) => key.startsWith("admin.section."))
      .map((key) => key.slice("admin.section.".length))
      .sort();
    expect(written).toEqual([...SECTION_ORDER].sort());
  });
});

describe("The sentence for an error code (K-101a)", () => {
  it("takes the code's text in the interface's language", () => {
    const germanTranslator = createTranslator("de");
    expect(errorText({ status: 429, code: "rate_limited" }, germanTranslator)).toBe(german["errors.rate_limited"]);
    expect(errorText({ status: 429, code: "rate_limited" }, createTranslator("en"))).toBe(english["errors.rate_limited"]);
  });

  it("falls back on the general sentence with the status for an unknown code", () => {
    // A code this version does not know (older service, new code):
    // better a general sentence than a key on the screen.
    const germanTranslator = createTranslator("de");
    const text = errorText({ status: 418, code: "from_tomorrow" }, germanTranslator);
    expect(text).toBe(german["errors.unknown"].split("{status}").join("418"));
  });

  it("names a sentence without code and status, not an empty spot", () => {
    const germanTranslator = createTranslator("de");
    expect(errorText(undefined, germanTranslator)).toBe(german["errors.unknown"].split("{status}").join("0"));
  });
});

describe("Placeholders in the translator (K-101a)", () => {
  it("fills in in one pass even when a value looks like a placeholder", () => {
    // Name values come from the search line and can themselves contain "{token}"
    // (for instance has:{token}); a second pass would show the text twice.
    const germanTranslator = createTranslator("de", {
      de: { demo: "Value {a} and {b}" },
      en: { demo: "value {a} and {b}" },
    });
    expect(germanTranslator("demo", { a: "{b}", b: "two" })).toBe("Value {b} and two");
  });

  it("leaves a placeholder standing for which there is no value", () => {
    const germanTranslator = createTranslator("de", { de: { demo: "Value {a}" }, en: { demo: "value {a}" } });
    expect(germanTranslator("demo", {})).toBe("Value {a}");
  });

  it("replaces the placeholder of a search line's note exactly once", () => {
    const germanTranslator = createTranslator("de");
    const text = warningText({ code: "unknown_value_as_text", params: { value: "{token}", key: "is", token: "{token}" } }, germanTranslator);
    expect(text.split("{token}").length - 1).toBe(2);
  });
});
