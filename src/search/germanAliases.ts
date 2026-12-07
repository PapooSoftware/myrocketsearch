// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture

/**
 * The German words of the search syntax.
 *
 * They are a feature, not a leftover: people who search in German write
 * `raum:`, `nach:` and `heute`, the interface shows them (K-096) and the parser
 * accepts them beside the English forms. That makes this file German data about
 * German, exactly like tools/german-words.txt, and it carries the marker the
 * language check exempts. Everything else in src/ is English.
 *
 * One list per operator; every consumer builds its set from here, so a new
 * alias is added once.
 */
export const GERMAN_ALIASES = {
  /** `raum:` — room by name. */
  room: ["raum"],
  /** `erwaehnt:` — mentioned person (the umlaut form is not accepted). */
  mentions: ["erwaehnt"],
  /** `nach:` — earliest date. */
  after: ["nach"],
  /** `vor:` — latest date. */
  before: ["vor"],
  /** `hat:` — attachment kind. */
  has: ["hat"],
  /** `dateityp:` — file extension. */
  fileType: ["dateityp"],
  /** `aus` is accepted for `off` (reconcile.time). */
  off: ["aus"],
  /** `ist:` — state (thread, pinned, edited). */
  is: ["ist"],
  /** `dateiname:` — file name only. */
  fileName: ["dateiname"],
  /** `sortierung:` — sort order. */
  sort: ["sortierung"],
} as const;

/** The German values of `hat:` and `ist:`. */
export const GERMAN_VALUES = {
  file: ["datei", "anhang"],
  image: ["bild"],
  edited: ["bearbeitet"],
  pinned: ["angeheftet"],
} as const;

/** The German sort words, mapped to the stored value. */
export const GERMAN_SORT_VALUES: ReadonlyMap<string, "newest" | "oldest" | "relevance"> = new Map([
  ["neueste", "newest"],
  ["aelteste", "oldest"],
  ["älteste", "oldest"],
  ["alt", "oldest"],
  ["relevanz", "relevance"],
]);

/** The German day words, as an offset from today in the person's time zone. */
export const GERMAN_DAY_WORDS: ReadonlyMap<string, number> = new Map([
  ["heute", 0],
  ["gestern", -1],
  ["vorgestern", -2],
]);
