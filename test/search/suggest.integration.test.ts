// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: the German compounds (Rechnungsprobe/Rechnungsexklusiv) and the decompounder's word parts are the behaviour under test.

/**
 * Suggestions and status against a real OpenSearch node (K-007).
 *
 * Access control is the core statement: words and numbers from a room the
 * person may not see reach neither the suggestion list nor a number. Its own
 * index per run, and only its own is cleaned up.
 */

import { afterAll, describe, expect, it } from "vitest";
import type { UserContext } from "../../src/auth/user.ts";
import { MemoryStore } from "../../src/config/store.ts";
import { performSearch } from "../../src/search/query.ts";
import { suggestTerms } from "../../src/search/suggest.ts";
import { collectPublicStatus } from "../../src/search/status.ts";
import {
  createTrackedIndex,
  dropIndices,
  openSearchClient,
  openSearchReady,
  uniqueName,
} from "../support/integration.ts";

const client = openSearchClient();
const ready = await openSearchReady(client);
const alias = uniqueName("rcsearch-it-suggestion");
const created: string[] = [];

function user(rooms: string[]): UserContext {
  return { userId: "u-1", username: "mira", roles: ["user"], allowedRoomIds: new Set(rooms) };
}

interface Doc {
  id: string;
  rid: string;
  msg: string;
  ts: string;
  u_username: string;
  room_name: string;
  room_type: string;
  has_file: boolean;
  is_thread_reply: boolean;
}

function doc(partial: Partial<Doc> & { id: string; msg: string; ts: string }): Doc {
  return {
    rid: "raum-a",
    u_username: "mira",
    room_name: "alpha",
    room_type: "c",
    has_file: false,
    is_thread_reply: false,
    ...partial,
  };
}

const docs: Doc[] = [
  doc({ id: "a-1", msg: "Rechnungsprobe eins", ts: "2026-10-01T10:00:00.000Z" }),
  doc({ id: "a-2", msg: "Rechnung zwei", ts: "2026-10-02T10:00:00.000Z" }),
  // No relation to "Rechnung": proves that the prefix narrows the suggestions.
  doc({ id: "a-4", msg: "Zweigstelle Nord", ts: "2026-10-03T10:00:00.000Z" }),
  // Foreign room: the word may not appear in any answer.
  doc({ id: "b-1", rid: "raum-b", room_name: "beta", msg: "Rechnungsexklusiv geheim", ts: "2026-11-01T10:00:00.000Z" }),
];

async function prepare(): Promise<string> {
  const index = await createTrackedIndex(client, created, { alias, version: 1, lang: "de" });
  await client.bulk({ body: docs.flatMap((entry) => [{ index: { _index: index, _id: entry.id } }, entry]) });
  await client.indices.refresh({ index });
  return index;
}

afterAll(async () => {
  if (!ready) return;
  await dropIndices(client, created);
  await client.close();
});

describe.skipIf(!ready)("suggestions and status against OpenSearch (K-007)", async () => {
  const index = ready ? await prepare() : alias;
  const searchClient = client as unknown as Parameters<typeof suggestTerms>[0]["client"];

  it("delivers only words from allowed rooms, with the count per whole word", async () => {
    const response = await suggestTerms({ client: searchClient, alias: index }, {
      user: user(["raum-a"]),
      request: { q: "rechnung" },
    });
    const words = response.terms.map((term) => term.word);
    expect(words).toContain("rechnung");
    expect(words).toContain("rechnungsprobe");
    expect(words).not.toContain("rechnungsexklusiv");
    // Requirement: the number at the term counts the WHOLE word. "Rechnung"
    // stands only in "Rechnung zwei" as its own token; "Rechnungsprobe" is a
    // different token.
    expect(response.terms.find((term) => term.word === "rechnung")?.total).toBe(1);
    expect(response.terms.find((term) => term.word === "rechnungsprobe")?.total).toBe(1);
    // The typed input keeps the hit count of the search (word parts).
    const searched = await performSearch(
      { client: searchClient, alias: index, config: { pageSize: 25, recencyWeight: 0.2, recencyHalfLifeDays: 180 } },
      { user: user(["raum-a"]), request: { q: "rechnung" } },
    );
    expect(response.typed).toBe(searched.total);
    expect(searched.total).toBe(2);
  });

  it("the prefix of the search text narrows the suggestions", async () => {
    const withPrefix = await suggestTerms({ client: searchClient, alias: index }, {
      user: user(["raum-a"]),
      request: { q: "rechnung zweig" },
    });
    expect(withPrefix.terms.map((term) => term.word)).not.toContain("zweigstelle");
    const withoutPrefix = await suggestTerms({ client: searchClient, alias: index }, {
      user: user(["raum-a"]),
      request: { q: "zweig" },
    });
    expect(withoutPrefix.terms.map((term) => term.word)).toContain("zweigstelle");
  });

  it("a foreign room in the address yields no suggestions", async () => {
    const response = await suggestTerms({ client: searchClient, alias: index }, {
      user: user(["raum-a"]),
      request: { q: "rech", rooms: ["raum-b"] },
    });
    expect(response.terms).toEqual([]);
  });

  it("the status names the newest indexed timestamp", async () => {
    const status = await collectPublicStatus({ client: searchClient, alias: index, state: new MemoryStore() });
    expect(status.lastIndexedAt).toBe("2026-11-01T10:00:00.000Z");
    expect(status.stream).toEqual({ lastEventAt: null, idleSeconds: null });
  });
});
