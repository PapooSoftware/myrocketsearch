// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture

/**
 * The German words of an export file.
 *
 * An export follows the language of the person who asked for it (K-096), so a
 * German archive gets German column headers, a German note and a German file
 * name. That is German data for German readers, the same kind as
 * web/i18n/de.json, and it carries the marker the language check exempts.
 */
export const GERMAN_EXPORT = {
  columns: ["Zeit", "Raum", "Person", "Text", "Kennung", "Link"],
  /** The note a truncated file carries; `{total}` and `{written}` are filled in. */
  note: "{total} Treffer insgesamt, ausgegeben wurden {written} (Grenze je Ausgabe).",
  noteHeadingMarkdown: "**Hinweis:**",
  noteHeadingCsv: "# Hinweis:",
  filePrefix: "treffer",
} as const;
