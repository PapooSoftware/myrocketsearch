// SPDX-License-Identifier: AGPL-3.0-only

/**
 * "What is new" counters per saved search (card K-049).
 *
 * What is checked is the calculation before storage: one bundled multi-search,
 * at most five entries, a fixed time window does not ask at all, and the access
 * protection sits in every query. The numbers come from a client that really
 * evaluates the query — a client returning fixed numbers would not notice a
 * missing permission filter.
 */

import { describe, expect, it } from "vitest";
import { countNewForSaved, MAX_COUNT_ENTRIES, type CountClient, type SavedCountQuery } from "../../src/saved/counts.ts";
import type { SavedScope } from "../../src/saved/store.ts";

/** Query body of a multi-search: header line, body, header line, body … */
type MsearchBody = Array<Record<string, unknown>>;

interface Message {
  rid: string;
  ts: string;
}

/**
 * Evaluates `filter` (room list, time bound) against a fixed message stock. The
 * text part stays out of it — that it is sent along is checked separately by the
 * first case.
 */
function fakeClient(messages: Message[]): { client: CountClient; bodies: MsearchBody[] } {
  const bodies: MsearchBody[] = [];
  const client: CountClient = {
    msearch: async ({ body }) => {
      bodies.push(body);
      const responses: Array<Record<string, unknown>> = [];
      for (let index = 1; index < body.length; index += 2) {
        const query = (body[index] ?? {}) as { query?: { bool?: { filter?: unknown[] } } };
        const filters = Array.isArray(query.query?.bool?.filter) ? (query.query?.bool?.filter as Record<string, unknown>[]) : [];
        let rooms: string[] | undefined;
        let after: string | undefined;
        for (const clause of filters) {
          const terms = clause.terms as { rid?: unknown } | undefined;
          if (Array.isArray(terms?.rid)) rooms = terms.rid as string[];
          const range = clause.range as { ts?: { gt?: unknown } } | undefined;
          if (typeof range?.ts?.gt === "string") after = range.ts.gt;
        }
        const total = messages.filter(
          (message) => (rooms === undefined || rooms.includes(message.rid)) && (after === undefined || message.ts > after),
        ).length;
        responses.push({ hits: { total: { value: total } } });
      }
      return { body: { responses } };
    },
  };
  return { client, bodies };
}

function scope(overrides: Partial<SavedScope> = {}): SavedScope {
  return {
    q: "Invoice",
    rooms: [],
    authors: [],
    authorsFree: [],
    after: "",
    before: "",
    hasFile: false,
    threads: "include",
    sort: "newest",
    ...overrides,
  };
}

function item(id: string, overrides: Partial<SavedScope> = {}, lastSeen = "2026-12-03T02:00:00.000Z"): SavedCountQuery {
  return { id, scope: scope(overrides), lastSeen };
}

const user = { allowedRoomIds: new Set(["r1", "r2"]), username: "mira" };

const messages: Message[] = [
  { rid: "r1", ts: "2026-12-03T01:00:00.000Z" },
  { rid: "r1", ts: "2026-12-03T03:00:00.000Z" },
  { rid: "r2", ts: "2026-12-03T04:00:00.000Z" },
];

