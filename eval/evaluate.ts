// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Relevance measures for comparing the search paths (plan task 0.1).
 *
 * The signature is the plan's — evaluate(results, k) —, where every value of the
 * map carries the expected and the actually delivered message IDs. That keeps
 * the ground truth with the query instead of applying it globally.
 */

export interface QueryOutcome {
  /** Messages that count as relevant. */
  expected: string[];
  /** IDs delivered by the search path, best result first. */
  retrieved: string[];
}

export interface Evaluation {
  /** Share of the expected hits that lies in the first k places (mean over all queries). */
  recallAtK: number;
  /** Mean reciprocal rank of the first expected hit. */
  mrr: number;
  /** Number of queries that entered the score (without an empty expectation). */
  evaluatedQueries: number;
}

export function evaluate(results: Map<string, QueryOutcome>, k: number): Evaluation {
  let recallSum = 0;
  let reciprocalSum = 0;
  let evaluated = 0;

  for (const outcome of results.values()) {
    if (outcome.expected.length === 0) continue;
    evaluated += 1;

    const expected = new Set(outcome.expected);
    const topK = outcome.retrieved.slice(0, k);
    const found = topK.filter((id) => expected.has(id)).length;
    recallSum += found / expected.size;

    // MRR refers to the same window as recallAtK: a hit beyond k does not count,
    // otherwise the two measures score different excerpts.
    const rank = topK.findIndex((id) => expected.has(id));
    reciprocalSum += rank === -1 ? 0 : 1 / (rank + 1);
  }

  return evaluated === 0
    ? { recallAtK: 0, mrr: 0, evaluatedQueries: 0 }
    : { recallAtK: recallSum / evaluated, mrr: reciprocalSum / evaluated, evaluatedQueries: evaluated };
}
