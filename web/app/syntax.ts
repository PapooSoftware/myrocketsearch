// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The chip row that inserts search syntax (K-096).
 *
 * The words are the interface's words: a person reading English gets `author:`
 * and `after:`, a person reading German gets the German forms of both. The tokens
 * live in web/i18n, so both languages carry them and the test on both sides
 * proves that the parser accepts every chip it shows.
 */

import type { Translator } from "./i18n.ts";

export interface SyntaxChip {
  /** The text the chip inserts into the search field. */
  token: string;
  /** The short label under the token. */
  label: string;
}

export function syntaxChips(t: Translator): SyntaxChip[] {
  return [
    { token: t("syntax.token.rooms"), label: t("filters.rooms") },
    { token: t("syntax.token.authors"), label: t("filters.authors") },
    { token: t("syntax.token.attachment"), label: t("syntax.attachment") },
    { token: t("syntax.token.after"), label: t("filters.after") },
    { token: t("syntax.token.before"), label: t("filters.before") },
    { token: t("syntax.token.phrase"), label: t("syntax.phrase") },
    { token: t("syntax.token.exclude"), label: t("syntax.exclude") },
  ];
}
