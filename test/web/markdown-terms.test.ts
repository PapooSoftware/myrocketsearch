// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Highlighting the search words in a context message (card K-040).
 *
 * The marks stand in the SOURCE and not afterwards in the DOM: streamdown builds
 * its pieces anew on every render, a <mark> set afterwards would be gone with the
 * next frame. The source is Markdown, so marks may land in prose only — in code,
 * link targets, autolinks and bare addresses they would cut Markdown or addresses
 * apart.
 */

import { describe, expect, it } from "vitest";
import { escapeTags, markTerms } from "../../web/app/markdown.ts";

describe("markTerms", () => {
  it("marks a search word in the prose", () => {
    expect(markTerms("The invoice is open", ["invoice"])).toBe("The <mark>invoice</mark> is open");
  });

  it("marks regardless of upper and lower case", () => {
    expect(markTerms("the INVOICE is there", ["invoice"])).toBe("the <mark>INVOICE</mark> is there");
  });

  it("marks all occurrences and several words", () => {
    expect(markTerms("invoice and reminder, the invoice", ["invoice", "reminder"])).toBe(
      "<mark>invoice</mark> and <mark>reminder</mark>, the <mark>invoice</mark>",
    );
  });

  it("leaves embedded code untouched", () => {
    expect(markTerms("field `invoice` and invoice", ["invoice"])).toBe(
      "field `invoice` and <mark>invoice</mark>",
    );
  });

  it("leaves fenced code blocks untouched", () => {
    const source = ["```ts", "const invoice = 1;", "```", "Then invoice"].join("\n");
    expect(markTerms(source, ["invoice"])).toBe(
      ["```ts", "const invoice = 1;", "```", "Then <mark>invoice</mark>"].join("\n"),
    );
  });

  it("leaves the target of a link untouched", () => {
    expect(markTerms("[Receipt](https://example.invalid/invoice)", ["invoice"])).toBe(
      "[Receipt](https://example.invalid/invoice)",
    );
  });

  it("leaves a bare address untouched", () => {
    // A mark in the middle of the address turns the autolink into leftover text.
    expect(markTerms("See https://example.invalid/invoice", ["invoice"])).toBe(
      "See https://example.invalid/invoice",
    );
  });

  it("marks inside an emphasis without destroying it", () => {
    expect(markTerms("**invoice** open", ["invoice"])).toBe("**<mark>invoice</mark>** open");
  });

  it("treats angle brackets as text, not as a mark", () => {
    expect(markTerms("List<invoice> and invoice", ["invoice"])).toBe(
      "List<invoice> and <mark>invoice</mark>",
    );
  });

  it("escapes special characters of the search word", () => {
    expect(markTerms("Price C++ and C++", ["C++"])).toBe("Price <mark>C++</mark> and <mark>C++</mark>");
  });

  it("prefers the longer word so that no remainder stays behind", () => {
    expect(markTerms("invoices open", ["invoice", "invoices"])).toBe("<mark>invoices</mark> open");
  });

  it("leaves entity names untouched", () => {
    // "&amp;" is one character, not a word: a mark inside it splits the entity.
    expect(markTerms("Tom &amp; Jerry", ["amp"])).toBe("Tom &amp; Jerry");
  });

  it("keeps marking next to an entity", () => {
    expect(markTerms("Tom &amp; invoice", ["invoice"])).toBe("Tom &amp; <mark>invoice</mark>");
  });

  it("returns the text unchanged without search words", () => {
    expect(markTerms("The invoice", [])).toBe("The invoice");
    expect(markTerms("The invoice", ["   "])).toBe("The invoice");
  });

  it("loses nothing with repeated backtick code", () => {
    expect(markTerms("Value ``a ` invoice`` and invoice", ["invoice"])).toBe(
      "Value ``a ` invoice`` and <mark>invoice</mark>",
    );
  });

  it("leaves an indented code line untouched", () => {
    // Four spaces at the line start are a code block; a mark inside it would
    // stand as visible markup in the line.
    const source = ["Example:", "", "    const invoice = 1;", "", "Then invoice"].join("\n");
    expect(markTerms(source, ["invoice", "Invoice"])).toBe(
      ["Example:", "", "    const invoice = 1;", "", "Then <mark>invoice</mark>"].join("\n"),
    );
  });

  it("leaves an email address untouched", () => {
    // A mark in the address part splits the autolink.
    expect(markTerms("Mail to max.mustermann@example.invalid", ["example"])).toBe(
      "Mail to max.mustermann@example.invalid",
    );
  });

  it("leaves an address with www. untouched", () => {
    expect(markTerms("See www.example.invalid/invoice", ["invoice"])).toBe("See www.example.invalid/invoice");
  });
});

describe("escapeTags", () => {
  it("turns a tag-like word into text so that the content stays", () => {
    // Without escaping the renderer reads "<String>" as an HTML tag and deletes it.
    expect(escapeTags("The type List<String> stands here")).toBe("The type List&lt;String> stands here");
  });

  it("keeps angle brackets around an address as an autolink", () => {
    expect(escapeTags("See <https://example.invalid/x>")).toBe("See <https://example.invalid/x>");
  });

  it("keeps a less-than sign as text", () => {
    expect(escapeTags("a < b and c")).toBe("a &lt; b and c");
  });
});
