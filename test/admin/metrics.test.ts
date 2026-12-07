// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { prometheusMetrics } from "../../src/admin/metrics.ts";
import type { AdminStatus } from "../../src/admin/types.ts";
import { VERSION } from "../../src/version.ts";

function status(): AdminStatus {
  return {
    version: VERSION,
    alias: "rcsearch-messages",
    index: "rcsearch-messages-v3",
    language: { configured: "en", built: "en" },
    documents: 10,
    mongo: { expectedDocuments: 10, rooms: 2 },
    stream: { resumeToken: true, lastEventAt: null, lagSeconds: null, backlog: 0 },
    lastReconcile: { at: null, reports: null, error: null },
    build: null,
    client: null,
    reindex: null,
    setup: { ok: null, checkedAt: null, checks: [] },
  };
}

describe("Metrics name the version (K-097)", () => {
  it("carries the version from package.json into rcsearch_build_info", () => {
    const text = prometheusMetrics(status());
    expect(text).toContain("# HELP rcsearch_build_info");
    expect(text).toContain(`rcsearch_build_info{version="${VERSION}"} 1`);
  });

  it("names the version even when the status could not be fetched", () => {
    // The error branch of the route calls prometheusMetrics(emptyStatus(), 0):
    // the build info hangs on the build, not on the operating state.
    const text = prometheusMetrics(status(), 0);
    expect(text).toContain("rcsearch_up 0");
    expect(text).toContain(`rcsearch_build_info{version="${VERSION}"} 1`);
  });
});
