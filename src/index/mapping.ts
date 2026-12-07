// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Index definition and index creation.
 *
 * The definition comes from `opensearch/analyzers/de.json` and
 * `opensearch/mapping.messages.json` — the same files the analyzer test from
 * phase 0 runs against. An index always carries a version number; it is
 * addressed exclusively through the alias (src/index/alias.ts).
 */

import { Client as OpenSearchClient } from "@opensearch-project/opensearch";
import { readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isLangProfile, LANG_PROFILES, type LangProfile } from "./language.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * The unpacked word list of the German chain (NOTICE). Only the `de` profile
 * decompounds; every other profile needs no resource at all.
 */
export const resourceDir = join(root, "opensearch", "resources", "de");

export interface IndexDefinition {
  settings: Record<string, unknown>;
  mappings: Record<string, unknown>;
}

export type { LangProfile } from "./language.ts";
export { LANG_PROFILES, isLangProfile } from "./language.ts";

/**
 * Analyzer slots in `opensearch/mapping.messages.json`. The field structure is
 * the same for every language; only the names of the three language analyzers
 * carry the profile, so an index names the language it was built with.
 */
const ANALYZER_SLOTS: ReadonlyMap<string, string> = new Map([
  ["$lang", ""],
  ["$lang_exact", "_exact"],
  ["$lang_prefix", "_prefix"],
]);

/** Replaces the analyzer slots in a parsed definition; other strings stay. */
function withProfile(node: unknown, profile: LangProfile): unknown {
  if (typeof node === "string") {
    const suffix = ANALYZER_SLOTS.get(node);
    return suffix === undefined ? node : `${profile}${suffix}`;
  }
  if (Array.isArray(node)) return node.map((entry) => withProfile(entry, profile));
  if (node !== null && typeof node === "object") {
    return Object.fromEntries(
      Object.entries(node as Record<string, unknown>).map(([key, value]) => [key, withProfile(value, profile)]),
    );
  }
  return node;
}

/** True when a field carries a language analyzer, whatever the profile. */
function isLangAnalyzer(analyzer: string | undefined): boolean {
  return analyzer !== undefined && isLangProfile(analyzer);
}

/** Checks whether the analyzer resources are present (see NOTICE). */
export async function resourcesPresent(profile: LangProfile, dir = resourceDir): Promise<boolean> {
  if (profile !== "de") return true;
  try {
    await stat(join(dir, "de_DE.words"));
  } catch {
    return false;
  }
  return true;
}

export async function loadIndexDefinition(profile: LangProfile): Promise<IndexDefinition> {
  // The profile decides a filename, and the type is erased at runtime: a cast
  // or a new caller must not reach a path outside opensearch/analyzers/.
  if (!isLangProfile(profile)) {
    throw new Error(
      `analyzer profile "${String(profile)}" is not prepared; available: ${LANG_PROFILES.join(", ")}`,
    );
  }
  const [analyzer, mapping] = await Promise.all([
    readFile(join(root, "opensearch", "analyzers", `${profile}.json`), "utf8"),
    readFile(join(root, "opensearch", "mapping.messages.json"), "utf8"),
  ]);
  const analyzerJson = JSON.parse(analyzer) as { settings: Record<string, unknown> };
  return {
    settings: analyzerJson.settings,
    mappings: withProfile(JSON.parse(mapping), profile) as Record<string, unknown>,
  };
}

/**
 * The version number sits in the index name. The value may consist of digits
 * only: it ends up in an index name, and OpenSearch evaluates commas and
 * wildcards in names — "3,fremder-index" would reach foreign indices.
 */
export function indexNameFor(alias: string, version: number): string {
  // The alias ends up in index names and in wildcard queries; commas and
  // wildcards would reach foreign indices.
  if (!/^[a-z0-9][a-z0-9-]*$/.test(alias)) {
    throw new Error(`Alias "${alias}" contains forbidden characters (allowed: a-z, 0-9, -).`);
  }
  if (!Number.isInteger(version) || version < 1) {
    throw new Error(`Index version must be a whole number >= 1, was: ${version}`);
  }
  return `${alias}-v${version}`;
}

