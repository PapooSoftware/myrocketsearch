// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German corpus on a lang:de index: compound split, typo and alias behaviour.

/**
 * Search API against a real OpenSearch node (Task 4.2).
 *
 * An own index per run with synthetic messages: only that way can ranking,
 * paging and facets be checked without touching the measuring index or the
 * alias of the environment. Only the own index is cleaned up.
 */

import { afterAll, describe, expect, it } from "vitest";
import type { UserContext } from "../../src/auth/user.ts";
import { performSearch, type SearchClient } from "../../src/search/query.ts";
import { createTrackedIndex, dropIndices, openSearchClient, openSearchReady, uniqueName } from "../support/integration.ts";
import { toIndexDoc } from "../../src/index/transform.ts";
import type { RcMessage, RcRoom } from "../../src/index/transform.ts";
import { REAL_NAMES_ALWAYS } from "../../src/users/names.ts";

const client = openSearchClient();
const ready = await openSearchReady(client);
const alias = uniqueName("rcsearch-it-search");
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
  u_name?: string;
  room_name: string;
  room_type: string;
  has_file: boolean;
  is_thread_reply: boolean;
  /** K-058: the field is in the index since the first mapping. */
  pinned?: boolean;
  /** K-059: keyword list of the mentioned user names. */
  mention_usernames?: string[];
  /** K-059: address in the text. */
  has_link?: boolean;
}

function doc(partial: Partial<Doc> & { id: string; msg: string; ts: string }): Doc {
  return {
    rid: "room-a",
    u_username: "mira",
    u_name: "Mira Muster",
    room_name: "alpha",
    room_type: "c",
    has_file: false,
    is_thread_reply: false,
    ...partial,
  };
}

const docs: Doc[] = [
  // Deliberately old, but exact: precision must beat recency.
  doc({ id: "exakt-alt", msg: "Die Kampagnenkontrolle steht", ts: "2020-01-01T10:00:00.000Z" }),
  // New, but only in parts: the analyzer splits the word.
  doc({ id: "teil-neu", msg: "Kampagne Kontrolle heute", ts: "2026-11-01T10:00:00.000Z" }),
  // Two documents with the same text: same base score, only the date separates them.
  doc({ id: "gleich-alt", msg: "Stichprobe Gleichstand", ts: "2021-03-01T10:00:00.000Z" }),
  doc({ id: "gleich-neu", msg: "Stichprobe Gleichstand", ts: "2026-03-01T10:00:00.000Z" }),
  ...Array.from({ length: 8 }, (_unused, index) =>
    doc({
      id: `rechnung-${index}`,
      msg: `Rechnung 4711 Nummer ${index}`,
      ts: `2025-01-${String(index + 1).padStart(2, "0")}T10:00:00.000Z`,
      u_username: index % 2 === 0 ? "mira" : "tom",
      u_name: index % 2 === 0 ? "Mira Muster" : "Tom Test",
    }),
  ),
  // Border case for the recency bonus: the old message has a higher base score
  // through the double mention, the new one is six years younger.
  // The filler material keeps the IDF low — the way it is in a real index
  // with many hits. Measured: with 60 filler messages the base gap is 0.02 and
  // the bonus (0.2 × gauss) turns the order; without filler material the gap
  // would be 0.137 and the test would prove nothing.
  // The new message is dated relative to today: the gauss decays from "now", and
  // a fixed date let the bonus sink below the gap once it was half a year old
  // (the test turned red on 2026-12-07 without any code change).
  doc({ id: "tf-alt", msg: "Grenzprobe Grenzprobe", ts: "2020-06-01T10:00:00.000Z" }),
  doc({ id: "tf-neu", msg: "Grenzprobe", ts: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString() }),
  ...Array.from({ length: 60 }, (_unused, index) =>
    doc({ id: `grenz-fuell-${index}`, msg: `Grenzprobe Nummer ${index}`, ts: "2019-01-01T10:00:00.000Z" }),
  ),
  // K-046: a word with a missing character INSIDE (not at the word end, otherwise
  // the light stemmer smooths the difference already) and the same word in the
  // foreign room. Own words, so that the counts above stay untouched.
  doc({ id: "typo-exakt", msg: "Rechung 4712 ohne n", ts: "2026-02-01T10:00:00.000Z" }),
  // Two words that also stand in the collection on their own: the multi-word search
  // must require both, even when it searches fuzzily.
  doc({ id: "typo-conj-eins", msg: "Urlaubsplanung allein", ts: "2026-02-04T10:00:00.000Z" }),
  doc({ id: "typo-conj-beides", msg: "Urlaubsplanung Vertretung geregelt", ts: "2026-02-05T10:00:00.000Z" }),
  doc({
    id: "typo-fremd",
    rid: "room-foreign",
    msg: "Rechnung 4712 im fremden Raum",
    ts: "2026-02-03T10:00:00.000Z",
    room_name: "beta",
  }),
  // Foreign room: must not appear in any result and in any facet.
  doc({ id: "fremd-1", rid: "room-foreign", msg: "Die Kampagnenkontrolle steht auch hier", ts: "2026-10-01T10:00:00.000Z", room_name: "beta" }),
  // Name resolution: the same user name carries a new, an old and
  // no display name — the way it occurs in the collection.
  doc({ id: "namensprobe-neu", msg: "Namensprobe eins", ts: "2026-05-01T10:00:00.000Z", u_username: "pia", u_name: "Pia Muster" }),
  doc({ id: "namensprobe-alt", msg: "Namensprobe zwei", ts: "2024-05-01T10:00:00.000Z", u_username: "pia", u_name: "Pia Alt" }),
  { ...doc({ id: "namensprobe-ohne", msg: "Namensprobe drei", ts: "2023-05-01T10:00:00.000Z", u_username: "pia" }), u_name: undefined },
];

