// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The shortcuts of the search page (card K-050) — in one place.
 *
 * The overview in the browser (`?`), the button in the help and the table in
 * `docs/user-help` show the same keys. That is why the list stands here and
 * nowhere else: `test/web/shortcuts.test.ts` reads the doc and compares it
 * with this source, so that a changed key does not stay behind in the doc.
 *
 * Only what really takes effect in the page is included. Ctrl+Enter “opens the
 * first room” was the old head-field search (`ui.enterBehavior`); the field was
 * dropped with K-020, the key no longer exists here.
 */

import { useEffect, useRef } from "preact/hooks";
import type { Translator } from "./i18n.ts";
import { Icon } from "./icons.tsx";

/** The opener key in the default state (`ui.shortcut`, src/config/schema.ts). */
export const DEFAULT_OPENER = "Strg+Umschalt+F";

/** A row of the overview: `combos` are ways that do the same thing. */
export interface ShortcutRow {
  id: string;
  combos: string[][];
  labelKey: string;
}

/** Names of the keys in both maintained languages. */
const KEY_LABELS: Record<"de" | "en", Record<string, string>> = {
  de: { ctrl: "Strg", shift: "Umschalt", alt: "Alt", enter: "Enter", escape: "Esc", tab: "Tab", arrowup: "↑", arrowdown: "↓" },
  en: { ctrl: "Ctrl", shift: "Shift", alt: "Alt", enter: "Enter", escape: "Esc", tab: "Tab", arrowup: "↑", arrowdown: "↓" },
};

function languageOf(language: string): "de" | "en" {
  return (language ?? "").trim().toLowerCase().startsWith("de") ? "de" : "en";
}

/**
 * Splits a key as it stands in the setting (“Strg+Umschalt+F”,
 * “Ctrl+K”, “/”) into its members. German and English are equally valid: the
 * service stores the text the administration entered.
 */
export function parseShortcut(text: string): string[] {
  return text
    .split("+")
    .map((token) => token.trim().toLowerCase())
    .filter((token) => token.length > 0)
    .map((token) => {
      if (token === "strg" || token === "ctrl" || token === "control" || token === "cmd" || token === "command") return "ctrl";
      if (token === "umschalt" || token === "shift") return "shift";
      if (token === "option") return "alt";
      return token;
    });
}

/** A key in the language of the interface; letters upper case, characters as they are. */
export function keysLabel(keys: readonly string[], language: string): string {
  const labels = KEY_LABELS[languageOf(language)];
  return keys
    // Object.hasOwn: a name from the prototype chain ("constructor") is no
    // key; without the check the function text of Object would stand there.
    // A letter with a digit stays together upper case ("f5" -> "F5"), otherwise the
    // overview would show a key that does not appear on the keyboard like that.
    .map((key) => (Object.hasOwn(labels, key) ? (labels[key] as string) : /^[a-z][0-9]{0,2}$/.test(key) ? key.toUpperCase() : key))
    .join("+");
}

/** All rows of the overview; `opener` is `config.shortcut` from the service. */
export function shortcutRows(opener: string): ShortcutRow[] {
  // A setting cleared to empty does not mean "no shortcut": the loader keeps
  // the key it ships with then (web/loader/loader.ts), and the overview shows
  // the same one. Two ways to the same key stand there once.
  //
  // Ctrl+K is also in the Rocket.Chat client itself (8.9:
  // dynamic/client/navbar/NavBarSearch/NavBarSearch.tsx, `$mod+K`): in the
  // chat page both listeners fire, because they hang on the same window.
  // Finding from K-050, belongs to K-020 and is not fixed here.
  const open = parseShortcut(opener);
  const openKeys = open.length > 0 ? open : parseShortcut(DEFAULT_OPENER);
  const combos: string[][] = [];
  for (const combo of [openKeys, ["ctrl", "k"]]) {
    if (!combos.some((known) => known.join("+") === combo.join("+"))) combos.push(combo);
  }
  return [
    { id: "open", combos, labelKey: "keys.open" },
    { id: "focus", combos: [["/"]], labelKey: "keys.focus" },
    { id: "choose", combos: [["arrowdown"], ["arrowup"]], labelKey: "keys.choose" },
    { id: "search", combos: [["enter"]], labelKey: "keys.search" },
    { id: "tab", combos: [["tab"]], labelKey: "keys.tab" },
    { id: "escape", combos: [["escape"]], labelKey: "keys.escape" },
    { id: "help", combos: [["?"], ["ctrl", "/"]], labelKey: "keys.help" },
  ];
}

/** The keys of a row as text: ways separated with “ / ”. */
export function shortcutText(row: ShortcutRow, language: string): string {
  return row.combos.map((combo) => keysLabel(combo, language)).join(" / ");
}

export interface ShortcutKeysProps {
  t: Translator;
  language: string;
  /** The opener key set in the service (`config.shortcut`). */
  opener: string;
  onClose: () => void;
}

/**
 * The box over the page. No window of its own, no second page: Escape
 * closes it, the focus stays inside until it is closed.
 */
export function ShortcutKeys({ t, language, opener, onClose }: ShortcutKeysProps) {
  const box = useRef<HTMLDivElement | null>(null);
  const close = useRef<HTMLButtonElement | null>(null);
  const before = useRef<Element | null>(null);

  // The box takes the focus and gives it back when it closes; without that
  // it would stand at the start of the document after Escape instead of where the person was.
  useEffect(() => {
    before.current = document.activeElement;
    close.current?.focus();
    return () => {
      const previous = before.current;
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  const focusables = (): HTMLElement[] => {
    const found = box.current?.querySelectorAll<HTMLElement>("button:not([disabled]), [href], [tabindex]:not([tabindex='-1'])");
    return found === undefined ? [] : [...found];
  };

  // Focus trap: Tab leads in a circle inside the box. Escape is caught by the page, because
  // the closing is decided in one place (app.tsx, Escape effect).
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== "Tab") return;
    const list = focusables();
    if (list.length === 0) return;
    const current = list.indexOf(document.activeElement as HTMLElement);
    const next = event.shiftKey ? (current <= 0 ? list.length - 1 : current - 1) : (current + 1) % list.length;
    event.preventDefault();
    list[next]?.focus();
  };

  return (
    <div
      class="rcs-keys"
      data-rcs-keys="1"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div class="rcs-keysbox" role="dialog" aria-modal="true" aria-labelledby="rcs-keys-title" ref={box} onKeyDown={onKeyDown}>
        <div class="rcs-keyshead">
          <h2 class="rcs-keysh" id="rcs-keys-title">
            {t("keys.title")}
          </h2>
          <button
            type="button"
            class="rcs-button rcs-button--ghost rcs-keysclose"
            aria-label={t("keys.close")}
            title={t("keys.close")}
            onClick={onClose}
            ref={close}
          >
            <Icon name="x" />
          </button>
        </div>
        <dl class="rcs-keyslist">
          {shortcutRows(opener).map((row) => (
            <div class="rcs-keysrow" key={row.id}>
              <dt>
                <kbd>{shortcutText(row, language)}</kbd>
              </dt>
              <dd>{t(row.labelKey)}</dd>
            </div>
          ))}
        </dl>
        <p class="rcs-keyshint">{t("keys.hint")}</p>
      </div>
    </div>
  );
}
