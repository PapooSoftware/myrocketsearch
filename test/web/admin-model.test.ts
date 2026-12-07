// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Pure helpers of the administration: grouping the settings by section, the
 * values a card really changes when it is saved, the provider form and the
 * rendering of reindex and operation state.
 *
 * Checked without a browser — the rendering is checked by `admin-panel.test.tsx`
 * and, together with the service, by `own/e2e/admin.spec.ts`.
 */

import { describe, expect, it } from "vitest";
import type { AdminStatus, ProviderProfile, SettingsItem } from "../../web/app/api.ts";
import {
  changedInCard,
  groupSettings,
  infraRows,
  listChoices,
  maskCredentials,
  productItems,
  toggleListValue,
  providerFormValid,
  providerPayload,
  providerToForm,
  reindexView,
  shouldPollReindex,
  EMPTY_PROVIDER_FORM,
  type ProviderForm,
} from "../../web/app/admin/model.ts";

function item(overrides: Partial<SettingsItem> & Pick<SettingsItem, "key">): SettingsItem {
  return {
    env: `RCSEARCH_${overrides.key.toUpperCase().replace(/\./g, "_")}`,
    kind: "string",
    section: "Operations",
    description: "",
    value: "",
    locked: false,
    source: "default",
    ...overrides,
  };
}

describe("Sections", () => {
  it("groups in the service's order and leaves empty sections out", () => {
    const items = [
      item({ key: "index.alias", section: "Index", value: "a" }),
      item({ key: "ui.language", section: "General", value: "de" }),
      item({ key: "index.language", section: "Index", value: "de" }),
    ];
    expect(groupSettings(items, ["General", "Index", "Search", "Operations"]).map((group) => group.section)).toEqual([
      "General",
      "Index",
    ]);
    expect(groupSettings(items, ["General", "Index"])[1]?.items.map((entry) => entry.key)).toEqual([
      "index.alias",
      "index.language",
    ]);
  });

  it("takes in a section the service does not carry in its list", () => {
    const items = [item({ key: "new.value", section: "New" })];
    expect(groupSettings(items, [])).toEqual([{ section: "New", items }]);
  });
});

describe("Saving a card", () => {
  const items = [
    item({ key: "search.pageSize", kind: "number", value: "25", section: "Search" }),
    item({ key: "search.facets", kind: "boolean", value: "true", section: "Search" }),
    item({ key: "opensearch.password", kind: "secret", value: "", secretSet: true, section: "Operations" }),
  ];

  it("sends only changed values of this section", () => {
    // The draft holds the values of the whole page; the card may only send its
    // own changes, otherwise one card overwrites the work of another card that
    // is open.
    const draft = { "search.pageSize": "50", "search.facets": "true", "opensearch.password": "" };
    expect(changedInCard(items.slice(0, 2), draft)).toEqual({ "search.pageSize": "50" });
  });

  it("leaves an empty secret out (empty means: do not change)", () => {
    expect(changedInCard([items[2]!], { "opensearch.password": "" })).toEqual({});
    expect(changedInCard([items[2]!], { "opensearch.password": "new" })).toEqual({ "opensearch.password": "new" });
  });

  it("does not send an emptied number field as empty text", () => {
    // Number("") is 0; the service would take that as a valid number and silently
    // write a zero — for index.batchSize that would mean "flush per document".
    // Empty here means "not changed".
    const batch = item({ key: "index.batchSize", kind: "number", value: "500", section: "Index" });
    expect(changedInCard([batch], { "index.batchSize": "" })).toEqual({});
    expect(changedInCard([batch], { "index.batchSize": "1000" })).toEqual({ "index.batchSize": "1000" });
  });

  it("sends numbers as text, as the interface expects them", () => {
    expect(changedInCard([items[0]!], { "search.pageSize": 40 as unknown as string })).toEqual({
      "search.pageSize": "40",
    });
  });

  it("returns nothing when nothing was changed", () => {
    expect(changedInCard(items.slice(0, 2), {})).toEqual({});
  });

  it("sends an emptied multiline field as null (emptying means the default, K-034)", () => {
    // An emptied system prompt should bring the default text back, not store an
    // empty prompt. The service reads null as "back to the default" — the same
    // contract as with the provider profiles.
    const prompt = item({
      key: "agent.systemPrompt",
      multiline: true,
      value: "Default text",
      section: "Agent",
    });
    expect(changedInCard([prompt], { "agent.systemPrompt": "" })).toEqual({ "agent.systemPrompt": null });
    expect(changedInCard([prompt], { "agent.systemPrompt": "Own\ntext" })).toEqual({
      "agent.systemPrompt": "Own\ntext",
    });
    // A single-line field keeps the old behaviour: empty is a value.
    const shortcut = item({ key: "ui.shortcut", value: "k", section: "General" });
    expect(changedInCard([shortcut], { "ui.shortcut": "" })).toEqual({ "ui.shortcut": "" });
    // Even when an empty value is already stored: saving resets the default.
    // Otherwise there would be no way out of the empty state.
    expect(changedInCard([item({ key: "agent.systemPrompt", multiline: true, value: "" })], {
      "agent.systemPrompt": "",
    })).toEqual({ "agent.systemPrompt": null });
  });
});

