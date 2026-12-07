// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Language choice of the interface (K-030).
 *
 * The language follows the account language of Rocket.Chat, then the
 * `ui.language` setting, then English. English is the fallback, not German: a
 * person whose language nobody knows understands English more likely than an
 * installation that merely happens to be set up in German.
 *
 * The maintained languages are those with a file in `web/i18n`. Everything else
 * is no choice: an account may carry `fr` or `en-US`, and then the next source
 * decides.
 */

/** The languages for which a file exists in `web/i18n`. */
export const UI_LANGUAGES = ["de", "en"] as const;

export type UiLanguage = (typeof UI_LANGUAGES)[number];

/**
 * The fallback when no source names a maintained language.
 */
export const FALLBACK_LANGUAGE: UiLanguage = "en";

function known(value: string | undefined): UiLanguage | undefined {
  if (value === undefined) return undefined;
  // Region and case drop away: `en-US` is English, `DE` is German.
  const primary = value.trim().toLowerCase().split(/[-_]/)[0];
  return UI_LANGUAGES.find((language) => language === primary);
}

export function resolveLanguage(accountLanguage: string | undefined, uiLanguage: string | undefined): UiLanguage {
  return known(accountLanguage) ?? known(uiLanguage) ?? FALLBACK_LANGUAGE;
}

/**
 * The word the agent prompt and the tool description put in front of a person
 * (K-096). "Deutsch"/"English" are the names the model gets; the prompt tells
 * it to answer in that language and to search with that language's words.
 */
export function promptLanguage(language: UiLanguage): string {
  return language === "en" ? "English" : "Deutsch";
}
