// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Selection of the analyzer profile (K-096) and the definition that follows it.
 *
 * The profile is the one analogue of the index language: one index serves the
 * whole installation, so the language is a property of the installation and not
 * of a person. `de` keeps the chain built for the evaluation (decompounding,
 * German stemming, word list); `en` stems English and needs no word list; every
 * other language code falls back to a neutral chain (standard tokenizer,
 * lowercase, ASCII folding) instead of pretending to understand the language.
 */

import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@opensearch-project/opensearch";
import { describe, expect, it } from "vitest";
import { LANG_PROFILES, isLangProfile, type LangProfile, resolveIndexLanguage } from "../../src/index/language.ts";
import { indexLanguage, loadIndexDefinition, resourcesPresent } from "../../src/index/mapping.ts";

describe("resolveIndexLanguage (K-096)", () => {
  it("falls back to en when nothing is configured", () => {
    expect(resolveIndexLanguage("")).toBe("en");
    expect(resolveIndexLanguage("   ")).toBe("en");
  });

  it("maps de and en, including a region or a different spelling", () => {
    expect(resolveIndexLanguage("de")).toBe("de");
    expect(resolveIndexLanguage("en")).toBe("en");
    expect(resolveIndexLanguage("DE")).toBe("de");
    expect(resolveIndexLanguage("en-US")).toBe("en");
    expect(resolveIndexLanguage(" de-AT ")).toBe("de");
  });

  it("maps every other language code to the neutral profile", () => {
    expect(resolveIndexLanguage("fr")).toBe("neutral");
    expect(resolveIndexLanguage("es-419")).toBe("neutral");
  });

  it("accepts the profile name itself", () => {
    expect(resolveIndexLanguage("neutral")).toBe("neutral");
  });

  it("rejects a value that is not a language code", () => {
    // A typo must stop the start instead of silently indexing with a chain
    // nobody chose.
    expect(() => resolveIndexLanguage("xx!")).toThrow(/RCSEARCH_INDEX_LANGUAGE/);
    expect(() => resolveIndexLanguage("deutsch")).toThrow(/de, en, neutral/);
    expect(() => resolveIndexLanguage("d")).toThrow(/RCSEARCH_INDEX_LANGUAGE/);
  });
});

describe("isLangProfile", () => {
  it("knows exactly the three prepared profiles", () => {
    expect(LANG_PROFILES).toEqual(["de", "en", "neutral"]);
    expect(isLangProfile("en")).toBe(true);
    expect(isLangProfile("fr")).toBe(false);
  });
});

describe("loadIndexDefinition (K-096)", () => {
  it("keeps the German chain under today's analyzer names", async () => {
    const definition = await loadIndexDefinition("de");
    const properties = (definition.mappings as { properties: Record<string, any> }).properties;
    expect(properties.msg.analyzer).toBe("de");
    expect(properties.msg.fields.exact.analyzer).toBe("de_exact");
    expect(properties.msg.fields.prefix.analyzer).toBe("de_prefix");
    expect(properties.file_names.analyzer).toBe("de");
    expect(properties.room_topic.analyzer).toBe("de");
    expect(properties.code_tokens.analyzer).toBe("code_token");
  });

  it("names the English analyzers in an English index", async () => {
    const definition = await loadIndexDefinition("en");
    const properties = (definition.mappings as { properties: Record<string, any> }).properties;
    expect(properties.msg.analyzer).toBe("en");
    expect(properties.msg.fields.exact.analyzer).toBe("en_exact");
    expect(properties.msg.fields.prefix.analyzer).toBe("en_prefix");
    expect(definition.settings.analysis).toHaveProperty("analyzer.en");
  });

  it("leaves no placeholder in any profile", async () => {
    for (const profile of LANG_PROFILES) {
      const definition = await loadIndexDefinition(profile);
      expect(JSON.stringify(definition)).not.toContain("$lang");
    }
  });

  it("refuses a profile that is not prepared before it builds a path", async () => {
    // The type is erased at runtime; a cast or a new caller must not make the
    // definition read a file outside opensearch/analyzers/.
    await expect(loadIndexDefinition("../../package" as LangProfile)).rejects.toThrow(/not prepared/);
  });

  it("keeps the German definition identical to the one before K-096", async () => {
    // The card promises that a German installation needs no rebuild. That holds
    // only while the substituted definition equals the file from before the
    // change, so the file is kept as a fixture and compared byte for byte.
    const before = JSON.parse(
      readFileSync(join(new URL("../..", import.meta.url).pathname, "test/index/fixtures/mapping.messages.before-k096.json"), "utf8"),
    ) as unknown;
    const definition = await loadIndexDefinition("de");
    expect(JSON.stringify(definition.mappings)).toBe(JSON.stringify(before));
  });
});

describe("resourcesPresent (K-096)", () => {
  it("needs no word list outside the German profile", async () => {
    const empty = await mkdtemp(join(tmpdir(), "mrs-words-"));
    expect(await resourcesPresent("en", empty)).toBe(true);
    expect(await resourcesPresent("neutral", empty)).toBe(true);
  });

  it("reports a missing German word list", async () => {
    const empty = await mkdtemp(join(tmpdir(), "mrs-words-"));
    expect(await resourcesPresent("de", empty)).toBe(false);
  });

  it("reports a present German word list", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mrs-words-"));
    await mkdir(join(dir, "nested"), { recursive: true });
    await writeFile(join(dir, "de_DE.words"), "Kampagne\n");
    expect(await resourcesPresent("de", dir)).toBe(true);
  });
});

describe("indexLanguage (K-096)", () => {
  /** Only the one call the check needs; the rest stays empty. */
  function clientWith(mapping: unknown): Client {
    return { indices: { getMapping: async () => ({ body: mapping }) } } as unknown as Client;
  }

  it("reads the built profile from the index itself", async () => {
    const client = clientWith({ "rcsearch-messages-v3": { mappings: { properties: { msg: { analyzer: "en" } } } } });
    expect(await indexLanguage(client, "rcsearch-messages-v3")).toBe("en");
  });

  it("says unknown for an index with a foreign analyzer", async () => {
    const client = clientWith({ "rcsearch-messages-v3": { mappings: { properties: { msg: { analyzer: "custom" } } } } });
    expect(await indexLanguage(client, "rcsearch-messages-v3")).toBeUndefined();
  });

  it("throws when the mapping cannot be read, so the caller can tell the causes apart", async () => {
    // An unreadable mapping says nothing about the language; the doctor shows a
    // different hint for "could not read" than for "no language analyzer".
    const client = {
      indices: {
        getMapping: async () => {
          throw new Error("timeout");
        },
      },
    } as unknown as Client;
    await expect(indexLanguage(client, "rcsearch-messages-v3")).rejects.toThrow(/timeout/);
  });
});