describe("Provider form", () => {
  const profile: ProviderProfile = {
    id: "example",
    name: "Example",
    baseUrl: "http://127.0.0.1:9999/v1",
    model: "model",
    external: true,
    apiKeySet: true,
    isDefault: false,
    timeoutMs: 12_000,
    maxTokens: 4096,
    temperature: 0.2,
  };

  it("loads a profile into the form without showing the key", () => {
    const form = providerToForm(profile);
    expect(form).toMatchObject({
      id: "example",
      name: "Example",
      baseUrl: "http://127.0.0.1:9999/v1",
      model: "model",
      external: true,
      apiKey: "",
      timeoutMs: "12000",
      maxTokens: "4096",
      temperature: "0.2",
    });
  });

  it("sends only numbers that were set and leaves the key empty when none was entered", () => {
    const payload = providerPayload(providerToForm(profile));
    expect(payload).toEqual({
      id: "example",
      name: "Example",
      baseUrl: "http://127.0.0.1:9999/v1",
      model: "model",
      external: true,
      timeoutMs: "12000",
      maxTokens: "4096",
      temperature: "0.2",
    });
    expect(payload).not.toHaveProperty("apiKey");
  });

  it("takes a new key when one was typed", () => {
    const form: ProviderForm = { ...EMPTY_PROVIDER_FORM, id: "new", name: "New", apiKey: "secret" };
    expect(providerPayload(form).apiKey).toBe("secret");
  });

  it("sends a field that was explicitly emptied as null", () => {
    // The service's contract: if the field is missing the value stays; null
    // resets it. An empty text counted as "not set" there until now and left the
    // old value standing while the page reported "Saved.".
    const form: ProviderForm = { ...providerToForm(profile), timeoutMs: "", maxTokens: "" };
    const payload = providerPayload(form, profile);
    expect(payload.timeoutMs, "emptied timeout").toBeNull();
    expect(payload.maxTokens, "emptied output limit").toBeNull();
    expect(payload.temperature, "unchanged temperature").toBe("0.2");
    expect(payload.baseUrl, "unchanged base address").toBe("http://127.0.0.1:9999/v1");
  });

  it("does not send a field that never had a value at all", () => {
    const withoutNumbers: ProviderProfile = {
      ...profile,
      timeoutMs: undefined,
      maxTokens: undefined,
      temperature: undefined,
    };
    const payload = providerPayload({ ...providerToForm(withoutNumbers), timeoutMs: "" }, withoutNumbers);
    expect(payload).not.toHaveProperty("timeoutMs");
    expect(payload).not.toHaveProperty("maxTokens");
  });

  it("does not delete the stored key when the field stays empty", () => {
    // The key field is never prefilled; empty there inevitably means
    // "not changed" and may not become null.
    const payload = providerPayload(providerToForm(profile), profile);
    expect(payload).not.toHaveProperty("apiKey");
  });

  it("removes the key only on explicit request (K-012)", () => {
    // A button of its own with a confirmation: the body then carries apiKey:
    // null, otherwise a stored key could never be got rid of again.
    const payload = providerPayload(providerToForm(profile), profile, { clearApiKey: true });
    expect(payload.apiKey, "the service's contract for the removal").toBeNull();
  });

  it("sends only id, name and apiKey:null when removing", () => {
    // Otherwise unsaved changes of the form would travel along, and a key typed
    // next to them would silently take the place of the old one (finding of the
    // cold review).
    const form: ProviderForm = { ...providerToForm(profile), apiKey: "sk-newly-typed", model: "other" };
    const payload = providerPayload(form, profile, { clearApiKey: true });
    expect(payload).toEqual({ id: "example", name: "Example", apiKey: null });
  });

  it("sends no apiKey:null when none was set at all", () => {
    const withoutKey: ProviderProfile = { ...profile, apiKeySet: false };
    const payload = providerPayload(providerToForm(withoutKey), withoutKey, { clearApiKey: true });
    expect(payload).not.toHaveProperty("apiKey");
  });

  it("takes the context window into the form and out again (K-012)", () => {
    // The service knows the value (1 to 10,000,000 tokens); without a field in
    // the administration it could only be set by hand in the storage.
    const withWindow: ProviderProfile = { ...profile, contextWindow: 262_144 };
    const form = providerToForm(withWindow);
    expect(form.contextWindow).toBe("262144");
    expect(providerPayload(form, withWindow).contextWindow).toBe("262144");
  });

  it("sends an emptied context window as null and leaves out one that was never set", () => {
    const withWindow: ProviderProfile = { ...profile, contextWindow: 262_144 };
    expect(providerPayload({ ...providerToForm(withWindow), contextWindow: "" }, withWindow).contextWindow).toBeNull();
    const withoutWindow: ProviderProfile = { ...profile, contextWindow: undefined };
    expect(providerPayload({ ...providerToForm(withoutWindow), contextWindow: "" }, withoutWindow)).not.toHaveProperty(
      "contextWindow",
    );
  });

  it("checks the context window at the same bounds as the service", () => {
    const valid: ProviderForm = {
      ...EMPTY_PROVIDER_FORM,
      id: "new",
      name: "New",
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-model",
    };
    expect(providerFormValid({ ...valid, contextWindow: "262144" }).ok).toBe(true);
    expect(providerFormValid({ ...valid, contextWindow: "0" }).errors.contextWindow).toBeTruthy();
    expect(providerFormValid({ ...valid, contextWindow: "10000001" }).errors.contextWindow).toBeTruthy();
    expect(providerFormValid({ ...valid, contextWindow: "" }).ok, "empty means: the provider's default").toBe(true);
  });

  it("requires an id, a name and an http address", () => {
    expect(providerFormValid(EMPTY_PROVIDER_FORM).ok).toBe(false);
    const valid: ProviderForm = {
      ...EMPTY_PROVIDER_FORM,
      id: "new",
      name: "New",
      baseUrl: "http://127.0.0.1:9/v1",
      model: "test-model",
    };
    expect(providerFormValid(valid)).toEqual({ ok: true, errors: {} });
    expect(providerFormValid({ ...valid, id: "Big" }).errors.id).toBeTruthy();
    expect(providerFormValid({ ...valid, name: " " }).errors.name).toBeTruthy();
    expect(providerFormValid({ ...valid, baseUrl: "ftp://x" }).errors.baseUrl).toBeTruthy();
    expect(providerFormValid({ ...valid, maxTokens: "0" }).errors.maxTokens).toBeTruthy();
    expect(providerFormValid({ ...valid, temperature: "3" }).errors.temperature).toBeTruthy();
  });

  it("rejects credentials in the base address", () => {
    // https://user:password@gateway/v1 would otherwise land in plain text in
    // the storage, in the administration's answer and in the DOM; the key
    // belongs in the apiKey field, which is stored encrypted.
    const withCredentials: ProviderForm = {
      ...EMPTY_PROVIDER_FORM,
      id: "new",
      name: "New",
      model: "test-model",
      baseUrl: "https://user:secret@gateway.example/v1",
    };
    expect(providerFormValid(withCredentials).errors.baseUrl).toBe("admin.err.providerBaseUrlCredentials");
    expect(providerFormValid({ ...withCredentials, baseUrl: "https://gateway.example/v1" }).ok).toBe(true);
  });

  it("insists on the existing id when editing", () => {
    // When changing, `id` stays fixed; a form without an id would be a new
    // profile and would want to overwrite an existing one.
    const form: ProviderForm = { ...EMPTY_PROVIDER_FORM, id: "example", name: "Example" };
    expect(providerFormValid(form, { editing: true })).toEqual({ ok: true, errors: {} });
  });

  it("requires a model when creating", () => {
    // Without a model every call fails at the service (409 "a model name is
    // missing"); that should show at the form, not only at the connection test.
    const form: ProviderForm = { ...EMPTY_PROVIDER_FORM, id: "new", name: "New", baseUrl: "http://127.0.0.1:9/v1" };
    expect(providerFormValid(form).errors.model).toBe("admin.err.providerModel");
    expect(providerFormValid({ ...form, model: "m" }).ok).toBe(true);
  });
});

