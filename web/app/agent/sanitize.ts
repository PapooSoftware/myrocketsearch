// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Sanitizing of the paths that bring HTML into the page (card K-016, point L2).
 *
 * 1. The hit snippet comes as HTML from the service (only `<mark>`, see
 *    src/search/highlight.ts) and goes through `dangerouslySetInnerHTML`. It is
 *    sanitized as a string: DOMPurify, only `<mark>` is allowed.
 * 2. The agent answer is markdown and is rendered by streamdown. There the
 *    library sanitizes itself on the parsed tree — rehype-raw, then
 *    rehype-sanitize with its schema (for href it allows only http/https/mailto
 *    and relatives, for src only http/https) and rehype-harden. That is the
 *    sanitizing "in the client" that K-016 point L2 demands; it stands only one
 *    level deeper than DOMPurify and is more correct there.
 *
 *    DOMPurify on the markdown SOURCE was tested and discarded: it parses
 *    the text as HTML and in doing so tears answers apart. Proven: from
 *    "The tag `<script>` is dangerous. After it the rest follows." becomes
 *    "The tag `" — DOMPurify swallows the raw-text element content up to the
 *    end. Inline code like `Array<T>` likewise loses its content. A
 *    sanitizer that destroys answers is no protection.
 */

import DOMPurify from "dompurify";

/**
 * The service's snippet contains exclusively `<mark>`. Everything else
 * is removed, no attributes remain.
 */
export function sanitizeSnippet(html: string): string {
  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS: ["mark"],
    ALLOWED_ATTR: [],
    // Without these two switches DOMPurify leaves data-* and aria-* standing, and
    // the allowlist above would be only half the truth.
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
  });
}

/**
 * The pure text of a snippet — for the source list. It takes the same
 * path as the display: a second, unfiltered access to the same
 * service field would be the gap next to the closed door.
 */
export function snippetText(html: string): string {
  const holder = document.createElement("div");
  holder.innerHTML = sanitizeSnippet(html);
  return holder.textContent ?? "";
}
