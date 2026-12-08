// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Direct messages are named with the counterpart (release 1.1.0, point 9).
 *
 * The index carries no usable name for a direct room: `rocketchat_room.name` is
 * the concatenation of the usernames (measured locally: "mrs-test-vielmrs-test-
 * wenig") and on the production instance missing entirely. The name a person
 * sees is their own view of the room and comes from their subscription
 * (`rocketchat_subscription`: name = counterpart username, fname = counterpart
 * display name). This test holds the naming at the three places the response has
 * a room: the hit row, the room facet and the room row — plus the room filter,
 * which must find the DM by that name.
 */

import { describe, expect, it } from "vitest";
import type { UserContext } from "../../src/auth/user.ts";
import { performSearch, prepareSearch, type SearchClient } from "../../src/search/query.ts";
import { REAL_NAMES_ALWAYS, USERNAMES_ONLY } from "../../src/users/names.ts";

const config = { pageSize: 25, recencyWeight: 0, recencyHalfLifeDays: 180 };

/** The concatenated technical name the index carries for the DM. */
const INDEXED = "mirasam";

function dmUser(overrides: Partial<UserContext> = {}): UserContext {
  return {
    userId: "user-1",
    username: "mira",
    roles: ["user"],
    allowedRoomIds: new Set(["dm-1", "channel-a"]),
    directRoomLabels: new Map([["dm-1", { name: "sam", fname: "Sam Beispiel" }]]),
    ...overrides,
  };
}

interface Body {
  query: { bool: { filter: Record<string, unknown>[]; must_not?: Record<string, unknown>[] } };
}

/** An index answer with one DM hit, one DM facet bucket and one DM room row. */
function dmAnswer(): { client: SearchClient; bodies: Body[] } {
  const bodies: Body[] = [];
  const client: SearchClient = {
    search: async ({ body }) => {
      bodies.push(body as unknown as Body);
      return {
        body: {
          hits: {
            total: { value: 1 },
            hits: [
              {
                _id: "m1",
                _source: {
                  id: "m1",
                  rid: "dm-1",
                  room_type: "d",
                  room_name: INDEXED,
                  u_username: "sam",
                  u_name: "Sam Beispiel",
                  msg: "hallo",
                },
              },
            ],
          },
          aggregations: {
            rooms: {
              buckets: [
                {
                  key: "dm-1",
                  doc_count: 1,
                  label: { hits: { hits: [{ _source: { room_name: INDEXED, room_type: "d" } }] } },
                },
              ],
            },
            authors: {
              buckets: [{ key: "sam", doc_count: 1, label: { hits: { hits: [{ _source: { u_name: "Sam Beispiel" } }] } } }],
            },
            room_hits: {
              topic: {
                rooms: {
                  buckets: [
                    {
                      key: "dm-1",
                      label: {
                        hits: {
                          hits: [
                            {
                              _source: {
                                rid: "dm-1",
                                room_name: INDEXED,
                                room_type: "d",
                                room_topic: "Check the files",
                              },
                            },
                          ],
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        },
      };
    },
  };
  return { client, bodies };
}

function search(user: UserContext, q: string, names = USERNAMES_ONLY) {
  const answer = dmAnswer();
  return performSearch(
    { client: answer.client, alias: "messages", config, names },
    { user, request: { q } },
  ).then((response) => ({ ...answer, response }));
}

/** All positive filter clauses, flattened to their leaf objects. */
function filtersOf(body: Body): Record<string, unknown>[] {
  return body.query.bool.filter.flatMap((clause) => {
    const inner = clause.bool as { should?: Record<string, unknown>[]; minimum_should_match?: number } | undefined;
    return inner?.should !== undefined ? inner.should : [clause];
  });
}

describe("direct messages in the hit list", () => {
  it("names the room with the counterpart username, not the indexed concatenation", async () => {
    const { response } = await search(dmUser(), "hallo");
    expect(response.hits[0]?.roomName).toBe("sam");
    expect(response.hits[0]?.roomType).toBe("d");
  });

  it("names the room with the counterpart display name when UI_Use_Real_Name is on", async () => {
    const { response } = await search(dmUser(), "hallo", REAL_NAMES_ALWAYS);
    expect(response.hits[0]?.roomName).toBe("Sam Beispiel");
  });

  it("keeps the indexed room name for a channel", async () => {
    const answer = dmAnswer();
    const response = await performSearch(
      { client: answer.client, alias: "messages", config },
      {
        user: dmUser(),
        request: { q: "hallo" },
      },
    );
    // The fixture is a DM; a channel is covered by the unchanged tests of the
    // existing suite. Here only the fallback is pinned: someone else's room
    // without a label keeps the indexed name.
    const other = await performSearch(
      {
        client: {
          search: async () => ({
            body: {
              hits: {
                total: { value: 1 },
                hits: [
                  {
                    _id: "m2",
                    _source: { id: "m2", rid: "channel-a", room_type: "c", room_name: "kanal-a", msg: "hallo" },
                  },
                ],
              },
            },
          }),
        },
        alias: "messages",
        config,
      },
      { user: dmUser(), request: { q: "hallo" } },
    );
    expect(response.hits[0]?.roomName).toBe("sam");
    expect(other.hits[0]?.roomName).toBe("kanal-a");
  });

  it("falls back to the indexed name when the person has no subscription label", async () => {
    const user = dmUser({ directRoomLabels: new Map() });
    const { response } = await search(user, "hallo");
    expect(response.hits[0]?.roomName).toBe(INDEXED);
  });
});

describe("direct messages in the room facet", () => {
  it("labels the facet bucket with the counterpart name", async () => {
    const { response } = await search(dmUser(), "hallo");
    expect(response.facets.rooms).toEqual([{ key: "dm-1", count: 1, name: "sam" }]);
  });

  it("labels the facet bucket with the display name when the setting is on", async () => {
    const { response } = await search(dmUser(), "hallo", REAL_NAMES_ALWAYS);
    expect(response.facets.rooms[0]?.name).toBe("Sam Beispiel");
  });
});

describe("direct messages in the room row", () => {
  it("labels a room row that points at a DM", async () => {
    const { response } = await search(dmUser(), "files");
    expect(response.roomHits?.[0]?.roomName).toBe("sam");
    expect(response.roomHits?.[0]?.roomType).toBe("d");
  });
});

describe("the room filter reaches a direct message by its name", () => {
  it("turns in:<username> into a room id clause next to the room name clause", async () => {
    const { bodies } = await search(dmUser(), "hallo in:sam");
    const filters = filtersOf(bodies[0] as Body);
    expect(filters).toContainEqual({ terms: { rid: ["dm-1"] } });
    expect(filters).toContainEqual({ terms: { room_name: ["sam"] } });
  });

  it("keeps name and id in ONE union clause, not in two ANDed clauses", async () => {
    const { bodies } = await search(dmUser(), "hallo in:sam");
    const filter = (bodies[0] as Body).query.bool.filter;
    const unions = filter.filter((clause) => (clause as { bool?: unknown }).bool !== undefined);
    expect(unions).toHaveLength(1);
    expect(unions[0]).toEqual({
      bool: {
        should: [{ terms: { room_name: ["sam"] } }, { terms: { rid: ["dm-1"] } }],
        minimum_should_match: 1,
      },
    });
  });

  it("matches the display name as well", async () => {
    // The parser takes no quoted filter values: a display name with a space is
    // not reachable through `in:` at all (documented scope). What is checked
    // here is that a display name is compared at all.
    const user = dmUser({ directRoomLabels: new Map([["dm-1", { name: "sam", fname: "Samy" }]]) });
    const { bodies } = await search(user, "hallo in:Samy");
    const filters = filtersOf(bodies[0] as Body);
    expect(filters).toContainEqual({ terms: { rid: ["dm-1"] } });
  });

  it("finds nothing extra for a name that is no direct room of the person", async () => {
    const { bodies } = await search(dmUser(), "hallo in:tom");
    const filters = filtersOf(bodies[0] as Body);
    expect(filters.some((clause) => "rid" in clause)).toBe(false);
  });

  it("removes a direct message by -in:<username>", async () => {
    const { bodies } = await search(dmUser(), "hallo -in:sam");
    const mustNot = (bodies[0] as Body).query.bool.must_not ?? [];
    expect(mustNot).toContainEqual({ terms: { rid: ["dm-1"] } });
  });
});

describe("the person's rights stay the boundary", () => {
  const searchDeps = { client: dmAnswer().client, alias: "messages", config };

  it("ignores a label for a room the person may not see", async () => {
    const user = dmUser({
      allowedRoomIds: new Set(["channel-a"]),
      directRoomLabels: new Map([["dm-1", { name: "sam", fname: "Sam Beispiel" }]]),
    });
    const prepared = await prepareSearch(searchDeps, { user, request: { q: "hallo in:sam" } });
    // The label does not open anything: the name stays a name, no room id is
    // added for a room outside the permission set.
    expect(prepared.filters.roomIds).toBeUndefined();
  });

  it("still answers for a person without labels", async () => {
    const user: UserContext = {
      userId: "user-2",
      username: "pia",
      roles: ["user"],
      allowedRoomIds: new Set(["dm-1", "channel-a"]),
    };
    const prepared = await prepareSearch(searchDeps, { user, request: { q: "hallo in:sam" } });
    expect(prepared.filters.roomIds).toBeUndefined();
    expect(prepared.filters.roomNames).toEqual(["sam"]);
  });
});
