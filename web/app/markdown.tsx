// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A message as Markdown — for the context rows of the hit list
 * (card K-040).
 *
 * `streamdown` renders and cleans up on the parsed tree (rehype-raw →
 * rehype-sanitize → rehype-harden, see agent/sanitize.ts). Three ingredients come
 * from here: tag-like spots in the text become text beforehand (escapeTags), the
 * search words marked in the source (markTerms), `<mark>` stands as the only
 * additional tag in the allowlist, and links open in a new
 * tab, while images from a message are not loaded. Own
 * rehypePlugins would be wrong: streamdown sets them INSTEAD OF the standard chain
 * and would drop the cleaning.
 *
 * Consequence of the reading as Markdown: a message is read as in Rocket.Chat itself
 * (emphasis, lists, code, links). What is not Markdown stays
 * text — for that escapeTags takes care of the angle brackets.
 */

import type { ComponentChildren } from "preact";
import { lazy, Suspense } from "preact/compat";
import { useMemo } from "preact/hooks";
import { escapeTags, markTerms } from "./markdown.ts";

// streamdown weighs around 560 kB with dependencies; it is loaded only when
// a context row appears. The results page therefore stays lean.
const Streamdown = lazy(() => import("streamdown").then((module) => ({ default: module.Streamdown })));

/** Stable across renders: otherwise streamdown rebuilds its components on every picture. */
const COMPONENTS = {
  a: (props: { href?: string; children?: ComponentChildren }) => (
    <a href={props.href} target="_blank" rel="noopener noreferrer">
      {props.children}
    </a>
  ),
  // An image in a message would call a foreign host when displayed
  // (tracking pixel, IP, timestamp). The link stays visible as text.
  img: (props: { src?: string; alt?: string }) => (
    <span class="rcs-mdimg" title={props.src ?? ""}>
      {props.alt ?? props.src ?? ""}
    </span>
  ),
};

const ALLOWED_TAGS = { mark: [] };
const CONTROLS = { code: false, table: false, image: false };

export interface MessageMarkdownProps {
  /** The message text as Markdown. */
  text: string;
  /** The search words of the search bar; empty means: mark nothing. */
  terms?: readonly string[];
}

export function MessageMarkdown({ text, terms = [] }: MessageMarkdownProps) {
  const source = useMemo(() => markTerms(escapeTags(text), terms), [text, terms]);
  return (
    <div class="rcs-md">
      <Suspense fallback={null}>
        <Streamdown
          mode="static"
          allowedTags={ALLOWED_TAGS}
          components={COMPONENTS as never}
          controls={CONTROLS}
        >
          {source}
        </Streamdown>
      </Suspense>
    </div>
  );
}