describe("countNewForSaved", () => {
  it("bundles at most five entries into one multi-search", async () => {
    const { client, bodies } = fakeClient(messages);
    const items = [item("a"), item("b"), item("c"), item("d"), item("e"), item("f"), item("g")];
    const counts = await countNewForSaved({ client, alias: "rcsearch-messages" }, user, items);

    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toHaveLength(MAX_COUNT_ENTRIES * 2);
    expect(bodies[0]?.[0]).toEqual({ index: "rcsearch-messages" });
    expect(counts.size).toBe(MAX_COUNT_ENTRIES);
    expect(counts.has("f")).toBe(false);
  });

  it("counts the hits after lastSeen per entry and sends the search text along", async () => {
    const { client, bodies } = fakeClient(messages);
    const counts = await countNewForSaved({ client, alias: "i" }, user, [
      item("r1", { rooms: ["r1"] }, "2026-12-03T02:00:00.000Z"),
      item("all", {}, "2026-12-03T03:30:00.000Z"),
    ]);

    expect(counts.get("r1")).toEqual({ count: 1, fixedPeriod: false });
    expect(counts.get("all")).toEqual({ count: 1, fixedPeriod: false });
    // The text of the saved search belongs in the query: otherwise the counter
    // would count all messages of the period.
    const body = bodies[0]?.[1] as { query?: { bool?: { must?: unknown[] } } };
    expect(JSON.stringify(body.query?.bool?.must)).toContain("Invoice");
  });

  it("keeps counting for a time window with a future end", async () => {
    // "until 31 December" is not a fixed window: until then hits keep coming.
    const { client, bodies } = fakeClient(messages);
    const counts = await countNewForSaved(
      { client, alias: "i", now: () => new Date("2026-12-03T12:00:00.000Z") },
      user,
      [item("until-year-end", { before: "2026-12-31" })],
    );
    expect(counts.get("until-year-end")?.fixedPeriod).toBe(false);
    expect(bodies).toHaveLength(1);
  });

  it("does not ask for a fixed time window and reports the note", async () => {
    const { client, bodies } = fakeClient(messages);
    const counts = await countNewForSaved(
      { client, alias: "i", now: () => new Date("2026-12-03T12:00:00.000Z") },
      user,
      [item("fixed", { before: "2026-11-01" }), item("free")],
    );

    expect(counts.get("fixed")).toEqual({ count: 0, fixedPeriod: true });
    expect(counts.get("free")?.fixedPeriod).toBe(false);
    // Only the free entry goes to the index.
    expect(bodies[0]).toHaveLength(2);
  });

  it("recognizes a fixed window also as a search operator in the term", async () => {
    const { client } = fakeClient(messages);
    const counts = await countNewForSaved({ client, alias: "i" }, user, [item("operator", { q: "Invoice vor:1.11.2026" })]); // lang-de
    expect(counts.get("operator")).toEqual({ count: 0, fixedPeriod: true });
  });

  it("takes over the thread operator of the search line (is:thread)", async () => {
    // The search reads `is:thread` from the term; the counter must do the same,
    // otherwise it counts replies in and stands higher than the hit list.
    const { client, bodies } = fakeClient(messages);
    await countNewForSaved({ client, alias: "i" }, user, [item("threads", { q: "Invoice is:thread" })]);
    expect(JSON.stringify(bodies[0])).toContain('{"term":{"is_thread_reply":true}}');
  });

  it("translates a direct room's name into its id, as the list does", async () => {
    // A direct room has no name in the index; the list resolves `in:<name>` from
    // the person's subscriptions. Without the same translation the counter would
    // say 0 where the list shows hits.
    const { client, bodies } = fakeClient(messages);
    const withLabels = {
      ...user,
      allowedRoomIds: new Set(["r1", "r2", "dm-1"]),
      directRoomLabels: new Map([["dm-1", { name: "sam", fname: "Sam Beispiel" }]]),
    };
    await countNewForSaved({ client, alias: "i" }, withLabels, [item("dm", { q: "Invoice in:sam" })]);
    expect(JSON.stringify(bodies[0])).toContain('{"terms":{"rid":["dm-1"]}}');
  });

  it("includes the block list in every count", async () => {
    // Access protection, not a filter: blocked persons must not be counted
    // even in the counter.
    const { client, bodies } = fakeClient(messages);
    await countNewForSaved({ client, alias: "i" }, { ...user, blockedUserIds: new Set(["u-blocked"]) }, [
      item("a"),
    ]);
    const body = JSON.stringify(bodies[0]);
    expect(body).toContain("must_not");
    expect(body).toContain('"u_id":["u-blocked"]');
  });

  it("lowers the number when permissions fall away", async () => {
    const { client } = fakeClient(messages);
    const before = await countNewForSaved({ client, alias: "i" }, user, [item("a", {}, "2026-12-03T00:00:00.000Z")]);
    const after = await countNewForSaved(
      { client, alias: "i" },
      { allowedRoomIds: new Set(["r1"]), username: "mira" },
      [item("a", {}, "2026-12-03T00:00:00.000Z")],
    );
    expect(before.get("a")?.count).toBe(3);
    expect(after.get("a")?.count).toBe(2);
  });

  it("counts nothing when no allowed rooms remain", async () => {
    const { client, bodies } = fakeClient(messages);
    const counts = await countNewForSaved({ client, alias: "i" }, { allowedRoomIds: new Set(["r9"]), username: "mira" }, [
      item("foreign", { rooms: ["r1"] }),
    ]);
    expect(counts.get("foreign")).toEqual({ count: 0, fixedPeriod: false });
    expect(bodies).toHaveLength(0);
  });

  it("returns an empty mapping without entries, without asking", async () => {
    const { client, bodies } = fakeClient(messages);
    const counts = await countNewForSaved({ client, alias: "i" }, user, []);
    expect(counts.size).toBe(0);
    expect(bodies).toHaveLength(0);
  });

  it("does not let a broken partial reply take the other entries down", async () => {
    // A damaged line produces a query the index rejects. The remaining numbers
    // must stand nonetheless.
    const broken: CountClient = {
      msearch: async () => ({
        body: {
          responses: [{ error: { type: "x_content_parse_exception" } }, { hits: { total: { value: 2 } } }],
        },
      }),
    };
    const counts = await countNewForSaved({ client: broken, alias: "i" }, user, [item("broken"), item("intact")]);
    expect(counts.get("broken")).toEqual({ count: 0, fixedPeriod: false });
    expect(counts.get("intact")?.count).toBe(2);
  });

  it("throws when not a single partial reply is usable", async () => {
    const broken: CountClient = { msearch: async () => ({ body: { responses: [{ error: {} }, { error: {} }] } }) };
    await expect(countNewForSaved({ client: broken, alias: "i" }, user, [item("a"), item("b")])).rejects.toThrow();
  });
});

