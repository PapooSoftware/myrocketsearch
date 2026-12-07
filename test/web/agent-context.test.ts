// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The context the page sends to the service (card K-031): the hits shown, cut to
 * 30, as plain text without highlighting.
 */

import { describe, expect, it } from "vitest";
import type { SearchHit, SearchResponse } from "../../web/app/api.ts";
import { CONTEXT_LIMIT, contextOfResult } from "../../web/app/agent/context.ts";

function hit(index: number, overrides: Partial<SearchHit> = {}): SearchHit {
  return {
    id: `mrs-message-${index}`,
    rid: "mrs-channel",
    roomName: "mrs-own-channel",
    author: { username: "testperson" },
    ts: "2026-11-28T10:00:00.000Z",
    snippet: `The <mark>invoice ${index}</mark> is paid.`,
    hasFile: false,
    isThreadReply: false,
    ...overrides,
  };
}

function result(hits: SearchHit[], total = hits.length): SearchResponse {
  return { total, hits, facets: { rooms: [], authors: [] }, warnings: [], tookMs: 1 };
}

describe("Context of the current search", () => {
  it("takes the hits of the list in their order, without highlighting", () => {
    const list = contextOfResult(result([hit(1), hit(2)]));

    expect(list).toEqual([
      {
        id: "mrs-message-1",
        rid: "mrs-channel",
        author: "testperson",
        ts: "2026-11-28T10:00:00.000Z",
        text: "The invoice 1 is paid.",
      },
      {
        id: "mrs-message-2",
        rid: "mrs-channel",
        author: "testperson",
        ts: "2026-11-28T10:00:00.000Z",
        text: "The invoice 2 is paid.",
      },
    ]);
  });

  it("passes on 30 hits at most", () => {
    const list = contextOfResult(result(Array.from({ length: 45 }, (_, index) => hit(index))));

    expect(CONTEXT_LIMIT).toBe(30);
    expect(list).toHaveLength(30);
    expect(list[0]?.id).toBe("mrs-message-0");
    expect(list.at(-1)?.id).toBe("mrs-message-29");
  });

  it("without a hit list the context stays empty", () => {
    expect(contextOfResult(undefined)).toEqual([]);
    expect(contextOfResult(result([]))).toEqual([]);
  });

  it("a hit without a room id drops out because the service cannot check it", () => {
    const list = contextOfResult(result([hit(1, { rid: "" }), hit(2)]));

    expect(list.map((entry) => entry.id)).toEqual(["mrs-message-2"]);
  });
});