async function prepare(): Promise<string> {
  const index = await createTrackedIndex(client, created, { alias, version: 1, lang: "de" });
  const body = docs.flatMap((entry) => [{ index: { _index: index, _id: entry.id } }, entry]);
  await client.bulk({ body });
  await client.indices.refresh({ index });
  return index;
}

/** One index per run, shared by both descriptions (K-046). */
const index = ready ? await prepare() : alias;

/**
 * Own index for the operators of the card K-058.
 *
 * Deliberately separate: the ranking tests above hang on the number of documents
 * in the index (IDF). Measured on 03.12.2026 the test for the recency bonus
 * flipped as soon as the messages of this card lay in the shared index — the
 * messages themselves did not contain the search word, alone the larger
 * document count pushed the base gap beyond the bonus.
 */
const k058Docs: Doc[] = [
  // Pinned, ordinary and pinned in a foreign room.
  doc({ id: "klemmbrett-pin", msg: "Klemmbrett angeheftet", ts: "2026-11-01T09:00:00.000Z", pinned: true }),
  doc({ id: "klemmbrett-plain", msg: "Klemmbrett gewoehnlich", ts: "2026-11-01T09:05:00.000Z" }),
  doc({
    id: "klemmbrett-fremd",
    rid: "room-foreign",
    msg: "Klemmbrett im fremden Raum",
    ts: "2026-11-01T09:10:00.000Z",
    room_name: "beta",
    pinned: true,
  }),
  // from:me: the own message and the one of a person who is really called "me".
  doc({ id: "selbstmarke", msg: "Selbstmarke eigen", ts: "2026-11-01T09:15:00.000Z" }),
  { ...doc({ id: "fremdmarke", msg: "Fremdmarke", ts: "2026-11-01T09:20:00.000Z", u_username: "me" }), u_name: undefined },
  // on: one day in the zone of the person (Europe/Berlin, +1 in November).
  doc({ id: "tagesmarke", msg: "Tagesmarke vormittags", ts: "2026-11-01T10:00:00.000Z" }),
  doc({ id: "nachtmarke", msg: "Nachtmarke", ts: "2026-11-01T22:30:00.000Z" }),
  doc({ id: "folgemarke", msg: "Folgemarke", ts: "2026-11-01T23:30:00.000Z" }),
];

const k058Alias = uniqueName("rcsearch-it-k058");

