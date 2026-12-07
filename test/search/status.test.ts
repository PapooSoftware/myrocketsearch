// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { MemoryStore } from "../../src/config/store.ts";
import { LAST_EVENT_KEY } from "../../src/index/stream.ts";
import type { SearchClient } from "../../src/search/query.ts";
import { collectPublicStatus } from "../../src/search/status.ts";

function fakeClient(answer: unknown): { client: SearchClient; calls: Array<Record<string, unknown>> } {
  const calls: Array<Record<string, unknown>> = [];
  const client: SearchClient = {
    async search(params) {
      calls.push(params.body);
      return { body: answer };
    },
  };
  return { client, calls };
}

describe("status for the footer (K-007)", () => {
  it("returns the newest timestamp from the index", async () => {
    const { client } = fakeClient({
      hits: { total: { value: 0 }, hits: [] },
      aggregations: { last: { value: 1.7e12, value_as_string: "2026-11-30T12:00:00.000Z" } },
    });
    const status = await collectPublicStatus({ client, alias: "test", state: new MemoryStore() });
    expect(status.lastIndexedAt).toBe("2026-11-30T12:00:00.000Z");
  });

  it("without a readable index value the timestamp stays empty", async () => {
    const { client } = fakeClient({ hits: { total: { value: 0 }, hits: [] }, aggregations: {} });
    const status = await collectPublicStatus({ client, alias: "test", state: new MemoryStore() });
    expect(status.lastIndexedAt).toBeNull();
  });

  it("the lag comes from the change stream's store, measured against now", async () => {
    const state = new MemoryStore();
    state.set(LAST_EVENT_KEY, "2026-11-30T11:59:00.000Z");
    const { client } = fakeClient({ hits: { total: { value: 0 }, hits: [] }, aggregations: {} });
    const status = await collectPublicStatus({
      client,
      alias: "test",
      state,
      now: () => Date.parse("2026-11-30T12:00:00.000Z"),
    });
    expect(status.stream.lastEventAt).toBe("2026-11-30T11:59:00.000Z");
    expect(status.stream.idleSeconds).toBe(60);
  });

  it("without an event the lag stays empty instead of estimated", async () => {
    const { client } = fakeClient({ hits: { total: { value: 0 }, hits: [] }, aggregations: {} });
    const status = await collectPublicStatus({ client, alias: "test", state: new MemoryStore() });
    expect(status.stream).toEqual({ lastEventAt: null, idleSeconds: null });
  });

  it("the query fetches no hits, only the newest timestamp", async () => {
    const { client, calls } = fakeClient({ hits: { total: { value: 0 }, hits: [] }, aggregations: {} });
    await collectPublicStatus({ client, alias: "test", state: new MemoryStore() });
    expect(calls[0]?.size).toBe(0);
    expect(calls[0]?.track_total_hits).toBe(false);
    expect(JSON.stringify(calls[0]?.aggs)).toContain('"max":{"field":"ts"}');
  });

  it("an unreadable index value is not passed through verbatim", async () => {
    // `value_as_string` comes from the node; handing it to the footer without
    // a check would be the place where a foreign string is rendered.
    const { client } = fakeClient({
      hits: { total: { value: 0 }, hits: [] },
      aggregations: { last: { value_as_string: "<script>alert(1)</script>" } },
    });
    const status = await collectPublicStatus({ client, alias: "test", state: new MemoryStore() });
    expect(status.lastIndexedAt).toBeNull();
  });

  it("an unreadable stored value is not passed through verbatim either", async () => {
    const state = new MemoryStore();
    state.set(LAST_EVENT_KEY, "no-date");
    const { client } = fakeClient({ hits: { total: { value: 0 }, hits: [] }, aggregations: {} });
    const status = await collectPublicStatus({ client, alias: "test", state });
    expect(status.stream).toEqual({ lastEventAt: null, idleSeconds: null });
  });

  it("a store error yields 503 instead of 500", async () => {
    const state = {
      get: () => {
        throw new Error("SQLITE_BUSY");
      },
      list: () => [],
      set: () => undefined,
    } as unknown as MemoryStore;
    const { client } = fakeClient({ hits: { total: { value: 0 }, hits: [] }, aggregations: {} });
    await expect(collectPublicStatus({ client, alias: "test", state })).rejects.toMatchObject({ statusCode: 503 });
  });
});
