// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture

/**
 * The German syntax line of the search tool (K-096).
 *
 * The words a person reads are the words the model should search with: a
 * German interface shows `raum:` and `heute`, so the German model call offers
 * the same operators. The parser accepts both sets, so a German operator from
 * an older conversation keeps working. German data for German readers, marked
 * for the language check like web/i18n/de.json.
 */
export const GERMAN_SEARCH_TOOL_DESCRIPTION =
  "Durchsucht die Nachrichten der eigenen Räume. Antwort: total und hits (n = Zitatnummer); " +
  "passende Räume getrennt unter rooms, ohne Zitatnummer. q darf leer bleiben, wenn ein Filter gilt. " +
  'Syntax wie im Suchfeld: "Wortfolge"; -wort schließt aus; wort* Wortanfang; OR trennt Alternativen. ' +
  "Filter: in:raum; autor:name; @name; #raum; mentions:name; hat:datei|link|bild|video; " +
  "is:pinned; is:edited; is:thread; dateiname:bericht; filetype:pdf; order:new|old. " +
  "Datum in nach:, vor:, on: als JJJJ-MM-TT, auch JJJJ-MM oder JJJJ; heute, gestern. " +
  "Jeder Filter verneinbar (-in:raum).";
