// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { evaluate } from "../eval/evaluate.ts";

describe("evaluate", () => {
  it("returns recall 1 for a perfect list", () => {
    const result = evaluate(
      new Map([["q1", { expected: ["a", "b", "c"], retrieved: ["a", "b", "c"] }]]),
      10,
    );
    expect(result.recallAtK).toBe(1);
    expect(result.mrr).toBe(1);
  });

  it("returns mrr 0.5 for a hit in second place", () => {
    const result = evaluate(
      new Map([["q1", { expected: ["b"], retrieved: ["x", "b"] }]]),
      10,
    );
    expect(result.mrr).toBe(0.5);
    expect(result.recallAtK).toBe(1);
  });

  it("counts only hits within the first k places", () => {
    const result = evaluate(
      new Map([["q1", { expected: ["c"], retrieved: ["a", "b", "c"] }]]),
      2,
    );
    expect(result.recallAtK).toBe(0);
    expect(result.mrr).toBe(0);
  });

  it("averages recall and mrr over the queries", () => {
    const result = evaluate(
      new Map([
        ["q1", { expected: ["a"], retrieved: ["a"] }],
        ["q2", { expected: ["b"], retrieved: ["x", "y"] }],
      ]),
      10,
    );
    expect(result.recallAtK).toBe(0.5);
    expect(result.mrr).toBe(0.5);
  });

  it("weights a query with several expected hits proportionally", () => {
    const result = evaluate(
      new Map([["q1", { expected: ["a", "b", "c", "d"], retrieved: ["a", "b", "x"] }]]),
      10,
    );
    expect(result.recallAtK).toBe(0.5);
  });

  it("leaves queries without expected hits out of the score", () => {
    const result = evaluate(
      new Map([
        ["q1", { expected: [], retrieved: ["a"] }],
        ["q2", { expected: ["b"], retrieved: ["b"] }],
      ]),
      10,
    );
    expect(result.recallAtK).toBe(1);
    expect(result.evaluatedQueries).toBe(1);
  });

  it("returns 0 when nothing was found", () => {
    const result = evaluate(new Map([["q1", { expected: ["a"], retrieved: [] }]]), 10);
    expect(result.recallAtK).toBe(0);
    expect(result.mrr).toBe(0);
  });
});