export async function indexExists(client: OpenSearchClient, index: string): Promise<boolean> {
  try {
    await client.indices.get({ index });
    return true;
  } catch (error) {
    const status = (error as { meta?: { statusCode?: number } }).meta?.statusCode;
    if (status === 404) return false;
    // Only "does not exist" is a no. A timeout or a red cluster must not look
    // as if the name were free — otherwise a run overwrites an existing index
    // because it could not see its existence.
    throw error;
  }
}

/**
 * Next version number for the alias: the highest existing one plus one.
 *
 * Deliberately not "the first free number": versions are a temporal sequence.
 * If a deleted v1 is reassigned while v2 serves the alias, logs and responses
 * are no longer unambiguous — and a run that fills a gap looks like a step
 * backwards.
 */
export async function nextIndexVersion(client: OpenSearchClient, alias: string, from = 1): Promise<number> {
  indexNameFor(alias, from); // validates the alias
  const pattern = new RegExp(`^${alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-v(\\d+)$`);
  let names: string[] = [];
  try {
    const response = await client.indices.get({ index: `${alias}-v*` });
    names = Object.keys(response.body as Record<string, unknown>);
  } catch (error) {
    const status = (error as { meta?: { statusCode?: number } }).meta?.statusCode;
    if (status !== 404) throw error;
  }
  const versions = names
    .map((name) => pattern.exec(name)?.[1])
    .filter((value): value is string => value !== undefined)
    .map(Number);
  const highest = versions.length > 0 ? Math.max(...versions) : 0;
  return Math.max(from, highest + 1);
}

/**
 * Does the index carry the fields for file contents with a language analyzer?
 * The profile decides the name, so every profile counts.
 *
 * An index created before this change gets the fields dynamically on the first
 * write and therefore without stem form and decomposition. The content would
 * then be findable only literally, without anyone noticing — which is why the
 * indexer asks for it at startup.
 */
export async function contentFieldsMapped(client: OpenSearchClient, index: string): Promise<boolean> {
  try {
    const response = await client.indices.getMapping({ index });
    const body = response.body as Record<string, { mappings?: { properties?: Record<string, { analyzer?: string }> } }>;
    const properties = Object.values(body)[0]?.mappings?.properties;
    return isLangAnalyzer(properties?.file_text?.analyzer) && isLangAnalyzer(properties?.file_text_preview?.analyzer);
  } catch {
    return false;
  }
}

/**
 * Does the index carry the fields for room topic and description with a
 * language analyzer? `undefined` means: could not be determined. The name
 * follows the configured language, so any profile counts.
 *
 * An index created before this change gets the fields dynamically on the first
 * write and therefore without stem form and decomposition. A word from the
 * topic would then be findable only literally — which is why the indexer asks
 * for it at startup. A read error (network, permissions) is no statement about
 * the fields and must not trigger the "rebuild needed" message.
 */
export async function roomFieldsMapped(client: OpenSearchClient, index: string): Promise<boolean | undefined> {
  try {
    const response = await client.indices.getMapping({ index });
    const body = response.body as Record<string, { mappings?: { properties?: Record<string, { analyzer?: string }> } }>;
    const properties = Object.values(body)[0]?.mappings?.properties;
    return isLangAnalyzer(properties?.room_topic?.analyzer) && isLangAnalyzer(properties?.room_description?.analyzer);
  } catch {
    return undefined;
  }
}

/**
 * The profile an index was built with (K-096), read from the analyzer name in
 * its own mapping. `undefined` means the mapping carries no language analyzer;
 * a mapping that cannot be read **throws** — an unreadable mapping says nothing
 * about the language, and the caller must be able to tell the two apart.
 */
export async function indexLanguage(
  client: OpenSearchClient,
  index: string,
): Promise<LangProfile | undefined> {
  const response = await client.indices.getMapping({ index });
  const body = response.body as Record<string, { mappings?: { properties?: Record<string, { analyzer?: string }> } }>;
  const analyzer = Object.values(body)[0]?.mappings?.properties?.msg?.analyzer;
  return analyzer !== undefined && isLangProfile(analyzer) ? analyzer : undefined;
}