async function prepareK058(): Promise<string> {
  const name = await createTrackedIndex(client, created, { alias: k058Alias, version: 1, lang: "de" });
  const body = k058Docs.flatMap((entry) => [{ index: { _index: name, _id: entry.id } }, entry]);
  await client.bulk({ body });
  await client.indices.refresh({ index: name });
  return name;
}

const k058Index = ready ? await prepareK058() : k058Alias;

/**
 * Own index for the card K-059 (mentions and links).
 *
 * The core of the card is a delimitation that can only be proven on the real index:
 * `@tom` in the TEXT without a `mentions` field must NOT be found by
 * `mentions:tom` — otherwise the operator would just be the text search under another name.
 */
const k059Docs: Doc[] = [
  // Mentioned without the name standing in the text (that is how Rocket.Chat writes it).
  doc({ id: "erwaehnt-tom", msg: "Bitte prüfen", ts: "2026-11-02T09:00:00.000Z", mention_usernames: ["tom"] }),
  // Mentioned together with a second person: the filter is a union.
  doc({ id: "erwaehnt-pia", msg: "Bitte gegenlesen", ts: "2026-11-02T09:05:00.000Z", mention_usernames: ["tom", "pia"] }),
  // The own person is mentioned (`mentions:me`).
  doc({ id: "erwaehnt-mich", msg: "Bitte freigeben", ts: "2026-11-02T09:10:00.000Z", mention_usernames: ["mira"] }),
  // Counter-check: the same name as pure text, without a mentions field.
  doc({ id: "nur-text-tom", msg: "@tom bitte prüfen", ts: "2026-11-02T09:15:00.000Z" }),
  // Mention in a room without permission.
  doc({
    id: "erwaehnt-fremd",
    rid: "room-foreign",
    room_name: "beta",
    msg: "Bitte prüfen",
    ts: "2026-11-02T09:20:00.000Z",
    mention_usernames: ["tom"],
  }),
  // Links: with address, without address, and both at once with an attachment.
  doc({ id: "protokoll-link", msg: "Protokoll unter https://example.org/protokoll", ts: "2026-11-02T09:25:00.000Z", has_link: true }),
  doc({ id: "protokoll-ohne", msg: "Protokoll ohne Adresse", ts: "2026-11-02T09:30:00.000Z" }),
  doc({
    id: "protokoll-beides",
    msg: "Protokoll und Ablage unter www.example.org",
    ts: "2026-11-02T09:35:00.000Z",
    has_link: true,
    has_file: true,
  }),
];

const k059Alias = uniqueName("rcsearch-it-k059");

/**
 * A document that REALLY went through `toIndexDoc` (K-059): the chain
 * transform → array → keyword field → `terms` is otherwise only checked at
 * the ends. A fallback to a string joined by spaces would not stand out
 * at either end.
 */
const k059ChainDoc =
  toIndexDoc(
    {
      _id: "kette-mentions",
      rid: "room-a",
      msg: "Kette ohne den Namen im Text",
      ts: new Date("2026-11-02T09:40:00.000Z"),
      u: { _id: "U1", username: "mira" },
      mentions: [
        { _id: "U9", username: "frida" },
        { _id: "U9", username: "frida" },
        { _id: "U10", username: "Kevin" },
      ],
    },
    { _id: "room-a", t: "c", name: "alpha" },
  ) ?? (() => {
    throw new Error("toIndexDoc discarded the chain document");
  })();

async function prepareK059(): Promise<string> {
  const name = await createTrackedIndex(client, created, { alias: k059Alias, version: 1, lang: "de" });
  const body = [
    ...k059Docs.flatMap((entry) => [{ index: { _index: name, _id: entry.id } }, entry]),
    { index: { _index: name, _id: "kette-mentions" } },
    k059ChainDoc,
  ];
  await client.bulk({ body });
  await client.indices.refresh({ index: name });
  return name;
}

const k059Index = ready ? await prepareK059() : k059Alias;

afterAll(async () => {
  if (!ready) return;
  await dropIndices(client, created);
  await client.close();
});

