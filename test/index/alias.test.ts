// SPDX-License-Identifier: AGPL-3.0-only

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { aliasHolders, swapAlias } from "../../src/index/alias.ts";
import { LANG_PROFILES } from "../../src/index/language.ts";
import { createIndex, indexNameFor } from "../../src/index/mapping.ts";
import { createTrackedIndex, dropIndices, openSearchClient, openSearchReady, uniqueName } from "../support/integration.ts";

const client = openSearchClient();
const ready = await openSearchReady(client);
const alias = uniqueName("rcsearch-it-alias");
const created: string[] = [];

beforeAll(async () => {
  // Nothing to prepare: the alias name is unique per run.
});

afterAll(async () => {
  if (!ready) return;
  // Delete concrete index names only — deleting through an alias name is
  // rejected by OpenSearch ("matches an alias"), and the alias entries vanish
  // together with their indices.
  await dropIndices(client, created);
  await client.close();
});

describe.skipIf(!ready)("Index management against OpenSearch", () => {
  it("createIndex sets up msg.lang, msg.exact and msg.prefix", async () => {
    const index = await createTrackedIndex(client, created, { alias, version: 1, lang: "de" });

    const mapping = (await client.indices.getMapping({ index })).body as Record<
      string,
      { mappings: { properties: Record<string, { analyzer?: string; fields?: Record<string, unknown> }> } }
    >;
    const msg = Object.values(mapping)[0]?.mappings.properties.msg;
    expect(msg?.analyzer).toBe("de");
    expect(Object.keys(msg?.fields ?? {})).toEqual(expect.arrayContaining(["exact", "prefix"]));
    // The analyzer chain itself comes from opensearch/analyzers/de.json; all we
    // need here is that the field uses it.
    expect(index).toBe(indexNameFor(alias, 1));
  });

  it("createIndex refuses a taken name instead of overwriting it", async () => {
    await expect(createIndex({ client, alias, version: 1, lang: "de" })).rejects.toThrow(/already exists/);
  });

  it("swapAlias removes the old index from the alias atomically", async () => {
    const second = await createTrackedIndex(client, created, { alias, version: 2, lang: "de" });

    await swapAlias(client, alias, indexNameFor(alias, 1));
    expect(await aliasHolders(client, alias)).toEqual([indexNameFor(alias, 1)]);

    await swapAlias(client, alias, second);
    expect(await aliasHolders(client, alias)).toEqual([second]);

    // The previous index stays in place: cleanup happens only once the new
    // state has been checked (plan section 5, rebuild without interruption).
    await expect(client.indices.get({ index: indexNameFor(alias, 1) })).resolves.toBeDefined();
  });

  it("swapAlias to a missing index throws and leaves the alias untouched", async () => {
    const before = await aliasHolders(client, alias);
    await expect(swapAlias(client, alias, indexNameFor(alias, 9))).rejects.toThrow(/does not exist/);
    expect(await aliasHolders(client, alias)).toEqual(before);
  });

  it("nextIndexVersion keeps counting taken names upward", async () => {
    const { nextIndexVersion } = await import("../../src/index/mapping.ts");
    expect(await nextIndexVersion(client, alias)).toBe(3);
  });

  it("nextIndexVersion does not fill a gap below the highest version", async () => {
    // Versions are a time sequence. A freshly taken v1 while v4 exists makes
    // logs and replies ambiguous.
    const { nextIndexVersion } = await import("../../src/index/mapping.ts");
    const fourth = await createTrackedIndex(client, created, { alias, version: 4, lang: "de" });
    expect(await nextIndexVersion(client, alias)).toBe(5);
  });

  it("createIndex names the language profile in the index analyzer (K-096)", async () => {
    // The index carries its language in the name of its analyzers; the self
    // check reads from there which profile it was built with. Every profile is
    // created: a broken en.json or neutral.json would otherwise only show up
    // in operation. The versions sit above the others so that the counting
    // above stays untouched.
    let version = 6;
    for (const profile of LANG_PROFILES) {
      const index = await createTrackedIndex(client, created, { alias, version, lang: profile });
      version += 1;
      const mapping = (await client.indices.getMapping({ index })).body as Record<
        string,
        { mappings: { properties: Record<string, { analyzer?: string }> } }
      >;
      expect(Object.values(mapping)[0]?.mappings.properties.msg?.analyzer, profile).toBe(profile);
    }
  });

  it("an alias with forbidden characters is rejected", async () => {
    const { indexNameFor } = await import("../../src/index/mapping.ts");
    // OpenSearch reads comma and asterisk in index names as a selection.
    expect(() => indexNameFor("a,b", 1)).toThrow(/forbidden characters/);
    expect(() => indexNameFor("rc*", 1)).toThrow(/forbidden characters/);
  });
});
