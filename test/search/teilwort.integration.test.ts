// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: the German compounds (Kryostatenschnittstelle, Rechnungslisten) and their word parts are the behaviour under test.

/**
 * Partial word search without a star against a real node (K-060).
 *
 * The edge n-grams act only at the token start; whether an abbreviation hits is
 * therefore decided by the analyzer, not by the query builder. Its own index per
 * run, and exclusively its own is cleaned up.
 */

import { afterAll, describe, expect, it } from "vitest";
import type { UserContext } from "../../src/auth/user.ts";
import { createIndex } from "../../src/index/mapping.ts";
import { performSearch, type SearchClient } from "../../src/search/query.ts";
import { dropIndices, openSearchClient, openSearchReady, uniqueName } from "../support/integration.ts";

const client = openSearchClient();
const ready = await openSearchReady(client);
const alias = uniqueName("rcsearch-it-partial");
const created: string[] = [];
// Without a recency bonus: the ranking should come from the word search, not the date.
const config = { pageSize: 25, recencyWeight: 0, recencyHalfLifeDays: 180, defaultSort: "relevance" as const };

function user(rooms: string[]): UserContext {
  return { userId: "u-1", username: "mira", roles: ["user"], allowedRoomIds: new Set(rooms) };
}

const docs = [
  // Match in the file content: only the word start is reachable. As with the
  // indexer the beginning of the content is additionally in the document as a
  // preview; the full `file_text` stays out of the answer (K-043).
  {
    id: "partial-file",
    rid: "raum-a",
    msg: "Attachment to the measurement series",
    file_names: "messreihe.pdf",
    file_text: "Die Kryostatenschnittstelle ist dokumentiert.",
    file_text_preview: "Die Kryostatenschnittstelle ist dokumentiert.",
    has_file: true,
  },
  {
    id: "partial-pdf",
    rid: "raum-a",
    msg: "Attachment to the material sample",
    file_names: "werkstoff.pdf",
    file_text: "Zinklamellierung im Kaltverformungsgrad.",
    file_text_preview: "Zinklamellierung im Kaltverformungsgrad.",
    has_file: true,
  },
  // Two abbreviations in one request: both have to hit.
  { id: "two-abbreviations", rid: "raum-a", msg: "Wartungsprotokoll zur Kryostatenschnittstelle" },
  { id: "whole-word", rid: "raum-a", msg: "Die Rechnung liegt bei" },
  { id: "word-start", rid: "raum-a", msg: "Rechnungslisten sind beigelegt" },
  // Same prefix, once as a word and once only as a word start.
  { id: "cryostat-exact", rid: "raum-a", msg: "Kryostat geprüft" },
  { id: "cryostat-start", rid: "raum-a", msg: "Kryostatoren laufen" },
  // Foreign room: the abbreviation may make nothing visible there.
  { id: "foreign", rid: "raum-foreign", msg: "Kryostatenschnittstelle im fremden Raum" },
].map((entry) => ({
  ts: "2026-11-01T10:00:00.000Z",
  u_username: "mira",
  u_name: "Mira Muster",
  room_name: "alpha",
  room_type: "c",
  has_file: false,
  is_thread_reply: false,
  ...entry,
}));

async function prepare(): Promise<string> {
  const index = await createIndex({ client, alias, version: 1, lang: "de" });
  created.push(index);
  const body = docs.flatMap((entry) => [{ index: { _index: index, _id: entry.id } }, entry]);
  await client.bulk({ body });
  await client.indices.refresh({ index });
  return index;
}

const index = ready ? await prepare() : alias;

afterAll(async () => {
  if (!ready) return;
  await dropIndices(client, created);
  await client.close();
});

describe.skipIf(!ready)("partial word search without a star (K-060)", () => {
  const deps = { client: client as unknown as SearchClient, alias: index, config };

  async function search(q: string) {
    return performSearch(deps, { user: user(["raum-a"]), request: { q } });
  }

  it("Kryo finds the file content with Kryostatenschnittstelle", async () => {
    const response = await search("Kryo");
    const hit = response.hits.find((entry) => entry.id === "partial-file");
    expect(hit?.contentFile).toBe("messreihe.pdf");
    expect(hit?.snippet).toContain("<mark>Kryo</mark>");
    // The abbreviation also hits the messages with a Kryostat word; the foreign
    // room stays out.
    expect(response.hits.every((entry) => entry.rid === "raum-a")).toBe(true);
  });

  it("Zinklam finds the PDF", async () => {
    const response = await search("Zinklam");
    expect(response.hits.map((hit) => hit.id)).toEqual(["partial-pdf"]);
    expect(response.hits[0]?.contentFile).toBe("werkstoff.pdf");
  });

  it("Rech finds Rechnung and Rechnungslisten", async () => {
    const response = await search("Rech");
    expect(response.hits.map((hit) => hit.id).sort()).toEqual(["whole-word", "word-start"]);
  });

  it("two abbreviations in one request have to hit both", async () => {
    const response = await search("Wartungs Kryo");
    expect(response.hits.map((hit) => hit.id)).toEqual(["two-abbreviations"]);
    expect((await search("Wartungs Rechnung")).total).toBe(0);
  });

  it("the whole word stands before the hit via the word start", async () => {
    // Both documents carry the same prefix; only the first carries the word.
    // The remaining hits are compounds that the decompounder already leads as
    // their own token today — they may not overtake the word hit.
    const ids = (await search("Kryostat")).hits.map((hit) => hit.id);
    expect(ids.indexOf("cryostat-exact")).toBe(0);
    expect(ids.indexOf("cryostat-exact")).toBeLessThan(ids.indexOf("cryostat-start"));
  });

  it("an exclusion cancels the partial word hit", async () => {
    expect((await search("Kryo -Kryostatenschnittstelle")).total).toBe(0);
    // The same wording as the search: otherwise "Kryo" finds via the word start
    // and "-Kryo" does not act because it only checks the whole word form.
    expect((await search("Kryo -Kryo")).total).toBe(0);
  });

  it("a fragment from the middle of the word does not hit", async () => {
    // The documented limit of this card: edge n-grams act only at the start.
    expect((await search("schnitt")).total).toBe(0);
    expect((await search("Kryo schnitt")).total).toBe(0);
  });

  it("a hyphenated word demands both parts", async () => {
    // de_exact splits "Zinklamellierung-Rechnung" into two tokens. The word start
    // of the clause has to demand both; otherwise the request would find the
    // message that contains only Zinklamellierung.
    expect((await search("Zinklamellierung-Rechnung")).total).toBe(0);
  });
});