describe.skipIf(!ready)("search API against OpenSearch (Task 4.2)", async () => {
  const searchClient = client as unknown as SearchClient;
  const deps = { client: searchClient, alias: index, config };

  it("a foreign room id in the filter delivers no hits from foreign rooms", async () => {
    const response = await performSearch(deps, {
      user: user(["room-a"]),
      request: { q: "Kampagnenkontrolle", rooms: ["room-a", "room-foreign"] },
    });
    expect(response.total).toBe(2);
    expect(response.hits.every((hit) => hit.rid === "room-a")).toBe(true);
  });

  it("facets count only within the permitted rooms", async () => {
    const response = await performSearch(deps, { user: user(["room-a"]), request: { q: "Kampagnenkontrolle" } });
    expect(response.facets.rooms.map((facet) => facet.key)).toEqual(["room-a"]);
    expect(response.facets.rooms.every((facet) => facet.key !== "room-foreign")).toBe(true);
  });

  it("newer messages stand on top with sorting newest, oldest turns it around", async () => {
    const newest = await performSearch(deps, { user: user(["room-a"]), request: { q: "Rechnung", sort: "newest" } });
    const oldest = await performSearch(deps, { user: user(["room-a"]), request: { q: "Rechnung", sort: "oldest" } });
    expect(newest.hits[0]?.id).toBe("rechnung-7");
    expect(oldest.hits[0]?.id).toBe("rechnung-0");
  });

  it("with an equal base score the recency bonus decides for the newer message", async () => {
    const response = await performSearch(deps, { user: user(["room-a"]), request: { q: "Gleichstand" } });
    expect(response.hits.map((hit) => hit.id)).toEqual(["gleich-neu", "gleich-alt"]);
  });

  it("the recency bonus changes the order only with base scores lying close together", async () => {
    // Difference test: same data, same query, only the weight different.
    // Without it the test above would always be green, because ts desc decides already.
    const withoutBonus = await performSearch(
      { client: searchClient, alias: index, config: { ...config, recencyWeight: 0 } },
      { user: user(["room-a"]), request: { q: "Grenzprobe" } },
    );
    const withBonus = await performSearch(deps, { user: user(["room-a"]), request: { q: "Grenzprobe" } });

    expect(withoutBonus.hits.slice(0, 2).map((hit) => hit.id)).toEqual(["tf-alt", "tf-neu"]);
    expect(withBonus.hits.slice(0, 2).map((hit) => hit.id)).toEqual(["tf-neu", "tf-alt"]);
  });

  it("the recency bonus does not turn the ranking around with a clearly better base score", async () => {
    // The exact hit of 2020 must stand before the partial hit of 2026:
    // otherwise recency would outvote precision.
    const response = await performSearch(deps, { user: user(["room-a"]), request: { q: "Kampagnenkontrolle" } });
    expect(response.hits.map((hit) => hit.id)).toEqual(["exakt-alt", "teil-neu"]);
  });

  it("the exact hit count differs from the total", async () => {
    const response = await performSearch(deps, { user: user(["room-a"]), request: { q: "Kampagnenkontrolle" } });
    expect(response.total).toBe(2);
    expect(response.exactTotal).toBe(1);
  });

  it("paging by cursor delivers no duplicates and ends", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page += 1) {
      const response: Awaited<ReturnType<typeof performSearch>> = await performSearch(deps, {
        user: user(["room-a"]),
        request: { q: "Rechnung", size: 3, ...(cursor !== undefined ? { cursor } : {}) },
      });
      seen.push(...response.hits.map((hit) => hit.id));
      cursor = response.nextCursor;
      if (cursor === undefined) break;
    }
    expect(seen).toHaveLength(8);
    expect(new Set(seen).size).toBe(8);
  });

  it("a cursor of another search is rejected", async () => {
    const first = await performSearch(deps, { user: user(["room-a"]), request: { q: "Rechnung", size: 3 } });
    expect(first.nextCursor).toBeDefined();
    await expect(
      performSearch(deps, {
        user: user(["room-a"]),
        request: { q: "Kampagnenkontrolle", size: 3, cursor: first.nextCursor },
      }),
    ).rejects.toThrow(/another search/);
  });

  it("zero hits with filters name the filter that stood in the way", async () => {
    const response = await performSearch(deps, {
      user: user(["room-a"]),
      request: { q: "Rechnung", after: "2030-01-01" },
    });
    expect(response.total).toBe(0);
    expect(response.relaxed?.filter).toBe("after");
    expect(response.relaxed?.total).toBe(8);
  });

  it("with both time bounds each bound is relaxed separately", async () => {
    const response = await performSearch(deps, {
      user: user(["room-a"]),
      request: { q: "Rechnung", after: "2026-01-01", before: "2026-01-02" },
    });
    expect(response.total).toBe(0);
    // "without from" keeps the upper bound: the documents of 2025 lie before it → 8.
    // "without until" keeps the lower bound (2026-01-01) → 0.
    expect(response.relaxedOptions).toEqual([
      { filter: "after", total: 8 },
      { filter: "before", total: 0 },
    ]);
    expect(response.relaxedTotal).toBe(8);
    expect(response.relaxed).toEqual({ filter: "after", total: 8 });
  });

  it("the room filter stays in place with a relaxed search too", async () => {
    const response = await performSearch(deps, {
      user: user(["room-a"]),
      request: { q: "auch", rooms: ["room-a"], after: "2030-01-01" },
    });
    // "auch" stands only in the message of the foreign room; what is relaxed is
    // the period, not the access.
    expect(response.total).toBe(0);
    expect(response.relaxed).toBeUndefined();
  });

  it("highlighted match sites stand in the snippet, HTML stays escaped", async () => {
    const response = await performSearch(deps, { user: user(["room-a"]), request: { q: "Kampagnenkontrolle" } });
    expect(response.hits[0]?.snippet).toContain("<mark>Kampagnenkontrolle</mark>");
  });

  it("the search for a word start finds words with that start", async () => {
    const response = await performSearch(deps, { user: user(["room-a"]), request: { q: "Rechn*" } });
    expect(response.total).toBe(8);
  });

  it("a display name hits the whole person, also messages with an old or no name", async () => {
    // u_name stands per message in the index; older messages carry an
    // old name or none. The name is therefore resolved to user names,
    // otherwise it would hit only the messages with exactly this name.
    const byName = await performSearch(deps, {
      user: user(["room-a"]),
      request: { q: "Namensprobe", authors: ["Pia Muster"] },
    });
    const byKey = await performSearch(deps, {
      user: user(["room-a"]),
      request: { q: "Namensprobe", authors: ["pia"] },
    });
    expect(byName.total).toBe(3);
    expect(byKey.total).toBe(3);
  });

  it("the people filter hits as many with display name and user name as the facet", async () => {
    // The mode is fixed, not taken from the setting of the instance: otherwise
    // the test would hang on whether UI_Use_Real_Name is on right now (measured 03.12.2026).
    const withNames = { ...deps, names: REAL_NAMES_ALWAYS };
    const base = await performSearch(withNames, { user: user(["room-a"]), request: { q: "Rechnung" } });
    // Dynamic from the facet: no name from the collection in the repo. The index
    // carries display name (u_name) and user name (u_username) separately.
    const person = base.facets.authors.find((facet) => facet.name !== undefined && facet.name !== facet.key);
    expect(person, "the facet names display name and user name differently").toBeDefined();
    const name = person?.name as string;
    const key = person?.key as string;
    const count = person?.count as number;
    expect(count).toBeGreaterThan(0);

    const byName = await performSearch(withNames, {
      user: user(["room-a"]),
      request: { q: "Rechnung", authors: [name] },
    });
    const byKey = await performSearch(deps, {
      user: user(["room-a"]),
      request: { q: "Rechnung", authors: [key] },
    });
    expect(byName.total).toBe(count);
    expect(byKey.total).toBe(count);
  });
});

