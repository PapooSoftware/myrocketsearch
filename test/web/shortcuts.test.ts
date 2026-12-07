// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German key labels from the de translator as data.

/**
 * The shortcut list (card K-050) and its agreement with the user help.
 *
 * The overview in the browser and the table in `docs/user-help` show the same
 * shortcuts. A second, hand-kept list would drift apart as soon as someone
 * changes a key — that is why this test reads the docs and compares them with the
 * source.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTranslator } from "../../web/app/i18n.ts";
import { DEFAULT_OPENER, keysLabel, parseShortcut, shortcutRows, shortcutText } from "../../web/app/shortcuts.tsx";

const root = new URL("../..", import.meta.url).pathname;

describe("Spelling of the keys", () => {
  it("splits the configured key into its parts", () => {
    expect(parseShortcut("Strg+Umschalt+F")).toEqual(["ctrl", "shift", "f"]);
    expect(parseShortcut("Ctrl+K")).toEqual(["ctrl", "k"]);
    expect(parseShortcut("/")).toEqual(["/"]);
  });

  it("writes a key in the language of the interface", () => {
    expect(keysLabel(["ctrl", "shift", "f"], "de")).toBe("Strg+Umschalt+F");
    expect(keysLabel(["ctrl", "shift", "f"], "en")).toBe("Ctrl+Shift+F");
    expect(keysLabel(["arrowdown", "arrowup"], "de")).toBe("↓+↑");
    // A configured function key stands there as it stands on the keyboard.
    expect(keysLabel(["ctrl", "f5"], "de")).toBe("Strg+F5");
  });
});

describe("The list of shortcuts", () => {
  it("names open, jump into the field, suggestions, start, close and the overview itself", () => {
    const ids = shortcutRows(DEFAULT_OPENER).map((row) => row.id);
    expect(ids).toEqual(["open", "focus", "choose", "search", "tab", "escape", "help"]);
  });

  it("lists the configurable open key of the setting and not a fixed one", () => {
    const open = shortcutRows("Strg+Alt+S").find((row) => row.id === "open");
    expect(open?.combos).toEqual([["ctrl", "alt", "s"], ["ctrl", "k"]]);
  });

  it("lets an emptied open key fall back to the delivered state", () => {
    // With an empty value the loader keeps its delivered key (web/loader/loader.ts);
    // the overview must show the same one, otherwise it keeps quiet about a key
    // that keeps working.
    const open = shortcutRows("  ").find((row) => row.id === "open");
    expect(open?.combos).toEqual([
      ["ctrl", "shift", "f"],
      ["ctrl", "k"],
    ]);
  });

  it("names a shortcut that does the same twice only once", () => {
    const open = shortcutRows("Strg+K").find((row) => row.id === "open");
    expect(open?.combos).toEqual([["ctrl", "k"]]);
  });

  it("writes only keys of the list, even for a name from the prototype chain", () => {
    // An administrator may enter anything; "constructor" is no key name and may
    // not land as function text in the box.
    expect(keysLabel(["constructor"], "de")).toBe("constructor");
    expect(keysLabel(["tostring"], "en")).toBe("tostring");
  });

  it("has a key and a text in both languages for every row", () => {
    for (const language of ["de", "en"] as const) {
      const t = createTranslator(language);
      for (const row of shortcutRows(DEFAULT_OPENER)) {
        expect(shortcutText(row, language), `${row.id}: no key`).not.toBe("");
        expect(t(row.labelKey), `${row.id}/${language}: no text`).not.toBe(row.labelKey);
      }
    }
  });
});

describe("Agreement with the user help", () => {
  // Since 04.12.2026 there is only the English documentation (Carsten's decision);
  // the agreement is therefore checked once against docs/user-help.md.
  const docs: Array<[string, string]> = [["en", join(root, "docs/user-help.md")]];

  for (const [language, path] of docs) {
    it(`names every row of the overview with key and effect in ${language}`, () => {
      const text = readFileSync(path, "utf8");
      const t = createTranslator(language);
      const missing = shortcutRows(DEFAULT_OPENER)
        .filter((row) => {
          const keys = `| ${shortcutText(row, language)} |`;
          return !text.split("\n").some((line) => line.includes(keys) && line.includes(t(row.labelKey)));
        })
        .map((row) => `${shortcutText(row, language)} — ${t(row.labelKey)}`);
      expect(missing, `rows missing in ${path}`).toEqual([]);
    });
  }
});