describe("Reindex", () => {
  const base: AdminStatus["reindex"] = { running: false, indexed: 0, total: 0 };

  it("reports no progress when idle", () => {
    expect(reindexView(base)).toMatchObject({ state: "idle", percent: 0 });
    expect(reindexView(null)).toMatchObject({ state: "idle", percent: 0 });
  });

  it("computes the progress and reports the new index", () => {
    expect(reindexView({ running: true, index: "rcsearch-e2e-admin-v1", indexed: 250, total: 1000 })).toMatchObject({
      state: "running",
      index: "rcsearch-e2e-admin-v1",
      indexed: 250,
      total: 1000,
      percent: 25,
    });
  });

  it("reports completion with the number of documents written", () => {
    expect(reindexView({ running: false, index: "v4", indexed: 12, total: 12 })).toMatchObject({
      state: "done",
      index: "v4",
      indexed: 12,
    });
  });

  it("reports an error before an apparent completion", () => {
    expect(reindexView({ running: false, index: "v4", indexed: 3, total: 12, error: "heap full" })).toMatchObject({
      state: "error",
      error: "heap full",
    });
  });

  it("cuts an error message to the first line and 200 characters", () => {
    const long = `index_not_found_exception: [rcsearch-x] ${"x".repeat(400)}\nCaused by: java.lang.IllegalStateException`;
    const view = reindexView({ running: false, index: "v4", indexed: 0, total: 0, error: long });
    expect(view.state).toBe("error");
    expect(view.error).not.toContain("\n");
    expect(view.error?.length).toBeLessThanOrEqual(200);
    expect(view.fullError, "the full wording stays for the browser log").toContain("Caused by");
  });

  it("limits the progress to 100 percent", () => {
    expect(reindexView({ running: true, indexed: 20, total: 10 }).percent).toBe(100);
  });

  it("asks for reloading as soon as the service reports a run", () => {
    // A run this view did not start (reload, second tab) also has to keep
    // moving the bar.
    expect(shouldPollReindex({ running: true, indexed: 5, total: 20 })).toBe(true);
    expect(shouldPollReindex({ running: false, indexed: 20, total: 20 })).toBe(false);
    expect(shouldPollReindex({ running: false, indexed: 0, total: 0 })).toBe(false);
    expect(shouldPollReindex(null)).toBe(false);
  });
});

