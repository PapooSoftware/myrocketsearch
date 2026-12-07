// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The OpenSearch client gets a request timeout (a requirement for the search page).
 *
 * Without it the package default of 30 s applies: one hanging node makes every
 * request from the interface wait up to 30 seconds without the service reporting
 * an error (report on K-007, section "Open").
 */

import { describe, expect, it } from "vitest";
import { createOpenSearchClient, OPENSEARCH_REQUEST_TIMEOUT_MS } from "../src/clients.ts";
import { loadSettings } from "../src/config/settings.ts";
import { MemoryStore } from "../src/config/store.ts";

const settings = loadSettings({ RCSEARCH_BASE_PATH: "/rc-search" }, new MemoryStore());

describe("OpenSearch client", () => {
  it("sets a request timeout below the package default", () => {
    const client = createOpenSearchClient(settings);
    // The transport converts the limit to milliseconds and sets it itself.
    expect(client.transport.requestTimeout).toBe(OPENSEARCH_REQUEST_TIMEOUT_MS);
    expect(OPENSEARCH_REQUEST_TIMEOUT_MS).toBeLessThan(30_000);
  });

  it("also applies with node authentication", () => {
    const withAuth = loadSettings(
      {
        RCSEARCH_BASE_PATH: "/rc-search",
        RCSEARCH_OPENSEARCH_URL: "http://os.example:9200",
        RCSEARCH_OPENSEARCH_USERNAME: "mira",
        RCSEARCH_OPENSEARCH_PASSWORD: "secret",
      },
      new MemoryStore(),
    );
    const client = createOpenSearchClient(withAuth);
    expect(client.transport.requestTimeout).toBe(OPENSEARCH_REQUEST_TIMEOUT_MS);
  });
});
