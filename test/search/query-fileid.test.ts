// SPDX-License-Identifier: AGPL-3.0-only

/**
 * File id and file type in the hit (K-090).
 *
 * The interface builds the image address from the id (`/file-upload/<id>/<name>`)
 * and decides by the type whether it shows a preview. The service has to deliver
 * both; if one is missing, today's file block stays — no error, no half address.
 */

import { describe, expect, it } from "vitest";
import type { UserContext } from "../../src/auth/user.ts";
import { performSearch, type SearchClient } from "../../src/search/query.ts";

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

async function hitOf(source: Record<string, unknown>, query = "photo") {
  const response = await performSearch(
    { client: clientWith(source), alias: "alias", config },
    { user: user(), request: { q: query } },
  );
  return response.hits[0];
}

describe("file id in the hit (K-090)", () => {
  it("delivers the id and the file type", async () => {
    const hit = await hitOf({
      msg: "The photo from the trip",
      file_names: "photo.png",
      file_id: "F1",
      file_type: ["png"],
      has_file: true,
    });
    expect(hit?.fileId).toBe("F1");
    expect(hit?.fileTypes).toEqual(["png"]);
  });

  it("leaves both fields out when the index does not know them", async () => {
    // A hit from an old index before the reindex (K-090): the interface then
    // shows the file block as before.
    const hit = await hitOf({ msg: "The photo from the trip", file_names: "photo.png", has_file: true });
    expect(hit?.fileId).toBeUndefined();
    expect(hit?.fileTypes).toBeUndefined();
  });

  it("delivers the id even without a file type", async () => {
    // The id alone is not enough for a preview; it still must not disappear,
    // otherwise the decision "no image" could not be followed.
    const hit = await hitOf({ msg: "The photo from the trip", file_id: "F1", has_file: true });
    expect(hit?.fileId).toBe("F1");
    expect(hit?.fileTypes).toBeUndefined();
  });

  it("does not accept a file type given as a single string", async () => {
    // An index from before K-071 maps file_type dynamically as `text`; the
    // answer then carries a string. That must not become a preview — and the
    // id must not be lost either.
    const hit = await hitOf({ msg: "The photo from the trip", file_id: "F1", file_type: "png", has_file: true });
    expect(hit?.fileId).toBe("F1");
    expect(hit?.fileTypes).toBeUndefined();
  });
});