describe("Search syntax from the search line in the counter (K-058)", () => {
  it("takes over is:pinned and from:me like the hit list", async () => {
    // The counter must read the operators the same way the search does;
    // otherwise it stands above or below the hit list and the number would be
    // false information.
    const { client, bodies } = fakeClient(messages);
    await countNewForSaved({ client, alias: "i" }, user, [item("a", { q: "from:me is:pinned" })]);
    const body = JSON.stringify(bodies[0] ?? []);
    expect(body).toContain('"pinned":true');
    expect(body).toContain('"u_username":"mira"');
  });

  it("takes over mentions: and has:link like the hit list (K-059)", async () => {
    const { client, bodies } = fakeClient(messages);
    await countNewForSaved({ client, alias: "i" }, user, [item("a", { q: "mentions:me has:link" })]);
    const body = JSON.stringify(bodies[0] ?? []);
    expect(body).toContain('"mention_usernames":["mira"]');
    expect(body).toContain('"has_link":true');
  });

  it("takes over negated filters and is:edited from the search line (K-072)", async () => {
    // Otherwise the counter would stand higher than the hit list (module header
    // promise).
    const { client, bodies } = fakeClient(messages);
    await countNewForSaved({ client, alias: "i" }, user, [
      item("neg", { q: "Budget -in:alpha -hat:datei" }), // lang-de
      item("edited", { q: "Budget is:edited" }),
    ]);
    const body = JSON.stringify(bodies[0] ?? []);
    expect(body).toContain('"room_name":["alpha"]');
    expect(body).toContain('"has_file":true');
    expect(body).toContain('"edited_at"');
  });
});
