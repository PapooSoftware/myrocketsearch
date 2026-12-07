// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture

/**
 * The German words of the search syntax, as patterns for the interface.
 *
 * A German interface shows `raum:`, `nach:` and `ist:angeheftet`, so the search
 * line may carry them; the chip logic has to recognise them to say what a filter
 * took away. That is German data about German, like src/search/germanAliases.ts,
 * and it carries the marker the language check exempts. `test/web/app.test.ts`
 * holds these patterns against the parser in src/search/parse.ts.
 */

/**
 * Does the search line itself carry a filter — `in:`/`raum:`, `autor:`/`from:`,
 * `nach:`/`after:`, `vor:`/`before:`, `hat:`/`has:`, `on:`, `is:`/`ist:`,
 * `@name`, `#raum`? For the empty state that is the difference between
 * "selection too narrow" and "the term does not occur". The marks mirror the
 * search syntax in `src/search/parse.ts`; `test/web/app.test.ts` holds both sides
 * against each other.
 */
export const SYNTAX_FILTER =
  /(^|\s)-?(in|raum|room|autor|author|from|user|u|mentions|erwaehnt|hat|has):\S|(^|\s)-?(is|ist):(thread|pinned|angeheftet|mention|edited|bearbeitet)\b|(^|\s)-?(nach|after|vor|before|on|dateiname|filename|filetype|dateityp):\S|(^|\s)[@#][^\s:]+/i;

export const SYNTAX_MARKS: Record<string, RegExp> = {
  // `room:` is an alias for `in:` (K-072). The positive form only: a negation
  // (`-in:`) is not a filter chip and must not be caught here.
  in: /(^|\s)((in|raum|room):[^\s]+|#[^\s]+)/gi,
  pinned: /(^|\s)(is|ist):(pinned|angeheftet)\b/gi,
  after: /(^|\s)((nach|after):[^\s]+|on:[^\s]+)/gi,
  before: /(^|\s)((vor|before):[^\s]+|on:[^\s]+)/gi,
  // `has:link` stands only in the search line; the attachment filter is called
  // `has` and stays a field of the address (K-059).
  link: /(^|\s)(hat|has):link\b/gi,
  // Likewise `mentions:`/`erwaehnt:` (K-059) and the alias `is:mention` (K-072):
  // no address column, but a clause name in the answer — without this mark the
  // hint "without this filter" would show a button without effect.
  mentions: /(^|\s)((mentions|erwaehnt):[^\s]+|is:mention\b)/gi,
  // `is:edited`/`ist:bearbeitet` (K-072): its own clause name `edited`.
  edited: /(^|\s)(is|ist):(edited|bearbeitet)\b/gi,
  // Images, videos and file type likewise stand only in the search line (K-071).
  image: /(^|\s)(hat|has):(bild|image)\b/gi,
  video: /(^|\s)(hat|has):video\b/gi,
  // The attachment filter (K-104): the answer names the clause `has`, the
  // search line carries `hat:anhang`/`has:attachment` or `hat:datei`/`has:file`.
  // `link`, `bild` and `video` have their own marks and must survive.
  has: /(^|\s)(hat|has):(datei|file|anhang|attachment)\b/gi,
  filetype: /(^|\s)(filetype|dateityp):[^\s]+/gi,
};