describe.skipIf(!ready)("typo tolerance (K-046)", async () => {
  const searchClient = client as unknown as SearchClient;
  const auto = { client: searchClient, alias: index, config: { ...config, typoTolerance: "AUTO" } };
  const off = { client: searchClient, alias: index, config: { ...config, typoTolerance: "OFF" } };

  it("AUTO finds the typo: Rechung hits Rechnung (the case from the card)", async () => {
    const response = await performSearch(auto, { user: user(["room-a"]), request: { q: "Rechung" } });
    // Eight invoices from 2025 (created above) plus the message with the
    // typed word itself.
    expect(response.total).toBe(9);
  });

  it("the exact hit stands before the fuzzy one, the exact number stays beside it", async () => {
    const response = await performSearch(auto, { user: user(["room-a"]), request: { q: "Rechung" } });
    expect(response.hits[0]?.id).toBe("typo-exakt");
    expect(response.hits.length).toBe(9);
    expect(response.exactTotal).toBe(1);
  });

  it("OFF finds nothing additional", async () => {
    const response = await performSearch(off, { user: user(["room-a"]), request: { q: "Rechung" } });
    expect(response.total).toBe(1);
    expect(response.hits.map((hit) => hit.id)).toEqual(["typo-exakt"]);
  });

  it("a multi-word search keeps requiring all words", async () => {
    // Cold review: if the fuzzy clauses stood singly in the should list of the
    // group, one word sufficed and AND became OR.
    const response = await performSearch(auto, {
      user: user(["room-a"]),
      request: { q: "Urlaubsplanung Vertretung" },
    });
    expect(response.total).toBe(1);
    expect(response.hits.map((hit) => hit.id)).toEqual(["typo-conj-beides"]);
  });

  it("a fuzzy term pulls neither a foreign room nor a foreign person into the facet", async () => {
    const response = await performSearch(auto, { user: user(["room-a"]), request: { q: "Rechung" } });
    expect(response.hits.every((hit) => hit.rid === "room-a")).toBe(true);
    expect(response.facets.rooms.map((facet) => facet.key)).toEqual(["room-a"]);
    expect(response.facets.authors.every((facet) => facet.key === "mira" || facet.key === "tom")).toBe(true);
  });

  it("a room name is not searched fuzzily", async () => {
    // One character next to the room name must not pull in a foreign room
    // (error class #39927). The case can fail as soon as someone puts the
    // fuzziness on the room filters too.
    const response = await performSearch(auto, { user: user(["room-a"]), request: { q: "in:alfa" } });
    expect(response.total).toBe(0);
  });
});

