// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { buildSnippet, escapeHtml } from "../../src/search/highlight.ts";

describe("escapeHtml (Task 4.3)", () => {
  it("escapes angle brackets, the ampersand and quotes", () => {
    expect(escapeHtml('<b>"x" & y</b>')).toBe("&lt;b&gt;&quot;x&quot; &amp; y&lt;/b&gt;");
  });
});

describe("buildSnippet (Task 4.3)", () => {
  it("escapes HTML in the message text before highlighting", () => {
    const snippet = buildSnippet("<script>alert(1)</script> Invoice 4711", ["Invoice"]);
    expect(snippet).not.toContain("<script");
    expect(snippet).toContain("&lt;script&gt;");
    expect(snippet).toContain("<mark>Invoice</mark>");
  });

  it("highlights matches regardless of case", () => {
    const snippet = buildSnippet("The invoice is open", ["Invoice"]);
    expect(snippet).toContain("<mark>invoice</mark>");
  });

  it("highlights several search words", () => {
    const snippet = buildSnippet("Invoice and contract are present", ["Invoice", "contract"]);
    expect(snippet).toContain("<mark>Invoice</mark>");
    expect(snippet).toContain("<mark>contract</mark>");
  });

  it("a code block of 5,000 characters yields a short excerpt around the match", () => {
    const padding = "x".repeat(2_500);
    const text = `${padding} Invoice ${padding}`;
    const snippet = buildSnippet(text, ["Invoice"]);
    expect(text.length).toBeGreaterThan(4_900);
    expect(snippet.length).toBeLessThanOrEqual(320);
    expect(snippet).toContain("<mark>Invoice</mark>");
    expect(snippet.startsWith("…")).toBe(true);
    expect(snippet.endsWith("…")).toBe(true);
  });

  it("without a match the start is taken and truncated", () => {
    const text = "a".repeat(1_000);
    const snippet = buildSnippet(text, ["absent"]);
    expect(snippet.length).toBeLessThanOrEqual(320);
    expect(snippet.endsWith("…")).toBe(true);
  });

  it("a text without a match and without truncation stays complete", () => {
    expect(buildSnippet("short", ["whatever"])).toBe("short");
  });

  it("an empty search word is not highlighted", () => {
    // Without this check an empty pattern would match at every position and
    // tear the text into <mark> fragments.
    expect(buildSnippet("Invoice", [""])).toBe("Invoice");
  });

  it("special characters in the search word are searched as text, not as a pattern", () => {
    const snippet = buildSnippet("Price: 12.50 EUR (gross)", ["(gross)"]);
    expect(snippet).toContain("<mark>(gross)</mark>");
  });

  it("escapes the search word too, so it cannot smuggle HTML in", () => {
    const snippet = buildSnippet("a <b>bold</b> word", ["<b>"]);
    expect(snippet).not.toContain("<b>bold");
    expect(snippet).toContain("&lt;b&gt;");
  });

  it("a search word with an escaped character is marked (K-071)", () => {
    // The excerpt is escaped, and so is the search word. `<b>` stands there as
    // `&lt;b&gt;` — whoever searches for it wants exactly that spot marked and
    // not an unmarked line carrying the match.
    expect(buildSnippet("Code: <b>bold</b>", ["<b>"])).toContain("<mark>&lt;b&gt;</mark>");
  });

  it("a match inside an entity name does not cut it apart", () => {
    // The counter-check to the marking above: "quot" is no text here but the
    // name of the entity that stands for the quote character.
    const snippet = buildSnippet('a "x" word', ["quot"]);
    expect(snippet).not.toContain("<mark>");
    expect(snippet).toContain("&quot;x&quot;");
  });
});
