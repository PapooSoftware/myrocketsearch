// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The retry around OpenSearch calls: it must survive a 429 that passes, and it
 * must not turn a wrong request into a slow run. The waiting is injected, so the
 * test neither sleeps nor depends on the clock.
 */

import { describe, expect, it, vi } from "vitest";
import {
  isTransientOpenSearchError,
  withOpenSearchRetry,
  RETRY_ATTEMPTS,
} from "../../src/index/opensearch-retry.ts";

/** Error shape of the OpenSearch client: the status sits in `meta`. */
function responseError(status: number, type = "circuit_breaking_exception"): Error {
  return Object.assign(new Error(`Response Error (${status})`), {
    name: "ResponseError",
    meta: { statusCode: status, body: { error: { type } } },
  });
}

describe("withOpenSearchRetry", () => {
  it("returns the answer when the call succeeds at once", async () => {
    const call = vi.fn(async () => "answer");
    expect(await withOpenSearchRetry(call, { sleep: async () => undefined })).toBe("answer");
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("survives a 429 that passes on the third attempt", async () => {
    const answers = ["429", "429", "ok"];
    const call = vi.fn(async () => {
      const next = answers.shift();
      if (next === "429") throw responseError(429);
      return "content";
    });
    const waits: number[] = [];
    expect(await withOpenSearchRetry(call, { sleep: async (ms) => void waits.push(ms) })).toBe("content");
    expect(call).toHaveBeenCalledTimes(3);
    expect(waits).toEqual([1_000, 2_000]);
  });

  it("gives up after the attempts are used up and throws the last error", async () => {
    const call = vi.fn(async () => {
      throw responseError(429);
    });
    const waits: number[] = [];
    await expect(
      withOpenSearchRetry(call, { sleep: async (ms) => void waits.push(ms), report: () => undefined }),
    ).rejects.toMatchObject({ meta: { statusCode: 429 } });
    expect(call).toHaveBeenCalledTimes(RETRY_ATTEMPTS);
    expect(waits).toHaveLength(RETRY_ATTEMPTS - 1);
  });

  it("doubles the wait up to the cap", async () => {
    const call = vi.fn(async () => {
      throw responseError(503);
    });
    const waits: number[] = [];
    await expect(
      withOpenSearchRetry(call, {
        attempts: 6,
        sleep: async (ms) => void waits.push(ms),
        maxDelayMs: 5_000,
      }),
    ).rejects.toThrow();
    expect(waits).toEqual([1_000, 2_000, 4_000, 5_000, 5_000]);
  });

  it("does not retry a request the node rejects", async () => {
    const call = vi.fn(async () => {
      throw responseError(400, "parsing_exception");
    });
    await expect(withOpenSearchRetry(call, { sleep: async () => undefined })).rejects.toMatchObject({
      meta: { statusCode: 400 },
    });
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("retries a connection error", async () => {
    const answers = ["broken", "ok"];
    const call = vi.fn(async () => {
      if (answers.shift() === "broken") throw Object.assign(new Error("socket hang up"), { name: "ConnectionError" });
      return "answer";
    });
    expect(await withOpenSearchRetry(call, { sleep: async () => undefined })).toBe("answer");
    expect(call).toHaveBeenCalledTimes(2);
  });
});

describe("isTransientOpenSearchError", () => {
  it("reads the status from the shapes the client uses", () => {
    expect(isTransientOpenSearchError(responseError(429))).toBe(true);
    expect(isTransientOpenSearchError({ statusCode: 503 })).toBe(true);
    expect(isTransientOpenSearchError({ body: { status: 504 } })).toBe(true);
    expect(isTransientOpenSearchError({ name: "TimeoutError" })).toBe(true);
  });

  it("is no for a defect, a missing document and an unrelated error", () => {
    expect(isTransientOpenSearchError(responseError(400))).toBe(false);
    expect(isTransientOpenSearchError(responseError(404))).toBe(false);
    expect(isTransientOpenSearchError(new TypeError("x is not a function"))).toBe(false);
    expect(isTransientOpenSearchError(undefined)).toBe(false);
  });
});
