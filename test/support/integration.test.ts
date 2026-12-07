// SPDX-License-Identifier: AGPL-3.0-only

/**
 * K-054: The name of a test index must be known before the server-side creation.
 * Otherwise an index is left behind when `createIndex` returns with an error
 * after the apply (timeout, socket reset, 5xx) — `afterAll` then drops nothing,
 * and the next run does not clean it up either.
 */

import type { Client as OpenSearchClient } from "@opensearch-project/opensearch";
import { describe, expect, it } from "vitest";
import { indexNameFor } from "../../src/index/mapping.ts";
import { createTrackedIndex, dropIndices } from "./integration.ts";

describe("createTrackedIndex", () => {
  it("records the name before the creation: an error after the apply leaves no untracked index", async () => {
    const alias = "rcsearch-it-stub";
    const created: string[] = [];
    let appliedOnServer = "";

    // The node creates the index, the return fails afterwards. Exactly this gap
    // is the finding: without an entry before the call the name is lost.
    const stub = {
      indices: {
        get: async () => {
          const error = new Error("not present") as Error & { meta?: { statusCode: number } };
          error.meta = { statusCode: 404 };
          throw error;
        },
        create: async ({ index }: { index: string }) => {
          appliedOnServer = index;
          throw new Error("timeout after the apply");
        },
      },
    } as unknown as OpenSearchClient;

    await expect(
      createTrackedIndex(stub, created, { alias, version: 1, lang: "de" }),
    ).rejects.toThrow(/after the apply/);

    const name = indexNameFor(alias, 1);
    expect(appliedOnServer).toBe(name);
    expect(created).toContain(name);
  });

  it("dropIndices asks OpenSearch to skip names that are missing", async () => {
    // A name in the batch that the node never created (createIndex threw before
    // the creation) must not abort the bulk delete. ignore_unavailable in the API
    // parameter is the switch against that; transport-side ignore:[404] only
    // swallows the abort and the index stays behind (measured 03.12.2026).
    let received: Record<string, unknown> = {};
    const stub = {
      indices: {
        delete: async (params: Record<string, unknown>) => {
          received = params;
          return { statusCode: 200 };
        },
      },
    } as unknown as OpenSearchClient;

    await dropIndices(stub, ["rcsearch-it-a", "rcsearch-it-b"]);

    expect(received.ignore_unavailable).toBe(true);
    expect(received.index).toBe("rcsearch-it-a,rcsearch-it-b");
  });
});