describe("Choice lists of a setting (K-026)", () => {
  it("sets the stored values of a choice list", () => {
    const options = [{ value: "c" }, { value: "p" }, { value: "d" }];
    expect(listChoices("c,p", options)).toEqual([
      { value: "c", checked: true },
      { value: "p", checked: true },
      { value: "d", checked: false },
    ]);
  });

  it("switches a value off and on again without losing the others", () => {
    expect(toggleListValue("c,p,d", "d", false)).toBe("c,p");
    expect(toggleListValue("c,p", "d", true)).toBe("c,p,d");
    // The sequence stays: filters.order is an order, not a set.
    expect(toggleListValue("rooms,sort", "authors", true)).toBe("rooms,sort,authors");
  });

  it("shows a value the schema does not carry as a box of its own", () => {
    // Without this box a legacy value would be invisible and could never be
    // removed, while the service rejects it on saving.
    const options = [{ value: "c" }];
    expect(listChoices("c,x", options)).toEqual([
      { value: "c", checked: true },
      { value: "x", checked: true, unknown: true },
    ]);
  });

  it("keeps a value the schema does not carry", () => {
    // A key from an older version may not silently disappear on the next click.
    expect(toggleListValue("x,c", "c", false)).toBe("x");
    expect(toggleListValue("c", "x", true)).toBe("c,x");
  });
});

