// SPDX-License-Identifier: AGPL-3.0-only

/**
 * K-041: Does a dot in the user name act as a pattern character?
 *
 * Foreign issue RocketChat/Rocket.Chat#39927: there `from:` and `mention:` hit
 * other people when the name contains a dot. Our filter
 * (src/search/query.ts:187-209) knows no regular expression but
 * `term` on u_username, `match_phrase` on u_username.text and `term` on
 * u_name. Exactly the analyzed comparison is the spot where a dot could
 * surprise — hence proven here against a real node and not read off the code.
 *
 * The test pins the behaviour; it is no fix. Its own index per run: the
 * corpus index in query.integration.test.ts carries no dot names and stays
 * untouched.
 */

import { afterAll, describe, expect, it } from "vitest";
import type { UserContext } from "../../src/auth/user.ts";
import { performSearch, type SearchClient } from "../../src/search/query.ts";
import { createTrackedIndex, dropIndices, openSearchClient, openSearchReady, uniqueName } from "../support/integration.ts";

const client = openSearchClient();
const ready = await openSearchReady(client);
const alias = uniqueName("rcsearch-it-dot");
const created: string[] = [];
const config = { pageSize: 25, recencyWeight: 0.2, recencyHalfLifeDays: 180, defaultSort: "relevance" as const };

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

/** Same text, same room, same date — only the user name separates. */
function doc(id: string, u_username: string): Doc {
  return {
    id,
    rid: "room-a",
    msg: "Invoice 4711",
    ts: "2026-11-01T10:00:00.000Z",
    u_username,
    room_name: "alpha",
    room_type: "c",
    has_file: false,
    is_thread_reply: false,
  };
}

// u_name stays out for all documents: otherwise the display name could explain
// the hits and the proof would no longer be the user name alone.
const docs: Doc[] = [
  doc("dot", "max.mustermann"),
  doc("no-dot", "max"),
  doc("longer", "maximilian.mustermann"),
  // Shape of the bug from #39927: if the dot acted as a pattern character,
  // this name would be a hit for "max.mustermann".
  doc("wildcard", "maxxmustermann"),
  doc("foreign", "erika.beispiel"),
];

async function prepare(): Promise<string> {
  // Track before creation: if createIndex fails after the server-side
  // creation, afterAll still knows the name and the index does not stay behind.
  const index = await createTrackedIndex(client, created, { alias, version: 1, lang: "de" });
  const body = docs.flatMap((entry) => [{ index: { _index: index, _id: entry.id } }, entry]);
  await client.bulk({ body });
  await client.indices.refresh({ index });
  return index;
}

afterAll(async () => {
  if (!ready) return;
  await dropIndices(client, created);
  await client.close();
});

describe.skipIf(!ready)("person filter with a dot in the user name (K-041)", async () => {
  const index = ready ? await prepare() : alias;
  const searchClient = client as unknown as SearchClient;
  const deps = { client: searchClient, alias: index, config };

  it("a dot in the name does not widen the filter to other people", async () => {
    const response = await performSearch(deps, {
      user: user(["room-a"]),
      request: { q: "Invoice", authors: ["max.mustermann"] },
    });
    expect(response.total).toBe(1);
    expect(response.hits.map((hit) => hit.author.username)).toEqual(["max.mustermann"]);
  });

  it("the dot does not act as a pattern character: maxxmustermann stays out", async () => {
    // Positive control first: if documents fall out of the index, the test would
    // otherwise consist only of negative assertions about something absent.
    const all = await performSearch(deps, { user: user(["room-a"]), request: { q: "Invoice" } });
    expect(all.total).toBe(docs.length);

    const response = await performSearch(deps, {
      user: user(["room-a"]),
      request: { q: "Invoice", authors: ["max.mustermann"] },
    });
    expect(response.hits.map((hit) => hit.id)).not.toContain("wildcard");
  });

  it("the name part without a dot hits the person without a dot and no other person", async () => {
    const response = await performSearch(deps, {
      user: user(["room-a"]),
      request: { q: "Invoice", authors: ["max"] },
    });
    const usernames = response.hits.map((hit) => hit.author.username);
    expect(usernames).toContain("max");
    expect(usernames).not.toContain("erika.beispiel");
    expect(usernames).not.toContain("maximilian.mustermann");
    // Whether "max" should also hit "max.mustermann" (name part) is left open by
    // the card and stays unchecked here. That "max" does not hit the longer
    // names maximilian.mustermann and erika.beispiel is fixed above.
  });
});
