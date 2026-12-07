// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Hits from a file's content (K-043): if the match sits in the content, the hit
 * shows the file name as the heading and an excerpt from the content; if it
 * sits only in the name, the name is highlighted and no excerpt is shown.
 */

import { describe, expect, it } from "vitest";
import type { UserContext } from "../../src/auth/user.ts";
import { buildSearchBody, performSearch, type SearchClient } from "../../src/search/query.ts";
import { parseQuery } from "../../src/search/parse.ts";
import { buildSnippet, FILE_SNIPPET_LENGTH } from "../../src/search/highlight.ts";

const config = { pageSize: 25, recencyWeight: 0, recencyHalfLifeDays: 180 };

function user(): UserContext {
  return { userId: "user-1", username: "mira", roles: ["user"], allowedRoomIds: new Set(["R1"]) };
}

/** Answer of the search node with one hit from the given document. */
function clientWith(source: Record<string, unknown>): SearchClient {
  return {
    search: async () => ({
      body: {
        took: 1,
        hits: { total: { value: 1 }, hits: [{ _id: "M1", _score: 1, _source: { id: "M1", rid: "R1", ...source } }] },
        aggregations: { rooms: { buckets: [] }, authors: { buckets: [] } },
      },
    }),
  };
}

async function hitOf(source: Record<string, unknown>, query: string) {
  const response = await performSearch(
    { client: clientWith(source), alias: "alias", config },
    { user: user(), request: { q: query } },
  );
  return response.hits[0];
}

describe("hit from the file content (K-043)", () => {
  it("shows the file name as the heading and the excerpt from the content", async () => {
    const hit = await hitOf(
      {
        msg: "The invoice is in the attachment",
        file_names: "quarterly-report.pdf",
        file_text: "The fleet's revenue rose noticeably in the third quarter.",
        has_file: true,
      },
      "fleet",
    );
    expect(hit?.contentFile).toBe("quarterly-report.pdf");
    expect(hit?.snippet).toContain("<mark>fleet</mark>");
    expect(hit?.snippet).toContain("revenue");
    expect(hit?.snippet).not.toContain("The invoice is in the attachment");
  });

  it("reads the excerpt from the preview field when the full text does not come along", async () => {
    // This is what the answer looks like: the full text stays in the index (_source filter).
    const hit = await hitOf(
      {
        msg: "The invoice is in the attachment",
        file_names: "scan.pdf",
        file_text_preview: "Plate Silverthistle 42.",
        has_file: true,
      },
      "Silverthistle",
    );
    expect(hit?.contentFile).toBe("scan.pdf");
    expect(hit?.snippet).toContain("<mark>Silverthistle</mark>");
  });

  it("stays with the message text when the match sits there", async () => {
    const hit = await hitOf(
      {
        msg: "The fleet stands at the main station",
        file_names: "quarterly-report.pdf",
        file_text: "Revenue rose.",
        has_file: true,
      },
      "fleet",
    );
    expect(hit?.contentFile).toBeUndefined();
    expect(hit?.snippet).toContain("main station");
  });

  it("highlights the file name when only it carries the match", async () => {
    const hit = await hitOf(
      { msg: "The invoice is in the attachment", file_names: "quarterly-report.pdf", has_file: true },
      "quarterly-report",
    );
    expect(hit?.snippet).toContain("<mark>quarterly-report</mark>");
    expect(hit?.snippet).not.toContain("The invoice is in the attachment");
    expect(hit?.contentFile).toBeUndefined();
  });

  it("shortens the excerpt from the content to 240 characters", () => {
    const text = `${"Filler ".repeat(60)}fleet${" and more".repeat(60)}`;
    const snippet = buildSnippet(text, ["fleet"], FILE_SNIPPET_LENGTH);
    expect(FILE_SNIPPET_LENGTH).toBe(240);
    expect(snippet).toContain("<mark>fleet</mark>");
    // Marks and ellipses count too; the excerpt stays short.
    expect(snippet.length).toBeLessThanOrEqual(FILE_SNIPPET_LENGTH + 20);
  });

  it("includes the file content in the query, weaker than the message text", () => {
    const body = buildSearchBody({
      parsed: parseQuery("fleet"),
      filters: { allowedRoomIds: ["R1"], threads: "include" },
      sort: "relevance",
      size: 25,
      config,
    });
    const serialised = JSON.stringify(body);
    expect(serialised).toContain('"file_text"');
    expect(serialised).toContain('"msg.exact"');
    // The message text carries 4, the file content 0.5.
    expect(serialised).toContain('"boost":0.5');
  });

  it("includes the file content in wildcard and exclusion searches too", () => {
    const body = buildSearchBody({
      parsed: parseQuery("bicycle* -advertising"),
      filters: { allowedRoomIds: ["R1"], threads: "include" },
      sort: "relevance",
      size: 25,
      config,
    });
    const serialised = JSON.stringify(body);
    // Otherwise "bicycle*" would find less than "bicycle", and "-advertising"
    // would leave a file whose content only deals with advertising.
    expect(serialised).toContain('"file_text.prefix"');
    expect(serialised).toContain('"file_text":{"query":"advertising","operator":"and"}');
  });

  it("leaves the complete file content out of the answer", () => {    // Otherwise the text, up to 1 million characters long, would travel with
    // every hit answer; the beginning suffices for the excerpt.
    const body = buildSearchBody({
      parsed: parseQuery("fleet"),
      filters: { allowedRoomIds: ["R1"], threads: "include" },
      sort: "relevance",
      size: 25,
      config,
    });
    // Since K-047 the room topic and description belong there too: they sit on
    // every document of the room and are only needed by the room line. Since
    // K-071 the two code fields: they are derived from the same text.
    expect(body._source).toEqual({
      excludes: ["file_text", "room_topic", "room_description", "code_tokens", "file_code_tokens"],
    });
  });
});
