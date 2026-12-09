// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The addresses that stand in the text of a message delivered in this run
 * (DSFA R5, 2.0.0).
 *
 * The panel keeps only those links clickable whose target appears literally in a
 * message that went to the model, so that a link cannot lead anywhere the chat's
 * content did not carry. The list therefore comes from here, not from the answer:
 * the model may cite and word freely, but it cannot widen the set. What a
 * participant writes into a room does reach the set — that is the point of the
 * control, and the bound it accepts (a delivered message, not an invented
 * address). For the context block the text is the client's own snippet
 * (src/agent/routes.ts verifiedContext); it widens only the set of the person who
 * sent it, so it changes nothing about what another person may click.
 *
 * Deliberately narrow. Only `http` and `https` count, and only what the message
 * really carries: `www.example.com` is not an address in this sense because the
 * renderer turns it into `http://www.example.com`, a string the message never
 * carried. Trailing sentence punctuation and an enclosing bracket are not part of
 * the address either.
 *
 * The result is the address as the renderer's href will spell it. rehype-harden
 * rebuilds every href through `new URL()`, which gives a bare host a path,
 * lower-cases the host and percent-encodes a non-ASCII path; without the same
 * normalisation here the two sides never meet and a delivered address silently
 * stays text. The set is compared by exact membership on the client
 * (web/app/agent/markdown.ts allowedTarget), so the spelling has to agree.
 */

/**
 * A run of visible characters after the scheme; the scheme itself is not part of
 * the class. The lookbehind keeps the match out of a longer word (`xhttps://…`)
 * without forbidding the emphasis characters a message may carry in front of it —
 * `_https://…_` is an address in italics, not a word.
 */
const ADDRESS = /(?<![A-Za-z0-9.+-])https?:\/\/[^\s<>"'`]+/g;

/**
 * Sentence punctuation and the emphasis characters of the chat's own Markdown
 * that end an address in running text. GFM's autolink trims the same set, so a
 * character left here would make a delivered address differ from its href.
 */
const TRAILING = /[.,;:!?'"»«*_~]/;

/**
 * Cuts trailing punctuation off, in one pass over the address: the loop removes
 * each character once, so a hostile text full of brackets costs no more than its
 * length. A closing bracket stays when the address opened it itself
 * (`.../Plan_(Begriff)`), and drops when it merely encloses the address.
 */
function trimAddress(raw: string): string {
  let open = 0;
  let close = 0;
  for (const character of raw) {
    if (character === "(") open += 1;
    else if (character === ")") close += 1;
  }
  let end = raw.length;
  for (;;) {
    const before = end;
    while (end > 0 && TRAILING.test(raw[end - 1] as string)) end -= 1;
    while (end > 0 && raw[end - 1] === ")" && close > open) {
      end -= 1;
      close -= 1;
    }
    if (end === before) return raw.slice(0, end);
  }
}

/** The address as the renderer will spell it: `new URL()` in rehype-harden. */
function normalise(address: string): string {
  try {
    return new URL(address).href;
  } catch {
    // new URL rejects what the pattern let through (an unpaired surrogate, for
    // instance). The raw string then simply never matches a rendered href.
    return address;
  }
}

/** The addresses in one message text, in the order of appearance, each once. */
export function urlsInText(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(ADDRESS)) {
    const address = trimAddress(match[0]);
    // A bare scheme carries no target; it stays out.
    if (address.length <= address.indexOf("://") + 3) continue;
    const spelled = normalise(address);
    if (!found.includes(spelled)) found.push(spelled);
  }
  return found;
}

/** The addresses of all messages, in the order of delivery, each once. */
export function urlsOf(messages: ReadonlyArray<{ text: string }>): string[] {
  const found: string[] = [];
  for (const message of messages) {
    for (const address of urlsInText(message.text)) {
      if (!found.includes(address)) found.push(address);
    }
  }
  return found;
}