describe("Connection to the infrastructure (K-029)", () => {
  const mixed = [
    item({ key: "mongo.url", kind: "string", infra: true, source: "default", value: "mongodb://127.0.0.1:27017" }),
    item({ key: "search.pageSize", kind: "number", section: "Search", value: "25" }),
    item({
      key: "opensearch.password",
      kind: "secret",
      infra: true,
      source: "store",
      value: "",
      secretSet: true,
    }),
    item({ key: "server.port", kind: "number", infra: true, source: "env", value: "8099", locked: true, env: "RCSEARCH_PORT" }),
  ];

  it("separates the connection from the product settings", () => {
    expect(productItems(mixed).map((entry) => entry.key)).toEqual(["search.pageSize"]);
    expect(infraRows(mixed).map((row) => row.key)).toEqual(["mongo.url", "opensearch.password", "server.port"]);
  });

  it("reports value, origin and the masking of a secret", () => {
    // A stored password never appears: the value stays empty and the row
    // carries the marker for the mask. The name of the environment variable
    // stands next to it so the operator does not have to look it up in the docs.
    expect(infraRows(mixed)).toEqual([
      {
        key: "mongo.url",
        env: "RCSEARCH_MONGO_URL",
        value: "mongodb://127.0.0.1:27017",
        source: "default",
        masked: false,
      },
      {
        key: "opensearch.password",
        env: "RCSEARCH_OPENSEARCH_PASSWORD",
        value: "",
        source: "store",
        masked: true,
      },
      { key: "server.port", env: "RCSEARCH_PORT", value: "8099", source: "env", masked: false },
    ]);
  });

  it("masks a password that sits inside an address", () => {
    // mongo.url is no secret in the schema but regularly carries the password
    // of the read account (deploy/env.example). The table shows user and host,
    // not the password.
    const withCredentials = [
      item({
        key: "mongo.url",
        infra: true,
        source: "env",
        value: "mongodb://mrs_search:SecretWord@mongo:27017/rocketchat?authSource=rocketchat",
      }),
    ];
    expect(infraRows(withCredentials)[0]?.value).toBe(
      "mongodb://mrs_search:••••••@mongo:27017/rocketchat?authSource=rocketchat",
    );
    // Without credentials the address stays unchanged.
    expect(maskCredentials("http://opensearch:9200")).toBe("http://opensearch:9200");
    expect(maskCredentials("mongodb://127.0.0.1:27017/?directConnection=true")).toBe(
      "mongodb://127.0.0.1:27017/?directConnection=true",
    );
    // A bare user without a password is no secret.
    expect(maskCredentials("amqp://guest@broker:5672")).toBe("amqp://guest@broker:5672");
  });

  it("masks a secret only when one is set", () => {
    const withoutSecret = [item({ key: "opensearch.password", kind: "secret", infra: true, source: "default" })];
    expect(infraRows(withoutSecret)[0]?.masked).toBe(false);
  });
});