describe.skipIf(!ready)("search syntax of the card K-058 against the index", async () => {
  const searchClient = client as unknown as SearchClient;
  const deps = { client: searchClient, alias: k058Index, config };

  it("from:me delivers the own messages, not those of a person called me", async () => {
    const own = await performSearch(deps, { user: user(["room-a"]), request: { q: "Selbstmarke from:me" } });
    expect(own.hits.map((hit) => hit.id)).toEqual(["selbstmarke"]);

    // Counter-check: the message of the person with the user name "me" stays
    // out, although the search line names the same word.
    const literal = await performSearch(deps, { user: user(["room-a"]), request: { q: "Fremdmarke from:me" } });
    expect(literal.total).toBe(0);
  });

  it("@me is the way out for a person who is really called me", async () => {
    const response = await performSearch(deps, { user: user(["room-a"]), request: { q: "Fremdmarke @me" } });
    expect(response.hits.map((hit) => hit.id)).toEqual(["fremdmarke"]);
  });

  it("is:pinned finds only pinned messages; a foreign room stays out", async () => {
    const pinned = await performSearch(deps, { user: user(["room-a"]), request: { q: "Klemmbrett is:pinned" } });
    expect(pinned.hits.map((hit) => hit.id)).toEqual(["klemmbrett-pin"]);

    // Without the filter both permitted messages stand there — the pinned
    // message in the foreign room does not count.
    const all = await performSearch(deps, { user: user(["room-a"]), request: { q: "Klemmbrett" } });
    expect(all.total).toBe(2);
  });

  it("on: takes the day of the person, not the day in UTC", async () => {
    // 23:30 local time on 01.11. belongs to it, 00:30 of the following day does not — both
    // still lie on 01.11. in UTC.
    const response = await performSearch(deps, {
      user: user(["room-a"]),
      request: { q: "Tagesmarke OR Nachtmarke OR Folgemarke on:2026-11-01", timeZone: "Europe/Berlin" },
    });
    expect(response.hits.map((hit) => hit.id).sort()).toEqual(["nachtmarke", "tagesmarke"]);
  });
});

