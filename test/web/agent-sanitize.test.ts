// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Cleaning of the hit snippet (ticket K-016, item L2). The agent answer is
 * cleaned by the renderer itself (rehype-sanitize/harden); the browser test
 * own/e2e/agent-view.spec.ts checks it by its effect.
 */

import { describe, expect, it } from "vitest";
import { sanitizeSnippet, snippetText } from "../../web/app/agent/sanitize.ts";

describe("Cleaning of the hit snippet", () => {
  it("keeps the masking of the search word", () => {
    expect(sanitizeSnippet("The <mark>invoice</mark> is out")).toBe("The <mark>invoice</mark> is out");
  });

  it("removes a script from the snippet", () => {
    const cleaned = sanitizeSnippet('Text<script>alert("x")</script> onward');
    expect(cleaned).not.toContain("<script");
    expect(cleaned).toContain("Text");
    expect(cleaned).toContain("onward");
  });

  it("removes event attributes and foreign markup", () => {
    const cleaned = sanitizeSnippet('<img src=x onerror="alert(1)"><b>bold</b>');
    expect(cleaned).not.toContain("onerror");
    expect(cleaned).not.toContain("<img");
    expect(cleaned).not.toContain("<b>");
    expect(cleaned).toContain("bold");
  });

  it("leaves no data or aria attributes behind", () => {
    expect(sanitizeSnippet('<mark data-x="1" aria-label="y">word</mark>')).toBe("<mark>word</mark>");
  });

  it("leaves masked characters unchanged", () => {
    expect(sanitizeSnippet("A &amp; B &#39;x&#39;")).toBe("A &amp; B &#39;x&#39;");
  });
});

describe("Plain text of a snippet", () => {
  it("returns the text without markup", () => {
    expect(snippetText("The <mark>invoice</mark> is out")).toBe("The invoice is out");
  });

  it("takes the same cleaning path as the display", () => {
    // A second, unfiltered access to the same service field would be the hole
    // next to the closed door.
    const html = '<img src=x onerror="alert(1)"><script>alert(2)</script>Answer';
    expect(snippetText(html)).toBe("Answer");
  });

  it("resolves masked characters", () => {
    expect(snippetText("A &amp; B")).toBe("A & B");
  });
});
