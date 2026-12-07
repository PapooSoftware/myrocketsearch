// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Checks the German analyzer profile against a running OpenSearch
 * (task 0.2, step 1 of the plan).
 *
 * What is checked is the analyzer the mapping actually uses (`de`, see
 * opensearch/mapping.messages.json), plus `de_compound` for the
 * decomposition without stemming. Without a container or without the generated
 * language resources the tests are reported as skipped — not as
 * passed; a silent success would be worthless.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@opensearch-project/opensearch";
import { openSearchUrl } from "../lib/config.ts";
import { loadIndexDefinition, resourcesPresent } from "../src/index/mapping.ts";

const indexName = `mrs-analyzer-test-${process.pid}`;
const client = new Client({ node: openSearchUrl });

async function reachable(): Promise<boolean> {
  if (!(await resourcesPresent("de"))) {
    console.warn("Analyzer tests skipped: language resources are missing (npm run analyzer:resources).");
    return false;
  }
  try {
    await client.cluster.health({ wait_for_status: "yellow", timeout: "5s" });
    return true;
  } catch {
    console.warn(`Analyzer tests skipped: no OpenSearch at ${openSearchUrl}.`);
    return false;
  }
}

const ready = await reachable();

async function analyze(analyzer: string, text: string): Promise<string[]> {
  const response = await client.indices.analyze({ index: indexName, body: { analyzer, text } });
  return (response.body as { tokens: Array<{ token: string }> }).tokens.map((t) => t.token);
}

beforeAll(async () => {
  if (!ready) return;
  await client.indices.delete({ index: indexName }, { ignore: [404] });
  await client.indices.create({ index: indexName, body: await loadIndexDefinition("de") });
});

afterAll(async () => {
  if (ready) await client.indices.delete({ index: indexName }, { ignore: [404] });
  await client.close();
});

describe.skipIf(!ready)("German analyzer profile", () => {
  it("splits Kampagnenkontrolle into both word parts (the mapping's analyzer)", async () => { // lang-de
    const tokens = await analyze("de", "Kampagnenkontrolle"); // lang-de
    // The light stemmer runs after the decomposition, which is why the parts
    // carry their stem form: kampagn, kontroll.
    expect(tokens).toContain("kampagn");
    expect(tokens).toContain("kontroll");
  });

  it("splits Kampagnenkontrolle without stemming into kampagne and kontrolle", async () => { // lang-de
    const tokens = await analyze("de_compound", "Kampagnenkontrolle"); // lang-de
    expect(tokens).toContain("kampagne");
    expect(tokens).toContain("kontrolle");
  });

  it("maps Kündigung and Kuendigung to the same token", async () => { // lang-de
    const umlaut = await analyze("de", "Kündigung"); // lang-de
    const ascii = await analyze("de", "Kuendigung"); // lang-de
    expect(umlaut).toEqual(ascii);
    expect(umlaut).toContain("kundigung");
  });

  it("maps Rechnungen and Rechnung to the same token", async () => { // lang-de
    const plural = await analyze("de", "Rechnungen"); // lang-de
    const singular = await analyze("de", "Rechnung"); // lang-de
    expect(plural).toEqual(singular);
  });

  it("produces no decomposition leftovers from short words", async () => {
    // Before min_subword_size was raised this was different: "Kontrollen" carried
    // the tokens troll/roll, "Vertragspartner" carried ertrag, because the dictionary // lang-de
    // holds the inflected forms "trollen"/"rollen"/"ertragen" and the stemmer // lang-de
    // shortens them to the short forms. That is why the threshold only takes effect at 8.
    const kontrollen = await analyze("de", "Kontrollen"); // lang-de
    expect(kontrollen).not.toContain("troll");
    expect(kontrollen).not.toContain("roll");
    expect(await analyze("de", "Kontrolle")).not.toContain("troll"); // lang-de
    expect(await analyze("de", "Vertragspartner")).not.toContain("ertrag"); // lang-de
    expect(await analyze("de", "Passwörter")).not.toContain("wort"); // lang-de
  });

  it("returns a decomposition without stemming for the exact subfield", async () => {
    expect(await analyze("de_exact", "Kampagnen-Kontrolle")).toEqual(["kampagnen", "kontrolle"]); // lang-de
  });
});