describe.skipIf(!ready)("mentions and links of the card K-059 against the index", async () => {
  const searchClient = client as unknown as SearchClient;
  const deps = { client: searchClient, alias: k059Index, config };

  it("mentions:tom finds the message via the mentions field", async () => {
    const response = await performSearch(deps, { user: user(["room-a"]), request: { q: "Bitte mentions:tom" } });
    expect(response.hits.map((hit) => hit.id).sort()).toEqual(["erwaehnt-pia", "erwaehnt-tom"]);
  });

  it("a mere @tom in the text is NOT found by mentions:tom", async () => {
    // That is the difference to the text search and the core of the card: RC puts
    // mentions into the field, and a quote or code block with @tom is no
    // mention.
    const response = await performSearch(deps, { user: user(["room-a"]), request: { q: "prüfen mentions:tom" } });
    const ids = response.hits.map((hit) => hit.id);
    expect(ids).not.toContain("nur-text-tom");
    // Counter-check that the text of the message is found: without the filter
    // it stands in the list. Otherwise the case would only prove that the search word
    // occurs nowhere.
    const plain = await performSearch(deps, { user: user(["room-a"]), request: { q: "prüfen" } });
    expect(plain.hits.map((hit) => hit.id)).toContain("nur-text-tom");
  });

  it("mentions:me finds the message in which the requesting person is mentioned", async () => {
    const response = await performSearch(deps, { user: user(["room-a"]), request: { q: "freigeben mentions:me" } });
    expect(response.hits.map((hit) => hit.id)).toEqual(["erwaehnt-mich"]);
  });

  it("a mention in a room without permission does not appear", async () => {
    const withoutPermission = await performSearch(deps, { user: user(["room-a"]), request: { q: "mentions:tom" } });
    expect(withoutPermission.hits.every((hit) => hit.rid === "room-a")).toBe(true);

    // With permission for the second room it counts — so the filter itself is
    // not the cause of its absence.
    const withPermission = await performSearch(deps, { user: user(["room-a", "room-foreign"]), request: { q: "mentions:tom" } });
    expect(withPermission.hits.map((hit) => hit.id)).toContain("erwaehnt-fremd");
  });

  it("has:link finds only messages with an address", async () => {
    const response = await performSearch(deps, { user: user(["room-a"]), request: { q: "Protokoll has:link" } });
    expect(response.hits.map((hit) => hit.id).sort()).toEqual(["protokoll-beides", "protokoll-link"]);
  });

  it("a document from toIndexDoc is found via mentions: (chain transform → keyword)", async () => {
    // The transform delivers mention_usernames as a list; the mapping takes them
    // as keyword, `terms` hits a single member. If one of the three
    // stages broke, this case would find nothing.
    expect(k059ChainDoc.mention_usernames).toEqual(["frida", "kevin"]);
    const response = await performSearch(deps, { user: user(["room-a"]), request: { q: "Kette mentions:frida" } });
    expect(response.hits.map((hit) => hit.id)).toEqual(["kette-mentions"]);
    // The same index value, searched in the spelling of the account: keyword
    // compares exactly, so both sides write lower case (C1).
    const upper = await performSearch(deps, { user: user(["room-a"]), request: { q: "Kette mentions:Kevin" } });
    expect(upper.hits.map((hit) => hit.id)).toEqual(["kette-mentions"]);
    // And the message has no link — the neighbouring filter stays honest.
    const withLink = await performSearch(deps, { user: user(["room-a"]), request: { q: "Kette has:link" } });
    expect(withLink.total).toBe(0);
  });

  it("has:link and has:datei do not exclude each other", async () => {    const response = await performSearch(deps, { user: user(["room-a"]), request: { q: "Protokoll has:link has:datei" } });
    expect(response.hits.map((hit) => hit.id)).toEqual(["protokoll-beides"]);
    // And the attachment filter alone finds the same message.
    const onlyFile = await performSearch(deps, { user: user(["room-a"]), request: { q: "Protokoll has:datei" } });
    expect(onlyFile.hits.map((hit) => hit.id)).toEqual(["protokoll-beides"]);
  });
});
