// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The size of the agent panel: limits and storage (card K-022).
 *
 * Three lines of answer text are the smallest, the page height the largest. What
 * stands in storage comes from outside and is therefore checked, not believed: a
 * broken entry may not make the panel unusable.
 */

import { describe, expect, it } from "vitest";
import {
  AGENT_HEIGHT_KEY,
  AGENT_MAX_HEIGHT,
  AGENT_MIN_HEIGHT,
  clampHeight,
  readHeight,
  writeHeight,
} from "../../web/app/agent/size.ts";

function storageWith(entries: Record<string, string> = {}): Storage {
  const store = new Map(Object.entries(entries));
  return {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => [...store.keys()][index] ?? null,
    removeItem: (key: string) => void store.delete(key),
    setItem: (key: string, value: string) => void store.set(key, value),
  };
}

describe("Size of the panel", () => {
  it("keeps the lower limit", () => {
    expect(clampHeight(10, AGENT_MIN_HEIGHT, 800)).toBe(AGENT_MIN_HEIGHT);
  });

  it("keeps the upper limit", () => {
    expect(clampHeight(5000, AGENT_MIN_HEIGHT, 800)).toBe(800);
  });

  it("rounds to whole pixels", () => {
    expect(clampHeight(300.6, AGENT_MIN_HEIGHT, 800)).toBe(301);
  });

  it("falls back to the lower limit on an unusable value", () => {
    expect(clampHeight(Number.NaN, AGENT_MIN_HEIGHT, 800)).toBe(AGENT_MIN_HEIGHT);
    expect(clampHeight(Number.POSITIVE_INFINITY, AGENT_MIN_HEIGHT, 800)).toBe(800);
  });

  it("reports nothing without a stored value", () => {
    expect(readHeight(storageWith())).toBeUndefined();
  });

  it("reads a stored value", () => {
    expect(readHeight(storageWith({ [AGENT_HEIGHT_KEY]: "240" }))).toBe(240);
  });

  it("discards an entry that is no number", () => {
    expect(readHeight(storageWith({ [AGENT_HEIGHT_KEY]: "crooked" }))).toBeUndefined();
  });

  it("discards an entry below the limit", () => {
    expect(readHeight(storageWith({ [AGENT_HEIGHT_KEY]: String(AGENT_MIN_HEIGHT - 1) }))).toBeUndefined();
  });

  it("discards an entry above the storage limit", () => {
    expect(readHeight(storageWith({ [AGENT_HEIGHT_KEY]: String(AGENT_MAX_HEIGHT + 1) }))).toBeUndefined();
  });

  it("writes and reads the same value", () => {
    const storage = storageWith();
    writeHeight(storage, 320);
    expect(storage.getItem(AGENT_HEIGHT_KEY)).toBe("320");
    expect(readHeight(storage)).toBe(320);
  });

  it("stays silent without storage", () => {
    const broken: Storage = {
      ...storageWith(),
      setItem: () => {
        throw new Error("no space");
      },
    };
    expect(() => writeHeight(broken, 300)).not.toThrow();
    expect(() => writeHeight(undefined, 300)).not.toThrow();
    expect(readHeight(undefined)).toBeUndefined();
  });
});
