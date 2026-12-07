// SPDX-License-Identifier: AGPL-3.0-only

import de from "../i18n/de.json";
import en from "../i18n/en.json";

const TABLES: Record<string, Record<string, string>> = {
  de: de as unknown as Record<string, string>,
  en: en as unknown as Record<string, string>,
};

/** The languages with a file in `web/i18n`. */
export type UiLanguage = "de" | "en";

export type Translator = (key: string, vars?: Record<string, string | number>) => string;

/**
 * A note on the search line in the language of the interface (K-101a).
 *
 * The service sends code and values, never a sentence: the same code carries the
 * German and the English version. An unknown code becomes the general
 * note, so that a key never stands on the screen.
 */
export function warningText(warning: { code: string; params?: Record<string, string> }, t: Translator): string {
  const key = `warnings.${warning.code}`;
  const text = t(key, warning.params ?? {});
  return text === key ? t("warnings.unknown") : text;
}

/**
 * The language for which a table exists (card K-030). Everything else is no
 * choice and falls back to English — the fallback, not the German source.
 * Region and spelling do not count: `en-US` is English.
 */
export function effectiveLanguage(language: string | undefined): UiLanguage {
  const primary = (language ?? "").trim().toLowerCase().split(/[-_]/)[0];
  return primary === "de" ? "de" : "en";
}

/**
 * Translator with fallback to English and finally to the key. The
 * tables can be supplied so that the fallback is testable without writing a gap
 * into a shipped file.
 */
export function createTranslator(
  language: string | undefined,
  tables: Record<string, Record<string, string>> = TABLES,
): Translator {
  const table = tables[effectiveLanguage(language)] ?? tables.en ?? {};
  return (key, vars) => {
    const text = table[key] ?? tables.en?.[key] ?? key;
    if (vars === undefined) return text;
    // One pass, so a value that itself looks like a placeholder ("{token}" in a
    // search line) stays the text it is instead of being filled in again — both
    // the names and the values here can come from what a person typed.
    return text.replace(/\{(\w+)\}/g, (whole, name: string) => {
      const value = vars[name];
      return value === undefined ? whole : String(value);
    });
  };
}

/** The copyright mark per §7(b) is deliberately the same wording independent of language. */
export const COPYRIGHT_CREDIT = "MyRocketSearch by Papoo Software & Media GmbH";
export const COPYRIGHT_URL = "https://github.com/PapooSoftware/myrocketsearch";

/** A part of a setting description: its label and its text (K-026). */
export interface DescriptionPart {
  label: string;
  text: string;
}

/**
 * The four parts of the description of a setting in the language of the
 * interface (K-101a).
 *
 * The key is derived from the setting key
 * (`settings.<key>.effect` and so on); the service no longer sends any text.
 * The labels stand as `admin.desc.*` in the same books so that display and
 * description do not drift apart.
 */
export function settingDescription(key: string, t: Translator): DescriptionPart[] {
  return [
    { label: t("admin.desc.effect"), text: t(`settings.${key}.effect`) },
    { label: t("admin.desc.when"), text: t(`settings.${key}.when`) },
    { label: t("admin.desc.typical"), text: t(`settings.${key}.typical`) },
    { label: t("admin.desc.limits"), text: t(`settings.${key}.limits`) },
  ];
}

/**
 * Label of an enumeration value (K-026): the stored abbreviation stays,
 * the word from `settings.<key>.option.<value>` is displayed. If it is missing, the
 * abbreviation stands there — never a key.
 */
export function optionLabel(key: string, value: string, t: Translator): string {
  const translationKey = `settings.${key}.option.${value}`;
  const text = t(translationKey);
  return text === translationKey ? value : text;
}

/**
 * The sentence for an error (K-101a).
 *
 * The service sends a fixed code; the text for it stands here in the language
 * of the interface (`errors.<code>`). An unknown code, a network error or
 * an answer without a code becomes the general sentence with the status — the
 * wording of the service never appears on the screen.
 */
export function errorText(error: { status?: number; code?: string } | undefined, t: Translator): string {
  if (error?.code !== undefined && error.code.length > 0) {
    const key = `errors.${error.code}`;
    const text = t(key);
    if (text !== key) return text;
  }
  return t("errors.unknown", { status: error?.status ?? 0 });
}
