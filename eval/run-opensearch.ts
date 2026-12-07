// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Measures the same question set against the OpenSearch prototype (task 0.2, step 3).
 *
 * The ground truth comes from the run of run-baseline.ts (substring hits),
 * so that both search paths are evaluated against the same set. In addition the
 * response time is collected over several rounds until enough measurements are
 * available for a robust p95.
 *
 *   node eval/run-opensearch.ts [--rounds 20] [--limit 200]
 */

import { Client } from "@opensearch-project/opensearch";
import { indexAlias, openSearchUrl } from "../lib/config.ts";
import { evaluate } from "./evaluate.ts";
import type { QueryOutcome } from "./evaluate.ts";
import { loadQueries, messageQuery, percentile, readResult, writeResult } from "./support.ts";

interface BaselineFile {
  provisional: boolean;
  messageCount: number;
  outcomes: { regex: Record<string, QueryOutcome> };
  text: { recallAt10: number };
  regex: { recallAt10: number };
}

function argValue(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index === -1 ? undefined : argv[index + 1];
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const rounds = Number(argValue(argv, "--rounds") ?? 20);
  const limit = Number(argValue(argv, "--limit") ?? 200);

  const baseline = await readResult<BaselineFile>("baseline.json");
  const { queries } = await loadQueries();
  const client = new Client({ node: openSearchUrl });

  // Index and corpus have to be at the same state, otherwise the run measures an
  // index against a database that has changed in the meantime (e.g. after an
  // import with --force) — silently and without a warning.
  const countResponse = await client.count({ index: indexAlias });
  const documents = (countResponse.body as { count: number }).count;
  if (documents !== baseline.messageCount) {
    throw new Error(
      `The index has ${documents} documents, the baseline run ${baseline.messageCount}. After a new import, run scripts/index-messages.ts first.`,
    );
  }

  const outcome = new Map<string, QueryOutcome>();
  const latencies: number[] = [];
  const counts: Array<{ id: string; query: string; hits: number; total: number }> = [];

  for (const query of queries) {
    // If the query is missing from the baseline run, it would silently drop out of the evaluation.
    const ground = baseline.outcomes.regex[query.id]?.expected;
    if (!ground) {
      throw new Error(`Query ${query.id} is missing in baseline.json — please rerun eval/run-baseline.ts.`);
    }
    for (let round = 0; round < rounds; round += 1) {
      const started = process.hrtime.bigint();
      const response = await client.search({
        index: indexAlias,
        body: {
          size: limit,
          _source: ["id"],
          track_total_hits: true,
          query: messageQuery(query.query),
        },
      });
      const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
      latencies.push(elapsedMs);

      if (round === 0) {
        const body = response.body as {
          hits: { total: { value: number }; hits: Array<{ _source: { id: string } }> };
        };
        const ids = body.hits.hits.map((hit) => hit._source.id);
        outcome.set(query.id, { expected: ground, retrieved: ids });
        counts.push({ id: query.id, query: query.query, hits: ids.length, total: body.hits.total.value });
        process.stderr.write(`  ${query.id} ${query.query}: ${body.hits.total.value} hits\n`);
      }
    }
  }

  const measuredAt10 = evaluate(outcome, 10);
  const measuredAtLimit = evaluate(outcome, limit);
  // The baseline values come from the baseline run. Recomputing them here
  // would mean evaluating the substring set against itself — that earlier
  // produced a "$text" number that was in truth the substring baseline.
  const textRecall10 = baseline.text.recallAt10;
  const regexRecall10 = baseline.regex.recallAt10;

  const sorted = [...latencies].sort((a, b) => a - b);
  const latency = {
    measurements: latencies.length,
    minMs: sorted[0] ?? 0,
    medianMs: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    maxMs: sorted.at(-1) ?? 0,
  };

  const path = await writeResult("opensearch.json", {
    generatedAt: new Date().toISOString(),
    provisional: baseline.provisional,
    limit,
    rounds,
    counts,
    recallAt10: measuredAt10.recallAtK,
    mrrAt10: measuredAt10.mrr,
    recallAtLimit: measuredAtLimit.recallAtK,
    textRecallAt10: textRecall10,
    regexRecallAt10: regexRecall10,
    latency,
    outcome: Object.fromEntries(outcome),
  });

  console.log("id   Query                    Hits total");
  for (const row of counts) {
    console.log(`${row.id}  ${row.query.padEnd(20)} ${String(row.total).padStart(14)}`);
  }
  console.log("");
  console.log(`Recall@10 (ground truth = substring): OpenSearch ${measuredAt10.recallAtK.toFixed(4)}, $text ${textRecall10.toFixed(4)}, substring baseline ${regexRecall10.toFixed(4)}`);
  console.log(`MRR@10:                               OpenSearch ${measuredAt10.mrr.toFixed(4)}`);
  console.log(`Recall@${limit}:                           OpenSearch ${measuredAtLimit.recallAtK.toFixed(4)}`);
  console.log(
    `Latency over ${latency.measurements} queries: p50 ${latency.medianMs.toFixed(1)} ms, p95 ${latency.p95Ms.toFixed(1)} ms, max ${latency.maxMs.toFixed(1)} ms`,
  );
  console.log(`Results: ${path}`);
}

await main();
