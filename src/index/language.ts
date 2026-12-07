// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The analyzer profile of the index (K-096).
 *
 * One index serves the whole installation, so the language of the analyzer is
 * an installation property and cannot follow the account language of a person.
 * It is set once through RCSEARCH_INDEX_LANGUAGE and only read afterwards: a
 * change touches every token in the index and therefore needs a rebuild.
 *
 * Three profiles exist. `de` is the chain the evaluation selected (dictionary
 * decompounding, German normalization, light stemming, word list); `en` stems
 * English and needs no word list; `neutral` is the honest fallback for every
 * other language — standard tokenizer, lowercase, ASCII folding, no stemming,
 * because a stemmer of the wrong language hides more than it finds.
 *
 * The configured value is a language code, not a profile name: `fr` means "this
 * installation speaks French", and the index does what it can without a French
 * chain instead of refusing to start. A value that is not a language code at all
 * is a typo and stops the start with a message that names the setting.
 */

/** The profiles with an analyzer chain under opensearch/analyzers/. */
export type LangProfile = "de" | "en" | "neutral";

export const LANG_PROFILES: readonly LangProfile[] = ["de", "en", "neutral"];

/** The profile used when nothing is configured; English is the release default. */
export const DEFAULT_INDEX_LANGUAGE: LangProfile = "en";

export function isLangProfile(value: string): value is LangProfile {
  return (LANG_PROFILES as readonly string[]).includes(value);
}

/** A primary language subtag: two or three letters, as in `de` or `fil`. */
const LANGUAGE_CODE = /^[a-z]{2,3}$/;

/**
 * The profile for a configured value.
 *
 * Region and spelling do not count (`de-AT` is German). Every other language
 * code becomes `neutral`; the profile name itself is accepted so an operator can
 * ask for the neutral chain explicitly.
 */
export function resolveIndexLanguage(value: string): LangProfile {
  const trimmed = value.trim().toLowerCase();
  if (trimmed.length === 0) return DEFAULT_INDEX_LANGUAGE;
  if (isLangProfile(trimmed)) return trimmed;
  const primary = trimmed.split(/[-_]/)[0] ?? "";
  if (!LANGUAGE_CODE.test(primary)) {
    throw new Error(
      `invalid value for RCSEARCH_INDEX_LANGUAGE: expected a language code such as de or en, ` +
        `or one of de, en, neutral (was "${value}")`,
    );
  }
  return primary === "de" ? "de" : primary === "en" ? "en" : "neutral";
}