/**
 * Does the index carry `mention_usernames` as keyword? `undefined` means: could
 * not be determined.
 *
 * If the field is missing in an old index, OpenSearch creates it dynamically on
 * the first write: a string becomes `text` with `.keyword` there, and a `terms`
 * query on `mention_usernames` then hits only by chance (case, word
 * decomposition). That is why the indexer asks for it at startup, as with the
 * content and room fields.
 */
export async function mentionFieldsMapped(client: OpenSearchClient, index: string): Promise<boolean | undefined> {
  try {
    const response = await client.indices.getMapping({ index });
    const body = response.body as Record<string, { mappings?: { properties?: Record<string, { type?: string }> } }>;
    const properties = Object.values(body)[0]?.mappings?.properties;
    return properties?.mention_usernames?.type === "keyword" && properties?.mention_ids?.type === "keyword";
  } catch {
    return undefined;
  }
}

/**
 * Does the index carry the field for code strings? `undefined` means: could not
 * be determined.
 *
 * If it is missing in an old index, OpenSearch creates it dynamically on the
 * first write — without its own analyzer, and the string falls apart into `php`
 * there again. `<?php` then matches not at all instead of thousands (measured on
 * the node: 0 instead of 21), and nobody notices that as an error, because an
 * empty hit list looks plausible. The reindex is the operator's job; the indexer
 * only reminds them of it.
 */
export async function codeTokenFieldsMapped(client: OpenSearchClient, index: string): Promise<boolean | undefined> {
  try {
    const response = await client.indices.getMapping({ index });
    const body = response.body as Record<
      string,
      { mappings?: { properties?: Record<string, { type?: string; analyzer?: string }> } }
    >;
    // All three fields ride on the same reindex; if one is missing, the index
    // is old. An alias can cover several indices — then EVERY one of them must
    // carry the fields, otherwise part of the corpus stays unfindable.
    const mapped = (entry: { mappings?: { properties?: Record<string, { type?: string; analyzer?: string }> } }) => {
      const fields = entry.mappings?.properties;
      return (
        fields?.code_tokens?.analyzer === "code_token" &&
        fields?.file_code_tokens?.analyzer === "code_token" &&
        fields?.file_type?.type === "keyword"
      );
    };
    const entries = Object.values(body) as Array<Parameters<typeof mapped>[0]>;
    // An empty response is no statement about the fields.
    if (entries.length === 0) return undefined;
    return entries.every((entry) => mapped(entry));
  } catch {
    return undefined;
  }
}

/**
 * Does the index carry `file_id` as keyword? `undefined` means: could not be
 * determined.
 *
 * If the field is missing in an old index, OpenSearch creates it dynamically on
 * the first write — as `text` with `.keyword`. The preview would work on that
 * too (it reads the value from `_source`, which delivers independently of the
 * mapping); the reindex is needed anyway so that the corpus carries one shape
 * and a later filter on the field is reliable. The indexer reminds the operator
 * of it, as with the fields above.
 */
export async function fileIdFieldMapped(client: OpenSearchClient, index: string): Promise<boolean | undefined> {
  try {
    const response = await client.indices.getMapping({ index });
    const body = response.body as Record<string, { mappings?: { properties?: Record<string, { type?: string }> } }>;
    const entries = Object.values(body);
    // An empty response is no statement about the field.
    if (entries.length === 0) return undefined;
    // An alias can cover several indices — then EVERY one of them must carry the
    // field.
    return entries.every((entry) => entry.mappings?.properties?.file_id?.type === "keyword");
  } catch {
    return undefined;
  }
}

export interface CreateIndexOptions {
  alias: string;
  version: number;
  /** The analyzer profile; it becomes the name of the language analyzers. */
  lang: LangProfile;
  client: OpenSearchClient;
}

/**
 * Creates `rcsearch-messages-v<N>` with the mapping from phase 0. Throws when
 * the name is already taken: an accidental overwrite of a running index would be
 * a data loss nobody notices.
 */
export async function createIndex({ client, alias, version, lang }: CreateIndexOptions): Promise<string> {
  const index = indexNameFor(alias, version);
  if (await indexExists(client, index)) {
    throw new Error(`Index ${index} already exists: choose the next free version (nextIndexVersion).`);
  }
  const definition = await loadIndexDefinition(lang);
  await client.indices.create({ index, body: definition });
  return index;
}
