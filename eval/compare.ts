// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Sets the runs against each other per query.
 *
 * The leading measure is precision@10: the share of the first ten hits that
 * contain the search word as a whole word (umlaut-tolerant, see
 * matchesWordBoundary). Recall@10 against the substring basis is no use as a
 * leading measure, because with thousands of expected hits and ten places every
 * search path reaches the same maximum.
 *
 * In addition: hit counts for three query variants, to show how far the compound
 * decomposition inflates the result set.
 *
 *   node eval/compare.ts
 */

import { Client } from "@opensearch-project/opensearch";
import { MongoClient } from "mongodb";
import { indexAlias, mongoDb, mongoUrl, openSearchUrl } from "../lib/config.ts";
import { matchesWordBoundary, messageQuery, readResult } from "./support.ts";

interface Outcome {
  expected: string[];
  retrieved: string[];
}

interface BaselineFile {
  outcomes: { regex: Record<string, Outcome>; text: Record<string, Outcome> };
  counts: Array<{ id: string; query: string; regexTotal: number; textTotal: number }>;
}

interface OpenSearchFile {
  outcome: Record<string, Outcome>;
  latency: { measurements: number; medianMs: number; p95Ms: number; maxMs: number };
  recallAt10: number;
  recallAtLimit: number;
  textRecallAt10: number;
  regexRecallAt10: number;
}

const baseline = await readResult<BaselineFile>("baseline.json");
const openSearch = await readResult<OpenSearchFile>("opensearch.json");

const mongo = new MongoClient(mongoUrl);
const os = new Client({ node: openSearchUrl });
await mongo.connect();
const db = mongo.db(mongoDb);

/** Scores the first ten hits of a list against the relevance definition. */
async function precisionAt10(ids: string[], query: string): Promise<number> {
  const top = ids.slice(0, 10);
  if (top.length === 0) return 0;
  // Check msg and att_text: the query searches both, otherwise the measure would
  // penalise deliberate hits from attachments.
  const docs = await db
    .collection<{ _id: string; msg?: string; att_text?: string; file_names?: string }>("rocketchat_message")
    .find({ _id: { $in: top } }, { projection: { _id: 1, msg: 1, att_text: 1, file_names: 1 } })
    .toArray();
  const texts = new Map(docs.map((doc) => [doc._id, `${doc.msg ?? ""} ${doc.att_text ?? ""} ${doc.file_names ?? ""}`]));
  const relevant = top.filter((id) => matchesWordBoundary(texts.get(id) ?? "", query)).length;
  return relevant / top.length;
}

const rows: Array<{
  id: string;
  query: string;
  gt: number;
  textPrecision: number;
  osPrecision: number;
}> = [];

for (const count of baseline.counts) {
  const gt = baseline.outcomes.regex[count.id]?.expected ?? [];
  const textIds = baseline.outcomes.text[count.id]?.retrieved ?? [];
  const osOutcome = openSearch.outcome[count.id];
  if (!osOutcome) throw new Error(`query ${count.id} is missing from the OpenSearch run — please measure again.`);
  const osIds = osOutcome.retrieved;

  const [textPrecision, osPrecision] = await Promise.all([
    precisionAt10(textIds, count.query),
    precisionAt10(osIds, count.query),
  ]);

  rows.push({ id: count.id, query: count.query, gt: gt.length, textPrecision, osPrecision });
}

console.log("precision@10 — share of the first ten hits that contain the search word as a whole word");
console.log("id   query                      GT    $text   OpenSearch");
for (const row of rows) {
  console.log(
    `${row.id}  ${row.query.padEnd(22)} ${String(row.gt).padStart(6)}  ${row.textPrecision.toFixed(2).padStart(6)}  ${row.osPrecision.toFixed(2).padStart(10)}`,
  );
}

const mean = (values: number[]): number => values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);
console.log("");
console.log(`mean precision@10: $text ${mean(rows.map((r) => r.textPrecision)).toFixed(3)}, OpenSearch ${mean(rows.map((r) => r.osPrecision)).toFixed(3)}`);
console.log(
  `recall@10 against the substring set: OpenSearch ${openSearch.recallAt10.toFixed(4)}, $text ${openSearch.textRecallAt10.toFixed(4)}, substring basis ${openSearch.regexRecallAt10.toFixed(4)}`,
);
console.log(`recall@200 against the whole corpus: OpenSearch ${openSearch.recallAtLimit.toFixed(4)}`);
console.log(
  `latency: p50 ${openSearch.latency.medianMs.toFixed(1)} ms, p95 ${openSearch.latency.p95Ms.toFixed(1)} ms, max ${openSearch.latency.maxMs.toFixed(1)} ms over ${openSearch.latency.measurements} queries`,
);

// Hit counts per query variant: shows how far the decomposition inflates the set
// when several words are asked for or a compound is decomposed.
console.log("");
console.log("hit counts per query variant (compound precision)");
console.log("query                  msg.exact only  msg AND all parts    combined (measured)");
for (const probe of ["Kampagnenkontrolle", "Rechnung Vertrag", "Passwort"]) { // lang-de
  const exact = await os.count({
    index: indexAlias,
    body: { query: { match: { "msg.exact": { query: probe, operator: "and" } } } },
  });
  const parts = await os.count({
    index: indexAlias,
    body: { query: { match: { msg: { query: probe, operator: "and" } } } },
  });
  const combined = await os.count({ index: indexAlias, body: { query: messageQuery(probe) } });
  console.log(
    `${probe.padEnd(22)} ${String((exact.body as { count: number }).count).padStart(13)} ${String((parts.body as { count: number }).count).padStart(20)} ${String((combined.body as { count: number }).count).padStart(21)}`,
  );
}

await mongo.close();
