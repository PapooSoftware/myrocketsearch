// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The Markdown piece of the context lines (card K-040).
 *
 * The rendering itself hangs on streamdown, which loads only in the browser; a
 * stand-in therefore sits in its place here. What is checked is what the piece
 * hands it: the source with marks set, the permission for mark and the mapping
 * of links and images.
 */

import { h, render, type ComponentChildren } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";

interface Captured {
  children?: string;
  allowedTags?: Record<string, string[]>;
  mode?: string;
  components?: Record<string, (props: Record<string, unknown>) => ComponentChildren>;
}

let captured: Captured | undefined;

vi.mock("streamdown", () => ({
  Streamdown: (props: Captured) => {
    captured = props;
    return null;
  },
}));

const { MessageMarkdown } = await import("../../web/app/markdown.tsx");

let host: HTMLElement | undefined;

function show(text: string, terms: readonly string[] = []): HTMLElement {
  captured = undefined;
  host = document.createElement("div");
  document.body.appendChild(host);
  render(h(MessageMarkdown, { text, terms }), host);
  return host;
}

async function settle(): Promise<void> {
  // The stand-in hangs behind a lazy() boundary; Preact effects run delayed in
  // jsdom. 200 ms cover both (pattern from hits-cite.test.tsx).
  for (let attempt = 0; attempt < 20 && captured === undefined; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

afterEach(() => {
  if (host !== undefined) {
    render(null, host);
    host.remove();
  }
  host = undefined;
});

describe("MessageMarkdown", () => {
  it("passes the source on with the search words marked", async () => {
    show("The **invoice** is there", ["invoice"]);
    await settle();
    expect(captured?.children).toBe("The **<mark>invoice</mark>** is there");
  });

  it("turns tag-like places into text before marking", async () => {
    // Without escaping the renderer reads "List<String>" as an HTML tag; the term
    // stays as text and gets marked.
    show("The type List<String> stands here", ["String"]);
    await settle();
    expect(captured?.children).toBe("The type List&lt;<mark>String</mark>> stands here");
  });

  it("leaves an address in angle brackets as an autolink", async () => {
    show("See <https://example.invalid/x>", ["example"]);
    await settle();
    expect(captured?.children).toBe("See <https://example.invalid/x>");
  });

  it("lets mark through the cleanup as the only additional tag", async () => {
    show("Text");
    await settle();
    expect(captured?.allowedTags).toEqual({ mark: [] });
  });

  it("renders statically, without a caret", async () => {
    show("Text");
    await settle();
    expect(captured?.mode).toBe("static");
  });

  it("opens links in a new tab without a way back", async () => {
    show("Text");
    await settle();
    const link = captured?.components?.a;
    expect(link).toBeTypeOf("function");

    host = document.createElement("div");
    document.body.appendChild(host);
    render(h(() => link?.({ href: "https://example.invalid/x", children: "Receipt" })), host);
    const element = host.querySelector("a");
    expect(element?.getAttribute("href")).toBe("https://example.invalid/x");
    expect(element?.getAttribute("target")).toBe("_blank");
    expect(element?.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("loads no image from a message", async () => {
    show("Text");
    await settle();
    const image = captured?.components?.img;
    expect(image).toBeTypeOf("function");

    host = document.createElement("div");
    document.body.appendChild(host);
    render(h(() => image?.({ src: "https://example.invalid/image.png", alt: "Image" })), host);
    expect(host.querySelector("img")).toBeNull();
    expect(host.textContent).toContain("Image");
  });
});
