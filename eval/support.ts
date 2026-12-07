// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Shared building blocks of the measurement runs: read the question set, compute
 * a percentile, check relevance, store results. Results contain message IDs and
 * therefore do not belong in the repository; they land under .yesmem/tmp/ (see
 * .gitignore) and are written with mode 0600.
 */

import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const resultDir = join(root, ".yesmem", "tmp");

export interface EvalQuery {
  id: string;
  query: string;
  expected_ids?: string[];
}

export interface QuerySet {
  provisional: boolean;
  queries: EvalQuery[];
}

export async function loadQueries(): Promise<QuerySet> {
  const text = await readFile(join(root, "eval", "queries.yaml"), "utf8");
  const parsed = parse(text) as QuerySet;
  return { provisional: parsed.provisional !== false, queries: parsed.queries };
}

/** Nearest percentile by the usual order statistic. */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] as number;
}

export async function writeResult(name: string, data: unknown): Promise<string> {
  await mkdir(resultDir, { recursive: true });
  const path = join(resultDir, name);
  await writeFile(path, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  // mode only takes effect on creation; existing files otherwise stay at 0664.
  await chmod(path, 0o600);
  return path;
}

export async function readResult<T>(name: string): Promise<T> {
  return JSON.parse(await readFile(join(resultDir, name), "utf8")) as T;
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Normal forms for the umlaut-tolerant comparison: the unchanged form and the
 * spelling with ae/oe/ue/ss. Deliberately NO form with a/o/u instead of the umlaut: // lang-de
 * it merges different words ("Bär" with "Bar", "schön" with "schon") // lang-de
 * and would make precision better than it is. The two remaining forms // lang-de
 * cover both directions, because the document "Kündigung" and the query // lang-de
 * "Kuendigung" (and the reverse) meet through the ae form. // lang-de
 */
export function normalizeVariants(text: string): string[] {
  const lower = text.toLowerCase();
  const expanded = lower
    .replace(/ä/g, "ae") // lang-de
    .replace(/ö/g, "oe") // lang-de
    .replace(/ü/g, "ue") // lang-de
    .replace(/ß/g, "ss"); // lang-de
  return [...new Set([lower, expanded])];
}

/**
 * Does the text contain the search word as a complete word — regardless of case,
 * of the umlaut spelling (ä/ae, ß/ss) and of the // lang-de
 * usual German inflection endings? With several words all of them have to
 * occur.
 *
 * That is the relevance definition for precision: tolerant of
 * spelling and inflection, but not of compounds. Without the
 * inflection tolerance "Kündigungen" would not count as a hit for "Kündigung", // lang-de
 * although it is the same term; without the word boundary "Ankündigung" would count as // lang-de
 * a hit for "Kündigung", although it is a different word. // lang-de
 */
export function matchesWordBoundary(text: string, query: string): boolean {
  const words = query.split(/\s+/).filter(Boolean);
  if (words.length === 0) return false;
  const textForms = normalizeVariants(text);
  // Endings that are appended in German without changing the meaning
  // (plural, case): Kündigung → Kündigungen, Rechnung → Rechnungen. // lang-de
  const suffixes = "(?:e|en|er|em|es|n|s|nen)?";
  // The underscore belongs to the word boundary: the tokenizer keeps "lookup_kunde" as
  // one token, so the relevance check may not see a standalone "kunde"
  // there. Otherwise the measurement counts hits as expected that the analyzer
  // correctly does not find.
  return words.every((word) => {
    const patterns = normalizeVariants(word)
      .map(escapeRegExp)
      .map((form) => new RegExp(`(^|[^\\p{L}\\p{N}_])${form}${suffixes}([^\\p{L}\\p{N}_]|$)`, "u"));
    return textForms.some((form) => patterns.some((pattern) => pattern.test(form)));
  });
}

/**
 * The search query used to measure OpenSearch against the ground truth.
 * Deliberately in one place: the measurement (run-opensearch) and the coverage
 * check (run-coverage) have to ask the same query, otherwise the report compares
 * two different things.
 *
 * msg.exact carries precision (whole word, lowercased only), msg the
 * recall (inflection, compounds, umlaut spelling). With an equal weight
 * decomposed word parts outvote the searched word: "Passwort" found every // lang-de
 * message with "Wort". The weighting 4:1:0,5 also appears in the measurement report. // lang-de
 */
export function messageQuery(text: string) {
  return {
    bool: {
      should: [
        { match: { "msg.exact": { query: text, operator: "and" as const, boost: 4 } } },
        { match: { msg: { query: text, operator: "and" as const, boost: 1 } } },
        { match: { att_text: { query: text, operator: "and" as const, boost: 0.5 } } },
        // File names belong in the index per plan section 5; without this
        // clause a message that carries the word only in the file name would
        // not be findable.
        { match: { file_names: { query: text, operator: "and" as const, boost: 0.5 } } },
      ],
      minimum_should_match: 1,
    },
  };
}
