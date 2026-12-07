// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Highlighting of the finding in the hit.
 *
 * The excerpt arises here and not in the browser, and it arises from the
 * masked text: the order — first mask, then highlight — is the whole trick.
 * The other way round a message text could bring `<mark>` or a `<script>` into
 * the page, and the hit list would be an invitation.
 *
 * The delivered text is therefore HTML, but only from a fixed set of tags:
 * `<mark>`. Everything else in the message text is masked.
 */

/**
 * Length of the excerpt in characters; nobody reads longer in a hit row. The
 * same number stands in the request to the highlighter of OpenSearch; it
 * counts markup and entities along and therefore delivers somewhat more than
 * 300 characters, and it sets no ellipsis character.
 */
export const SNIPPET_LENGTH = 300;
/**
 * Excerpt from a file content: shorter, because the file name stands above it
 * as a heading and the line would otherwise become too long.
 */
export const FILE_SNIPPET_LENGTH = 240;
/** How much text stays in front of the finding, so that the context is visible. */
const LEAD_IN = 80;

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface Prepared {
  /** Masked version for the output. */
  escaped: string;
  /** Masked search words, longest first: otherwise a short word cuts into a long one. */
  terms: string[];
}

function prepare(text: string, terms: string[]): Prepared {
  const escapedTerms = [...new Set(terms.map((term) => term.trim()).filter((term) => term.length > 0).map(escapeHtml))];
  escapedTerms.sort((a, b) => b.length - a.length);
  return { escaped: escapeHtml(text), terms: escapedTerms };
}

/** First finding of one of the search words; -1 when none occurs. */
function firstMatch(haystack: string, terms: string[]): { index: number; length: number } {
  const lower = haystack.toLowerCase();
  let best: { index: number; length: number } = { index: -1, length: 0 };
  for (const term of terms) {
    const index = lower.indexOf(term.toLowerCase());
    if (index === -1) continue;
    if (best.index === -1 || index < best.index) best = { index, length: term.length };
  }
  return best;
}

function highlight(window: string, terms: string[]): string {
  if (terms.length === 0) return window;
  // One pass with an alternation instead of a loop: otherwise a search word
  // like "mark" would also hit an already inserted <mark>.
  const pattern = new RegExp(terms.map(escapeRegExp).join("|"), "gi");
  // Entity names stay untouched: "quot" must not cut apart the quotation mark.
  // A finding that CONTAINS an entity, by contrast, is the searched text
  // itself: `<b>` stands in the excerpt as `&lt;b&gt;`, and whoever searches
  // for it wants exactly this place marked. Therefore the whole text is marked
  // in one go and only a finding is SKIPPED that begins in the middle of an
  // entity.
  const entities: Array<[number, number]> = [];
  for (const entity of window.matchAll(/&[a-zA-Z#0-9]{1,10};/g)) {
    const start = entity.index ?? 0;
    entities.push([start, start + entity[0].length]);
  }
  const insideEntity = (index: number): boolean => entities.some(([start, end]) => index > start && index < end);
  return window.replace(pattern, (match, offset: number) => (insideEntity(offset) ? match : `<mark>${match}</mark>`));
}

/**
 * Builds the excerpt of a message around the first finding.
 * Returns HTML with only `<mark>` tags (the rest masked).
 */
export function buildSnippet(text: string, terms: string[], maxLength = SNIPPET_LENGTH): string {
  const { escaped, terms: preparedTerms } = prepare(text, terms);
  if (escaped.length <= maxLength) return highlight(escaped, preparedTerms);

  const match = firstMatch(escaped, preparedTerms);
  if (match.index === -1) {
    return `${highlight(escaped.slice(0, maxLength), preparedTerms)}…`;
  }

  let start = Math.max(0, match.index - LEAD_IN);
  let end = Math.min(escaped.length, start + maxLength);
  // The finding must stand completely in the window, even when it is long.
  if (match.index + match.length > end) {
    end = Math.min(escaped.length, match.index + match.length + LEAD_IN);
    start = Math.max(0, end - maxLength);
  }

  const prefix = start > 0 ? "…" : "";
  const suffix = end < escaped.length ? "…" : "";
  return `${prefix}${highlight(escaped.slice(start, end), preparedTerms)}${suffix}`;
}

/**
 * Does one of the findings occur in this text? The same rule as in the
 * excerpt, so that highlighting and selection of the text do not run apart.
 */
export function containsTerm(text: string, terms: string[]): boolean {
  const prepared = terms.map((term) => term.trim()).filter((term) => term.length > 0);
  if (prepared.length === 0) return false;
  return firstMatch(text, prepared).index !== -1;
}
