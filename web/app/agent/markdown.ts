// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Markdown of the agent answer: make citation numbers clickable without
 * mangling code.
 *
 * The service leaves `[n]` as text (docs/agent-backend.md, section 3)
 * and delivers a separate event for every number. For the display,
 * `[n]` becomes a reference to `#rcs-cite-n`; the view turns it into a
 * button. Inside code `[n]` stays text — a code example is not a
 * citation, and that holds for fenced blocks as well as for code in the running text.
 * Pure functions, checked in test/web/agent-markdown.test.ts.
 */

export interface MarkdownSegment {
  /** True when the piece is code (fenced). */
  code: boolean;
  text: string;
}

const FENCE = /^\s{0,3}(`{3,}|~{3,})/;

/** Splits a section without fences at its code spans. */
function splitInline(text: string): MarkdownSegment[] {
  const segments: MarkdownSegment[] = [];
  let rest = text;
  let prose = "";
  const flush = (): void => {
    if (prose.length === 0) return;
    segments.push({ code: false, text: prose });
    prose = "";
  };

  for (;;) {
    const start = rest.indexOf("`");
    if (start === -1) break;
    let run = 1;
    while (rest[start + run] === "`") run += 1;
    const marker = "`".repeat(run);
    const end = rest.indexOf(marker, start + run);
    // A single backtick without counterpart is text, not code — that is how
    // CommonMark reads it too, and during reception that is the normal case.
    if (end === -1) break;
    prose += rest.slice(0, start);
    flush();
    segments.push({ code: true, text: rest.slice(start, end + run) });
    rest = rest.slice(end + run);
  }
  prose += rest;
  flush();
  return segments;
}

/**
 * Applies a change only to the text outside of code spans and reassembles
 * the result character by character.
 */
export function mapProse(text: string, change: (prose: string) => string): string {
  return splitInline(text)
    .map((segment) => (segment.code ? segment.text : change(segment.text)))
    .join("");
}

/**
 * Splits markdown into prose and (fenced) code blocks. A fence still open
 * during reception counts as code until the end: otherwise half a code block
 * would be marked as prose in the middle of the stream.
 */
export function splitCode(markdown: string): MarkdownSegment[] {
  const segments: MarkdownSegment[] = [];
  let prose: string[] = [];
  let code: string[] | undefined;
  let fence = "";

  const flushProse = (): void => {
    if (prose.length === 0) return;
    segments.push({ code: false, text: prose.join("\n") });
    prose = [];
  };
  const flushCode = (): void => {
    if (code === undefined) return;
    segments.push({ code: true, text: code.join("\n") });
    code = undefined;
  };

  for (const line of markdown.split("\n")) {
    const match = FENCE.exec(line);
    if (code === undefined) {
      if (match !== null) {
        flushProse();
        fence = match[1] as string;
        code = [line];
        continue;
      }
      prose.push(line);
      continue;
    }
    code.push(line);
    // A fence closes only with the same character, at least the same length
    // and without further text behind it — that is how CommonMark reads it. ```` ```js ````
    // opens a new block, it does not close one.
    const closes =
      match !== null &&
      (match[1] as string).startsWith(fence[0] as string) &&
      (match[1] as string).length >= fence.length &&
      line.trim() === match[1];
    if (closes) {
      flushCode();
      fence = "";
    }
  }
  flushProse();
  flushCode();
  return segments;
}

/** `[3]` becomes `[3](#rcs-cite-3)`, but only for numbers with a source. */
export function linkCitations(markdown: string, known: ReadonlySet<number>): string {
  const replace = (prose: string): string =>
    // The negative lookahead keeps the conversion idempotent: a reference
    // already set is not rewritten a second time.
    prose.replace(/\[(\d{1,3})\](?!\()/g, (whole, digits: string) => {
      const n = Number(digits);
      return known.has(n) ? `[${n}](#rcs-cite-${n})` : whole;
    });
  return splitCode(markdown)
    .map((segment) => (segment.code ? segment.text : mapProse(segment.text, replace)))
    .join("\n");
}

const CITE_HREF = /^#rcs-cite-(\d{1,3})$/;

/** The citation number behind a reference that `linkCitations` set. */
export function citationFromHref(href: string | undefined): number | undefined {
  if (href === undefined) return undefined;
  const match = CITE_HREF.exec(href);
  return match === null ? undefined : Number(match[1]);
}

/**
 * Whether a link may stay clickable (DSFA R5, 2.0.0).
 *
 * Allowed is exactly what stands verbatim in the text of a message delivered in
 * this run — the set comes from the service (src/agent/links.ts), never from the
 * answer. No normalising, no prefix, no query-string comparison: an address with
 * an appended parameter is the model's own decoration, and a look-alike domain is
 * a different host. Everything else renders as text: a click is the step that
 * would leave the installation, and it must follow from a message, not from a
 * sentence the model wrote.
 */
export function allowedTarget(href: string | undefined, allowed: ReadonlySet<string>): boolean {
  return href !== undefined && href.length > 0 && allowed.has(href);
}
