// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Hits from a file content in the interface (K-043): when the passage sits in the
 * content, the file name stands as a heading above the excerpt; for a hit from the
 * message text the heading is missing.
 */

import { h, render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HitList } from "../../web/app/hits.tsx";
import { createTranslator } from "../../web/app/i18n.ts";
import type { SearchHit, SearchResponse } from "../../web/app/api.ts";

const t = createTranslator("de");

function result(hit: Partial<SearchHit>): SearchResponse {
  return {
    total: 1,
    hits: [
      {
        id: "M1",
        rid: "R1",
        roomName: "channel-a",
        author: { username: "testperson", name: "Test person" },
        ts: "2026-12-03T10:00:00.000Z",
        snippet: "The <mark>revenue</mark> rose.",
        hasFile: true,
        attachmentNames: "scan.pdf",
        isThreadReply: false,
        ...hit,
      },
    ],
    facets: { rooms: [], authors: [] },
    warnings: [],
    tookMs: 2,
  };
}

let host: HTMLElement | undefined;

function show(data: SearchResponse): HTMLElement {
  host = document.createElement("div");
  document.body.appendChild(host);
  render(
    h(HitList, {
      t,
      language: "de",
      result: data,
      context: undefined,
      onContext: vi.fn(),
      onLoadMore: () => undefined,
      loadingMore: false,
    }),
    host,
  );
  return host;
}

afterEach(() => {
  if (host !== undefined) {
    render(null, host);
    host.remove();
  }
  host = undefined;
});

describe("Hits from the file content (K-043)", () => {
  it("shows the file name as a heading above the excerpt", () => {
    const tree = show(result({ contentFile: "quarterly-report.pdf" }));
    const title = tree.querySelector(".rcs-filetitle");
    expect(title?.textContent).toContain("quarterly-report.pdf");
    // The heading stands before the excerpt.
    const snippet = tree.querySelector(".rcs-snippet");
    expect(snippet?.innerHTML).toContain("<mark>revenue</mark>");
    expect(title?.compareDocumentPosition(snippet as Node)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    // The attachment box is dropped: the heading already names the file.
    expect(tree.querySelector(".rcs-file")).toBeNull();
  });

  it("leaves out the heading when the hit comes from the message text", () => {
    const tree = show(result({}));
    expect(tree.querySelector(".rcs-filetitle")).toBeNull();
    expect(tree.querySelector(".rcs-snippet")?.innerHTML).toContain("<mark>revenue</mark>");
    expect(tree.querySelector(".rcs-file")).not.toBeNull();
  });
});
