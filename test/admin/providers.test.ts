// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { MemoryStore } from "../../src/config/store.ts";
import { ProviderStore } from "../../src/admin/providers.ts";

function store(): ProviderStore {
  return new ProviderStore(new MemoryStore(), { secretKey: "test-secret" });
}

describe("Provider profiles: checks", () => {
  it("rejects an invalid id", () => {
    const providers = store();
    expect(() => providers.save({ id: "Big", name: "X" })).toThrow(/id must/);
    expect(() => providers.save({ name: "X" })).toThrow(/id must/);
  });

  it("requires a name", () => {
    expect(() => store().save({ id: "p1" })).toThrow(/name is required/);
  });

  it("accepts only http(s) addresses and no headers with a line break", () => {
    const providers = store();
    expect(() => providers.save({ id: "p1", name: "X", baseUrl: "ftp://x" })).toThrow(/http/);
    expect(() => providers.save({ id: "p1", name: "X", baseUrl: "no-address" })).toThrow(/valid address/);
    expect(() =>
      providers.save({ id: "p1", name: "X", extraHeaders: { Authorization: "a\r\nX-Evil: 1" } }),
    ).toThrow(/line break/i);
  });

  it("rejects a base address with credentials and does not store it", () => {
    const providers = store();
    expect(() => providers.save({ id: "p1", name: "X", baseUrl: "https://u:secret@host.invalid/v1" })).toThrow(
      /credentials/,
    );
    expect(JSON.stringify(providers.list())).not.toContain("secret");
  });

  it("null resets a field to the default, an omitted field stays", () => {
    const providers = store();
    providers.save({ id: "p1", name: "X", baseUrl: "https://host.invalid/v1", model: "m", timeoutMs: 40_000, maxTokens: 4096 });
    providers.save({ id: "p1", name: "X", timeoutMs: null });
    const profile = providers.list().find((entry) => entry.id === "p1");
    expect(profile?.timeoutMs).toBeUndefined();
    expect(profile?.maxTokens).toBe(4096);
    expect(profile?.baseUrl).toBe("https://host.invalid/v1");
  });

  it("checks number ranges", () => {
    const providers = store();
    expect(() => providers.save({ id: "p1", name: "X", temperature: 5 })).toThrow(/temperature/);
    expect(() => providers.save({ id: "p1", name: "X", maxTokens: 0 })).toThrow(/maxTokens/);
  });

  it("without RCSEARCH_SECRET_KEY no key can be stored", () => {
    const bare = new ProviderStore(new MemoryStore());
    expect(() => bare.save({ id: "p1", name: "X", apiKey: "sk" })).toThrow(/RCSEARCH_SECRET_KEY/);
  });

  it("the stored key can be decrypted, but only in the process", () => {
    const providers = store();
    providers.save({ id: "p1", name: "X", apiKey: "sk-secret" });
    expect(providers.secret("p1")).toBe("sk-secret");
    expect(JSON.stringify(providers.list())).not.toContain("sk-secret");
  });

  it("apiKey null removes the key without touching other fields (K-012)", () => {
    // Until K-012 there was no way to get rid of a stored key: an empty field
    // means "not changed". null is the explicit way.
    const providers = store();
    providers.save({ id: "p1", name: "X", baseUrl: "http://127.0.0.1:9/v1", model: "m", apiKey: "sk-old" });
    providers.save({ id: "p1", name: "X", apiKey: null });
    expect(providers.secret("p1"), "the key is gone").toBeUndefined();
    expect(providers.list()[0]!.apiKeySet).toBe(false);
    const kept = providers.get("p1")!;
    expect(kept.baseUrl, "the base address stays").toBe("http://127.0.0.1:9/v1");
    expect(kept.model, "the model stays").toBe("m");
    // An empty text still counts as "not changed".
    providers.save({ id: "p1", name: "X", apiKey: "sk-new" });
    providers.save({ id: "p1", name: "X", apiKey: "   " });
    expect(providers.secret("p1"), "an empty text deletes nothing").toBe("sk-new");
  });

  it("a damaged entry does not make the list unusable", () => {
    const raw = new MemoryStore();
    raw.set("providers.broken", "{not json");
    raw.set("providers.good", JSON.stringify({ id: "good", name: "Good" }));
    const providers = new ProviderStore(raw, { secretKey: "test-secret" });
    expect(providers.list().map((entry) => entry.id)).toEqual(["good"]);
  });

  it("the id default is reserved for the default pointer", () => {
    expect(() => store().save({ id: "default", name: "Collision" })).toThrow(/reserved/);
  });

  it("encrypts sensitive headers and masks them in the view", () => {
    const raw = new MemoryStore();
    const providers = new ProviderStore(raw, { secretKey: "test-secret" });
    providers.save({ id: "p1", name: "X", extraHeaders: { Authorization: "Bearer sk-header", "X-Team": "team" } });
    expect(raw.get("providers.p1") ?? "").not.toContain("sk-header");
    const view = providers.get("p1");
    expect(view?.extraHeaders?.Authorization).toBe("***");
    expect(view?.extraHeaders?.["X-Team"]).toBe("team");
  });

  it("a sensitive header without a key is rejected", () => {
    const bare = new ProviderStore(new MemoryStore());
    expect(() => bare.save({ id: "p1", name: "X", extraHeaders: { Authorization: "Bearer x" } })).toThrow(
      /RCSEARCH_SECRET_KEY/,
    );
  });

  it("connection() decrypts key and sensitive headers for the call", () => {
    const providers = store();
    providers.save({
      id: "p1",
      name: "X",
      baseUrl: "https://llm.invalid/v1",
      model: "glm",
      apiKey: "sk-secret",
      extraHeaders: { Authorization: "Bearer sk-head", "X-Team": "mrs" },
      timeoutMs: 5_000,
    });
    expect(providers.connection("p1")).toEqual({
      id: "p1",
      name: "X",
      baseUrl: "https://llm.invalid/v1",
      model: "glm",
      apiKey: "sk-secret",
      extraHeaders: { Authorization: "Bearer sk-head", "X-Team": "mrs" },
      timeoutMs: 5_000,
      external: false,
    });
  });

  it("connection() returns nothing for an unknown profile", () => {
    expect(store().connection("doesnotexist")).toBeUndefined();
  });

  it("connection() names a missing address or missing model and calls nothing", () => {
    const providers = store();
    providers.save({ id: "p1", name: "No address" });
    expect(() => providers.connection("p1")).toThrow(/no base address/i);
    providers.save({ id: "p2", name: "No model", baseUrl: "https://llm.invalid/v1" });
    expect(() => providers.connection("p2")).toThrow(/no model name/i);
  });

  it("rejects headers the client manages itself", () => {
    expect(() => store().save({ id: "p1", name: "X", extraHeaders: { Host: "evil" } })).toThrow(/header the client manages/i);
  });

  it("a partial update keeps fields it does not name", () => {
    const providers = store();
    providers.save({ id: "p1", name: "One", baseUrl: "https://llm.invalid/v1", model: "m1" });
    const updated = providers.save({ id: "p1", name: "One new" });
    expect(updated.baseUrl).toBe("https://llm.invalid/v1");
    expect(updated.model).toBe("m1");
  });

  it("a partial update without name keeps the stored name", () => {
    const providers = store();
    providers.save({ id: "p1", name: "One", baseUrl: "https://llm.invalid/v1" });
    const updated = providers.save({ id: "p1", maxTokens: 4096 });
    expect(updated).toMatchObject({ id: "p1", name: "One", maxTokens: 4096, baseUrl: "https://llm.invalid/v1" });
  });

  it("a new profile without name stays an error", () => {
    expect(() => store().save({ id: "p1", maxTokens: 4096 })).toThrow(/name/);
  });

  it("a name of spaces counts as missing and is not stored", () => {
    const providers = store();
    expect(() => providers.save({ id: "p1", name: "   " })).toThrow(/name/);
    providers.save({ id: "p2", name: "One" });
    // An empty name must not overwrite the stored name either.
    expect(providers.save({ id: "p2", name: "  ", maxTokens: 4096 })).toMatchObject({ name: "One", maxTokens: 4096 });
  });
});
