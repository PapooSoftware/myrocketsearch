// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Highlighting of the search words in a context message (card K-040).
 *
 * The marks stand in the SOURCE and not afterwards in the DOM: streamdown
 * rebuilds its components on every render, a mark set afterwards
 * would be gone again on the next picture. The source is Markdown, so
 * marks may land only in prose — in code, link targets, autolinks and
 * bare addresses they would cut Markdown or addresses apart.
 */

/**
 * Regions in which nothing is marked: fenced code blocks (also a
 * still open one), indented code lines, embedded code with arbitrarily
 * many backticks, Markdown links including target, everything in angle brackets
 * (HTML and autolinks), HTML entities — a mark in the middle of `&amp;` splits
 * the character, exactly as src/search/highlight.ts for the hit snippet
 * already treats it — as well as e-mail addresses, `www.` addresses and bare
 * addresses whose autolink a mark inside would destroy.
 */
const PROTECTED =
  /```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|(`+)[\s\S]*?\1|(?:^|\n)[ \t]{4}[^\n]*|!?\[[^\]\n]*\]\([^)\n]*\)|<[^>\n]*>|&[a-zA-Z#0-9]{1,10};|[\w.+-]+@[\w-]+(?:\.[\w-]+)+|www\.[^\s<>()[\]{}]+|https?:\/\/[^\s<>()[\]{}]+/g;

/** An address in angle brackets that should stay as an autolink. */
const AUTOLINK = /^<(?:https?:\/\/|mailto:)[^\s<>]*>/i;

/**
 * Turns tag-like spots into text: without that the renderer reads `List<String>`
 * as an HTML tag and removes the spot together with its content. Addresses in angle
 * brackets stay exempt, so that GFM still recognises them as a link.
 */
export function escapeTags(text: string): string {
  let out = "";
  let last = 0;
  for (const match of text.matchAll(/</g)) {
    const index = match.index ?? 0;
    out += text.slice(last, index);
    out += AUTOLINK.test(text.slice(index)) ? "<" : "&lt;";
    last = index + 1;
  }
  return out + text.slice(last);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function markTerms(markdown: string, terms: readonly string[]): string {
  const words = [...new Set(terms.map((term) => term.trim()).filter((term) => term.length > 0))].sort(
    (a, b) => b.length - a.length,
  );
  if (words.length === 0) return markdown;
  const pattern = new RegExp(words.map(escapeRegExp).join("|"), "gi");
  const mark = (segment: string): string => segment.replace(pattern, (match) => `<mark>${match}</mark>`);

  let out = "";
  let last = 0;
  for (const part of markdown.matchAll(PROTECTED)) {
    const index = part.index ?? 0;
    out += mark(markdown.slice(last, index));
    out += part[0];
    last = index + part[0].length;
  }
  return out + mark(markdown.slice(last));
}
