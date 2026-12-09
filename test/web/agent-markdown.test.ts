// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Citation numbers in Markdown: only numbers with a source become clickable, code
 * stays text — fenced as in the running text.
 */

import { describe, expect, it } from "vitest";
import {
  allowedTarget,
  citationFromHref,
  linkCitations,
  splitCode,
} from "../../web/app/agent/markdown.ts";

describe("Citation numbers in the answer", () => {
  it("turns a number with a source into a link", () => {
    expect(linkCitations("The invoice is out [1].", new Set([1]))).toBe("The invoice is out [1](#rcs-cite-1).");
  });

  it("leaves a number without a source as text", () => {
    expect(linkCitations("See [2] and [3].", new Set([3]))).toBe("See [2] and [3](#rcs-cite-3).");
  });

  it("converts no number that is already a link", () => {
    const once = linkCitations("Text [1].", new Set([1]));
    expect(linkCitations(once, new Set([1]))).toBe(once);
  });

  it("leaves numbers in fenced code blocks", () => {
    const markdown = ["One [1] quote.", "```ts", "const a = b[1];", "```", "And another [1]."].join("\n");
    expect(linkCitations(markdown, new Set([1]))).toBe(
      ["One [1](#rcs-cite-1) quote.", "```ts", "const a = b[1];", "```", "And another [1](#rcs-cite-1)."].join("\n"),
    );
  });

  it("leaves numbers in code in the running text", () => {
    expect(linkCitations("Field `b[1]` and afterwards [1].", new Set([1]))).toBe(
      "Field `b[1]` and afterwards [1](#rcs-cite-1).",
    );
  });

  it("treats code with double backticks as code", () => {
    expect(linkCitations("Value ``a[1] ` b`` and [1]", new Set([1]))).toBe("Value ``a[1] ` b`` and [1](#rcs-cite-1)");
  });

  it("treats a single backtick without a counterpart as text", () => {
    // That is how CommonMark reads it, and during the receive it is the normal case.
    expect(linkCitations("A lone ` and [1]", new Set([1]))).toBe("A lone ` and [1](#rcs-cite-1)");
  });

  it("treats a code block left open during the receive as code", () => {
    const segments = splitCode("Before [1]\n```\nhalf [1]");
    expect(segments).toHaveLength(2);
    expect(segments[0]).toEqual({ code: false, text: "Before [1]" });
    expect(segments[1]).toEqual({ code: true, text: "```\nhalf [1]" });
  });

  it("does not close a code block with a fence that still carries a language", () => {
    // CommonMark closes only with a fence without further text; ```js opens a new
    // block. Otherwise a link would stand in the middle of the code.
    const markdown = ["```", "a[1]", "```js", "b[1]", "```", "after [1]"].join("\n");
    const linked = linkCitations(markdown, new Set([1]));
    const code = splitCode(linked).filter((segment) => segment.code).map((segment) => segment.text).join("\n");
    expect(code).toContain("b[1]");
    expect(code).not.toContain("b[1](#rcs-cite-1)");
  });

  it("recognises the citation number behind a link", () => {
    expect(citationFromHref("#rcs-cite-7")).toBe(7);
    expect(citationFromHref("https://example.invalid/x")).toBeUndefined();
    expect(citationFromHref(undefined)).toBeUndefined();
    expect(citationFromHref("#rcs-cite-1234")).toBeUndefined();
  });

  it("returns text without citations unchanged", () => {
    expect(linkCitations("Only text.\n\n- one\n- two", new Set())).toBe("Only text.\n\n- one\n- two");
  });

  it("leaves angle brackets and autolinks untouched", () => {
    // An earlier draft let DOMPurify run on the Markdown source and deleted
    // exactly that; the cleanup sits in the renderer now.
    const source = "See <https://example.invalid/x> and List<String>.";
    expect(linkCitations(source, new Set())).toBe(source);
  });
});

describe("Which links may stay clickable (DSFA R5)", () => {
  // The set is the extractor's output (src/agent/links.ts); mailto only stands
  // here to show that the decision is pure membership and asks nothing about the
  // scheme — the extractor is what keeps every non-http target out.
  const delivered = new Set(["https://intranet.example/plan", "mailto:plan@intranet.example"]);

  it("allows a target that stands verbatim in a delivered message", () => {
    expect(allowedTarget("https://intranet.example/plan", delivered)).toBe(true);
    expect(allowedTarget("mailto:plan@intranet.example", delivered)).toBe(true);
  });

  it("refuses a target with an appended parameter", () => {
    // The model may cite the message and decorate the address: the decoration is
    // its own invention, and a click would carry it to a host we cannot control.
    expect(allowedTarget("https://intranet.example/plan?utm_source=chat", delivered)).toBe(false);
    expect(allowedTarget("https://intranet.example/plan#top", delivered)).toBe(false);
  });

  it("refuses a look-alike domain", () => {
    expect(allowedTarget("https://intranet.example.evil.test/plan", delivered)).toBe(false);
    expect(allowedTarget("https://intranet-example.test/plan", delivered)).toBe(false);
  });

  it("refuses a target when no message was delivered", () => {
    expect(allowedTarget("https://intranet.example/plan", new Set())).toBe(false);
  });

  it("refuses a relative target and a target without a value", () => {
    expect(allowedTarget("/rc-search/app/", delivered)).toBe(false);
    expect(allowedTarget("#rcs-cite-1", delivered)).toBe(false);
    expect(allowedTarget(undefined, delivered)).toBe(false);
  });
});
