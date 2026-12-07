// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German dictionary texts (admin.*, app.loading) and card headings as data.

/**
 * A settings card in the browser DOM: locked fields stay locked, a
 * secret is never shown, saving calls exactly the card's callback, and
 * the message stands at the card with role `status`.
 *
 * The wording of the texts comes from the dictionary, so that the test does not
 * hang on a phrasing.
 */

import { h, render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdminPanel, SettingsCard } from "../../web/app/admin/panel.tsx";
import { createTranslator } from "../../web/app/i18n.ts";
import german from "../../web/i18n/de.json";
import type { Api, ProviderProfile, SettingsItem, SettingsResponse } from "../../web/app/api.ts";
import { ApiError } from "../../web/app/api.ts";

const t = createTranslator("de");

const items: SettingsItem[] = [
  {
    key: "search.pageSize",
    env: "RCSEARCH_SEARCH_PAGE_SIZE",
    kind: "number",
    section: "search",
    value: "25",
    locked: false,
  },
  {
    key: "server.port",
    env: "RCSEARCH_PORT",
    kind: "number",
    section: "search",
    value: "8080",
    locked: true,
  },
  {
    key: "opensearch.password",
    env: "RCSEARCH_OPENSEARCH_PASSWORD",
    kind: "secret",
    section: "search",
    value: "",
    locked: false,
    secretSet: true,
  },
];

let host: HTMLElement | undefined;

function show(props: Parameters<typeof SettingsCard>[0]): HTMLElement {
  host = document.createElement("div");
  document.body.appendChild(host);
  render(h(SettingsCard, props), host);
  return host;
}

function baseProps(overrides: Partial<Parameters<typeof SettingsCard>[0]> = {}) {
  return {
    heading: "Suche",
    titleId: "rcs-admin-section-search",
    items,
    draft: { "search.pageSize": "25", "server.port": "8080", "opensearch.password": "" },
    onChange: () => undefined,
    onSave: () => undefined,
    saving: false,
    t,
    language: "de",
    ...overrides,
  };
}

afterEach(() => {
  if (host !== undefined) render(null, host);
  host = undefined;
  document.body.innerHTML = "";
});

describe("Settings card", () => {
  it("shows a heading that serves as the label of the area", () => {
    const element = show(baseProps());
    const heading = element.querySelector("h3");
    expect(heading?.textContent).toBe("Suche");
    expect(element.querySelector("section")?.getAttribute("aria-labelledby")).toBe("rcs-admin-section-search");
    expect(heading?.id).toBe("rcs-admin-section-search");
  });

  it("locks a field that an environment variable sets and names the variable", () => {
    const element = show(baseProps());
    const input = element.querySelector<HTMLInputElement>("#rcs-setting-server-port");
    expect(input?.disabled).toBe(true);
    const locked = element.querySelector("#rcs-setting-server-port-locked");
    expect(locked?.textContent).toContain("RCSEARCH_PORT");
    // The locked field hangs on its description and on the lock hint.
    expect(input?.getAttribute("aria-describedby")).toContain("rcs-setting-server-port-desc");
    expect(input?.getAttribute("aria-describedby")).toContain("rcs-setting-server-port-locked");
  });

  it("never shows a secret, only the hint that one is set", () => {
    const element = show(baseProps());
    const input = element.querySelector<HTMLInputElement>("#rcs-setting-opensearch-password");
    expect(input?.type).toBe("password");
    expect(input?.value).toBe("");
    expect(input?.placeholder).toBe(german["admin.secretSet"]);
    expect(element.querySelector('[data-key="opensearch.password"] .rcs-badge')?.textContent).toBe(
      german["admin.secretSet"],
    );
  });

  it("captions every field with its key and describes it below", () => {
    const element = show(baseProps());
    const label = element.querySelector('label[for="rcs-setting-search-pageSize"]');
    expect(label?.textContent).toBe("search.pageSize");
    expect(element.querySelector("#rcs-setting-search-pageSize-desc")?.textContent).toContain(
      german["settings.search.pageSize.effect"],
    );
  });

  it("passes a change upwards with key and value", () => {
    const onChange = vi.fn();
    const element = show(baseProps({ onChange }));
    const input = element.querySelector<HTMLInputElement>("#rcs-setting-search-pageSize");
    input!.value = "50";
    input!.dispatchEvent(new Event("input", { bubbles: true }));
    expect(onChange).toHaveBeenCalledWith("search.pageSize", "50");
  });

  it("switches a yes/no field to the text that the service understands", () => {
    const onChange = vi.fn();
    const on: SettingsItem = {
      key: "search.facets",
      env: "RCSEARCH_SEARCH_FACETS",
      kind: "boolean",
      section: "search",
      value: "false",
      locked: false,
    };
    const element = show(baseProps({ items: [on], onChange, draft: { "search.facets": "false" } }));
    const box = element.querySelector<HTMLInputElement>("#rcs-setting-search-facets");
    box!.checked = true;
    box!.dispatchEvent(new Event("change", { bubbles: true }));
    expect(onChange).toHaveBeenCalledWith("search.facets", "true");
  });

  it("calls the card's callback on saving and shows the message at the card", () => {
    const onSave = vi.fn();
    const element = show(baseProps({ onSave }));
    element.querySelector<HTMLButtonElement>("button.rcs-button--primary")!.click();
    expect(onSave).toHaveBeenCalledTimes(1);

    show(baseProps({ message: { text: german["admin.saved"], isError: false } }));
    const status = host!.querySelector('[role="status"]');
    expect(status?.textContent).toBe(german["admin.saved"]);
  });

  it("marks an error as an error message", () => {
    show(baseProps({ message: { text: "broken", isError: true } }));
    expect(host!.querySelector('[role="status"]')?.classList.contains("rcs-admin-msg--error")).toBe(true);
  });

  it("reports a running save at the button", () => {
    const element = show(baseProps({ saving: true }));
    const button = element.querySelector<HTMLButtonElement>("button.rcs-button--primary");
    expect(button?.disabled).toBe(true);
    expect(button?.getAttribute("aria-busy")).toBe("true");
    expect(button?.textContent).toBe(german["admin.saving"]);
  });
});

/** Waits until the effects of the view have run (fetch data, paint). */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

/** Waits for an element in the painted view. */
async function waitFor(selector: string, root: HTMLElement): Promise<HTMLElement> {
  for (let i = 0; i < 100; i += 1) {
    const found = root.querySelector<HTMLElement>(selector);
    if (found !== null) return found;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`${selector} did not appear; content: ${root.textContent?.slice(0, 300) ?? ""}`);
}

function panelApi(initial: SettingsResponse): { api: Api; saved: Array<Record<string, string>> } {
  const saved: Array<Record<string, string>> = [];
  let current = initial;
  const api = {
    adminSettings: async () => current,
    adminSave: async (values: Record<string, string>) => {
      saved.push(values);
      current = {
        ...current,
        items: current.items.map((entry) =>
          entry.key in values ? { ...entry, value: values[entry.key] as string } : entry,
        ),
      };
      return current;
    },
    adminStatus: async () => ({
      alias: "a",
      index: "i",
      language: { configured: "de", built: "en" },
      documents: 0,
      mongo: { expectedDocuments: 0, rooms: 0 },
      stream: { resumeToken: false, lastEventAt: null, lagSeconds: null, backlog: 0 },
      lastReconcile: { at: null, reports: null },
      build: null,
      client: null,
      reindex: null,
    }),
    adminReindex: async () => ({ started: true }),
    adminSetupCheck: async () => ({ ok: null, checkedAt: null, checks: [] }),
    runSetupCheck: async () => ({ ok: true, checkedAt: "2026-12-03T10:00:00.000Z", checks: [] }),
    providers: async () => ({ providers: [], default: null }),
  } as unknown as Api;
  return { api, saved };
}

function cardOf(element: HTMLElement, heading: string): HTMLElement {
  const cards = [...element.querySelectorAll<HTMLElement>(".rcs-admin-card")];
  const found = cards.find((card) => card.querySelector("h3")?.textContent === heading);
  if (found === undefined) throw new Error(`card ${heading} is missing`);
  return found;
}

function setValue(input: HTMLInputElement, value: string): void {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("Saving a card", () => {
  const response: SettingsResponse = {
    sections: ["search", "index"],
    items: [
      {
        key: "search.pageSize",
        env: "RCSEARCH_SEARCH_PAGE_SIZE",
        kind: "number",
        section: "search",
        value: "25",
        locked: false,
      },
      {
        key: "index.alias",
        env: "RCSEARCH_INDEX_ALIAS",
        kind: "string",
        section: "index",
        value: "rcsearch-messages",
        locked: false,
      },
    ],
  };

  it("sends only the values of this card and leaves the draft of the others standing", async () => {
    // The core promise: an open change in another card must not be reset by a
    // save here.
    const { api, saved } = panelApi(response);
    const element = document.createElement("div");
    document.body.appendChild(element);
    render(h(AdminPanel, { api, t, basePath: "/rc-search", language: "de" }), element);
    host = element;
    await waitFor("#rcs-setting-search-pageSize", element);

    const search = cardOf(element, "Suche");
    const index = cardOf(element, "Index");
    setValue(search.querySelector<HTMLInputElement>("#rcs-setting-search-pageSize")!, "30");
    setValue(index.querySelector<HTMLInputElement>("#rcs-setting-index-alias")!, "rcs-new");
    // Preact batches state changes; the click needs the new state.
    await flush();

    search.querySelector<HTMLButtonElement>("button.rcs-button--primary")!.click();
    await flush();

    expect(saved).toEqual([{ "search.pageSize": "30" }]);
    expect(search.querySelector<HTMLInputElement>("#rcs-setting-search-pageSize")!.value).toBe("30");
    expect(index.querySelector<HTMLInputElement>("#rcs-setting-index-alias")!.value, "the draft stays standing").toBe(
      "rcs-new",
    );
  });
});

/* ---------------------------------------------------------------- K-012 */

const statusResponse = {
  version: "9.9.9-test",
  alias: "a",
  index: "i",
  language: { configured: "de", built: "en" },
  documents: 0,
  mongo: { expectedDocuments: 0, rooms: 0 },
  stream: { resumeToken: false, lastEventAt: null, lagSeconds: null, backlog: 0 },
  lastReconcile: { at: null, reports: null },
  build: null,
  client: null,
  reindex: null,
};

function settingsOnly(): SettingsResponse {
  return {
    sections: ["search"],
    items: [
      {
        key: "search.pageSize",
        env: "RCSEARCH_SEARCH_PAGE_SIZE",
        kind: "number",
        section: "search",
        value: "25",
        locked: false,
      },
    ],
  };
}

const providerProfile: ProviderProfile = {
  id: "example",
  name: "Example",
  baseUrl: "http://127.0.0.1:9/v1",
  model: "test-model",
  contextWindow: 262_144,
  external: false,
  apiKeySet: true,
  isDefault: false,
};

/** Login that can fail or answer per endpoint. */
function failingApi(options: {
  status?: ApiError;
  providers?: ApiError;
  saved?: Array<{ id: string; input: Record<string, unknown> }>;
  afterRetry?: boolean;
  /** Successful first, then failing — for a reload after the first paint. */
  statusFailsAfterFirst?: boolean;
}): { api: Api; calls: { status: number; providers: number } } {
  const calls = { status: 0, providers: 0 };
  const api = {
    adminSettings: async () => settingsOnly(),
    adminSave: async () => settingsOnly(),
    adminStatus: async () => {
      calls.status += 1;
      if (options.statusFailsAfterFirst === true && calls.status > 1) throw options.status ?? new ApiError(500, "gone");
      if (options.status !== undefined && !(options.afterRetry === true && calls.status > 1)) throw options.status;
      return statusResponse;
    },
    adminReindex: async () => ({ started: true }),
    adminSetupCheck: async () => ({ ok: null, checkedAt: null, checks: [] }),
    runSetupCheck: async () => ({ ok: true, checkedAt: "2026-12-03T10:00:00.000Z", checks: [] }),
    providers: async () => {
      calls.providers += 1;
      if (options.providers !== undefined) throw options.providers;
      return { providers: [providerProfile], default: null };
    },
    updateProvider: async (id: string, input: Record<string, unknown>) => {
      options.saved?.push({ id, input });
      return { provider: { ...providerProfile, apiKeySet: input.apiKey === null ? false : true } };
    },
  } as unknown as Api;
  return { api, calls };
}

async function openPanel(api: Api): Promise<HTMLElement> {
  const element = document.createElement("div");
  document.body.appendChild(element);
  host = element;
  render(h(AdminPanel, { api, t, basePath: "/rc-search", language: "de" }), element);
  await waitFor("#rcs-setting-search-pageSize", element);
  return element;
}

describe("Operations: language of the index (K-096)", () => {
  it("names the built and the configured language", async () => {
    // The card asks for the chosen language in the index status; the built
    // profile answers whether a rebuild is due.
    const { api } = failingApi({});
    const element = await openPanel(api);
    const operations = cardOf(element, "Betrieb");
    await waitFor(".rcs-admin-status", operations);

    expect(operations.textContent).toContain(german["admin.statusLanguage"]);
    expect(operations.textContent).toContain("en / de");
  });
});

describe("Status card names the version (K-097)", () => {
  it("shows the version of the service from the status", async () => {
    // A single source: the number comes from package.json via /api/admin/status and
    // stands in the "Betrieb" card next to alias and documents.
    const { api } = failingApi({});
    const element = await openPanel(api);
    const operations = cardOf(element, "Betrieb");
    await waitFor(".rcs-admin-status", operations);
    const text = operations.querySelector(".rcs-admin-status")!.textContent ?? "";
    expect(text).toContain(german["admin.statusVersion"]);
    expect(text).toContain(statusResponse.version);
  });
});

describe("Loading errors in the administration (K-012)", () => {
  it("names an error of the operational state and loads again on request", async () => {
    // Before, "Suche laeuft ..." stood there — a statement that never becomes
    // true on an error.
    const { api, calls } = failingApi({ status: new ApiError(500, "broken"), afterRetry: true });
    const element = await openPanel(api);
    const operations = cardOf(element, "Betrieb");
    await waitFor(".rcs-admin-msg--error", operations);

    const message = operations.querySelector(".rcs-admin-msg--error")!;
    expect(message.textContent).toContain(german["admin.statusLoadFailed"]);
    expect(message.textContent, "no 'laeuft' any more").not.toContain(german["app.loading"]);
    const retry = [...message.querySelectorAll("button")].find(
      (button) => button.textContent === german["admin.retry"],
    );
    expect(retry, "the button 'Erneut versuchen' stands at the message").toBeTruthy();

    retry!.click();
    await flush();
    expect(calls.status, "the second fetch runs").toBeGreaterThan(1);
    await waitFor(".rcs-admin-status", operations);
    expect(operations.querySelector(".rcs-admin-msg--error"), "the message disappears").toBeNull();
  });

  it("names an error of the provider list instead of 'no profile'", async () => {
    const { api } = failingApi({ providers: new ApiError(500, "broken") });
    const element = await openPanel(api);
    const agent = cardOf(element, "Agent");
    await waitFor(".rcs-admin-msg--error", agent);
    const message = agent.querySelector(".rcs-admin-msg--error")!;
    expect(message.textContent).toContain(german["admin.providerLoadFailed"]);
    expect(agent.textContent, "no longer 'Noch kein Anbieterprofil'").not.toContain(german["admin.providerEmpty"]);
  });

  it("stays silent without the role (403)", async () => {
    // A missing administrator role is no error of the view; a non-administrator
    // does not see the card anyway. But it must then also not claim
    // "no profile" or "search running".
    const { api } = failingApi({ status: new ApiError(403, "no permission"), providers: new ApiError(403, "no permission") });
    const element = await openPanel(api);
    await flush();
    expect(element.querySelector(".rcs-admin-msg--error"), "no error message on 403").toBeNull();
    expect(element.textContent, "no 'no profile' on 403").not.toContain(german["admin.providerEmpty"]);
    expect(element.textContent, "no 'Suche laeuft' on 403").not.toContain(german["app.loading"]);
  });

  it("reports a failed reload even when a table already stands", async () => {
    // The error branch lay behind the status branch: if the connection broke after the
    // first success, the old state stood there without a message (finding of the
    // cold review).
    const { api, calls } = failingApi({ statusFailsAfterFirst: true });
    const element = await openPanel(api);
    const operations = cardOf(element, "Betrieb");
    await waitFor(".rcs-admin-status", operations);
    expect(calls.status, "the first fetch was successful").toBe(1);

    const refreshButton = [...operations.querySelectorAll("button")].find(
      (button) => button.textContent === german["admin.statusRefresh"],
    ) as HTMLButtonElement;
    refreshButton.click();
    await flush();

    await waitFor(".rcs-admin-msg--error", operations);
    expect(operations.querySelector(".rcs-admin-msg--error")!.textContent).toContain(german["admin.statusLoadFailed"]);
    expect(operations.querySelector(".rcs-admin-status"), "the old table stays standing").not.toBeNull();
  });
});

describe("Provider profile: context window and removing the key (K-012)", () => {
  it("shows the context window of the profile in the form", async () => {
    const { api } = failingApi({});
    const element = await openPanel(api);
    const agent = cardOf(element, "Agent");
    (await waitFor(".rcs-admin-provider", agent)).querySelector<HTMLButtonElement>("button.rcs-link")!;
    const edit = [...agent.querySelectorAll("button")].find(
      (button) => button.textContent === german["admin.providerEdit"],
    ) as HTMLButtonElement;
    edit.click();
    await flush();
    const field = await waitFor("#rcs-provider-contextwindow", agent);
    expect((field as HTMLInputElement).value).toBe("262144");
  });

  it("removes the key only after asking again, and only that key", async () => {
    const saved: Array<{ id: string; input: Record<string, unknown> }> = [];
    const { api } = failingApi({ saved });
    const element = await openPanel(api);
    const agent = cardOf(element, "Agent");
    await waitFor(".rcs-admin-provider", agent);
    const edit = [...agent.querySelectorAll("button")].find(
      (button) => button.textContent === german["admin.providerEdit"],
    ) as HTMLButtonElement;
    edit.click();
    await flush();

    // The first click only asks; nothing is saved.
    const remove = [...agent.querySelectorAll("button")].find(
      (button) => button.textContent === german["admin.providerKeyRemove"],
    ) as HTMLButtonElement;
    expect(remove, "the button stands at the key field").toBeTruthy();
    remove.click();
    await flush();
    expect(saved, "nothing is saved without asking again").toHaveLength(0);
    expect(agent.textContent).toContain(german["admin.providerKeyRemoveConfirm"]);

    // The second click removes the key: apiKey null, otherwise unchanged.
    const confirm = [...agent.querySelectorAll("button")].find(
      (button) => button.textContent === german["admin.providerKeyRemove"],
    ) as HTMLButtonElement;
    confirm.click();
    await flush();
    expect(saved).toHaveLength(1);
    expect(saved[0]!.id).toBe("example");
    expect(saved[0]!.input.apiKey, "exactly the key is reset").toBeNull();
    // Only the key goes along: unsaved changes to the form
    // must not travel with the removal (finding of the cold review).
    expect(Object.keys(saved[0]!.input).sort(), "no other field goes along").toEqual(["apiKey", "id", "name"]);
    await waitFor('[role="status"]', agent);
    expect(agent.textContent).toContain(german["admin.providerKeyRemoved"]);
  });
});

describe("Description and selection (K-026)", () => {
  const labels = {
    effect: "Wirkung",
    when: "Wann eine Änderung greift",
    typical: "Typische Werte",
    limits: "Nebenwirkungen und Grenzen",
  };
  const roomTypes: SettingsItem = {
    key: "index.roomTypes",
    env: "RCSEARCH_INDEX_ROOM_TYPES",
    kind: "list",
    section: "index",
    description: `Wirkung: Sie bestimmt die Raumtypen. Wann eine Änderung greift: Nach einer Neuindexierung. Typische Werte: c,p,d. Nebenwirkungen und Grenzen: Direktnachrichten bleiben privat.`,
    value: "c,p,d",
    locked: false,
    options: [
      { value: "c", label: "Kanal" },
      { value: "p", label: "Private Gruppe" },
      { value: "d", label: "Direktnachricht" },
    ],
  };

  it("shows the four parts of the description one below the other", () => {
    const element = show(baseProps({ items: [roomTypes], draft: { "index.roomTypes": "c,p,d" } }));
    const text = element.querySelector("#rcs-setting-index-roomTypes-desc")?.textContent ?? "";
    for (const label of Object.values(labels)) expect(text).toContain(label);
    expect(element.querySelectorAll('[data-desc-part]').length).toBe(4);
  });

  it("shows a list as captioned boxes with the stored values", () => {
    const element = show(baseProps({ items: [roomTypes], draft: { "index.roomTypes": "c,p" } }));
    const boxes = element.querySelectorAll<HTMLInputElement>('input[type="checkbox"][data-list-value]');
    expect([...boxes].map((box) => box.getAttribute("data-list-value"))).toEqual(["c", "p", "d"]);
    expect([...boxes].map((box) => box.checked)).toEqual([true, true, false]);
    expect(element.querySelector('label[for="rcs-setting-index-roomTypes-d"]')?.textContent).toBe("Direktnachricht");
    // The comma text as an input field has disappeared.
    expect(element.querySelector("#rcs-setting-index-roomTypes")).toBeNull();
  });

  it("reports a change to the list as comma text", () => {
    const onChange = vi.fn();
    const element = show(baseProps({ items: [roomTypes], onChange, draft: { "index.roomTypes": "c,p,d" } }));
    const box = element.querySelector<HTMLInputElement>("#rcs-setting-index-roomTypes-d");
    box!.checked = false;
    box!.dispatchEvent(new Event("change", { bubbles: true }));
    expect(onChange).toHaveBeenCalledWith("index.roomTypes", "c,p");
  });

  it("shows a value outside the schema as a box that can be unticked", () => {
    const element = show(baseProps({ items: [roomTypes], draft: { "index.roomTypes": "c,x" } }));
    const box = element.querySelector<HTMLInputElement>('#rcs-setting-index-roomTypes-x');
    expect(box?.checked).toBe(true);
    expect(element.querySelector('label[for="rcs-setting-index-roomTypes-x"]')?.textContent).toBe(
      "nicht im Schema: x",
    );
  });

  it("locks the last ticked box so that no empty list comes into being", () => {
    const element = show(baseProps({ items: [roomTypes], draft: { "index.roomTypes": "c" } }));
    expect(element.querySelector<HTMLInputElement>("#rcs-setting-index-roomTypes-c")?.disabled).toBe(true);
    expect(element.querySelector<HTMLInputElement>("#rcs-setting-index-roomTypes-p")?.disabled).toBe(false);
  });

  it("captions the values of a selection list instead of showing only the short form", () => {
    const mode: SettingsItem = {
      key: "ui.displayMode",
      env: "RCSEARCH_UI_DISPLAY_MODE",
      kind: "string",
      section: "general",
      value: "home",
      locked: false,
      options: [
        { value: "home", label: "Startseite (home)" },
        { value: "overlay", label: "Überlagerung (overlay)" },
      ],
    };
    const element = show(baseProps({ items: [mode], draft: { "ui.displayMode": "home" } }));
    const select = element.querySelector<HTMLSelectElement>("#rcs-setting-ui-displayMode");
    expect([...select!.options].map((option) => option.textContent)).toEqual(["Startseite (home)", "Überlagerung (overlay)"]);
    expect([...select!.options].map((option) => option.value)).toEqual(["home", "overlay"]);
  });
});

describe("Infrastructure connection card (K-029)", () => {
  const response: SettingsResponse = {
    sections: ["search", "operations"],
    items: [
      {
        key: "search.pageSize",
        env: "RCSEARCH_SEARCH_PAGE_SIZE",
        kind: "number",
        section: "search",
        value: "25",
        locked: false,
        source: "default",
      },
      {
        key: "server.port",
        env: "RCSEARCH_PORT",
        kind: "number",
        section: "operations",
        value: "8099",
        locked: true,
        infra: true,
        source: "env",
      },
      {
        key: "mongo.url",
        env: "RCSEARCH_MONGO_URL",
        kind: "string",
        section: "operations",
        value: "mongodb://127.0.0.1:27017/?directConnection=true",
        locked: false,
        infra: true,
        source: "default",
      },
      {
        key: "opensearch.password",
        env: "RCSEARCH_OPENSEARCH_PASSWORD",
        kind: "secret",
        section: "operations",
        value: "streng-geheim",
        locked: false,
        secretSet: true,
        infra: true,
        source: "store",
      },
    ],
  };

  async function openInfra(): Promise<HTMLElement> {
    const { api } = panelApi(response);
    const element = document.createElement("div");
    document.body.appendChild(element);
    host = element;
    render(h(AdminPanel, { api, t, basePath: "/rc-search", language: "de" }), element);
    await waitFor("#rcs-setting-search-pageSize", element);
    return element;
  }

  it("shows the connection as a table and offers no input field for it", async () => {
    const element = await openInfra();
    const card = cardOf(element, german["admin.infra.title"]);
    expect(card.querySelector("table"), "a table").not.toBeNull();
    expect(card.querySelectorAll("input, select, textarea"), "no input field").toHaveLength(0);
    // The same statement at the card's interface: the connection is no
    // product setting and appears in no form card.
    expect(element.querySelector("#rcs-setting-server-port")).toBeNull();
    expect(element.querySelector("#rcs-setting-mongo-url")).toBeNull();
  });

  it("names the value and its origin per row", async () => {
    const element = await openInfra();
    const card = cardOf(element, german["admin.infra.title"]);
    const row = (key: string): HTMLElement => {
      const found = card.querySelector<HTMLElement>(`[data-infra-key="${key}"]`);
      if (found === null) throw new Error(`row ${key} is missing`);
      return found;
    };
    expect(row("mongo.url").textContent).toContain("mongodb://127.0.0.1:27017/?directConnection=true");
    expect(row("mongo.url").textContent).toContain(german["admin.infra.origin.default"]);
    expect(row("server.port").textContent).toContain("8099");
    expect(row("server.port").textContent).toContain(german["admin.infra.origin.env"]);
    // And the variable by name: otherwise the operator would have to look it up.
    expect(row("server.port").textContent).toContain("RCSEARCH_PORT");
  });

  it("shows a password only as a mask, never the stored value", async () => {
    const element = await openInfra();
    const card = cardOf(element, german["admin.infra.title"]);
    const row = card.querySelector<HTMLElement>('[data-infra-key="opensearch.password"]')!;
    expect(row.textContent).toContain(german["admin.infra.masked"]);
    expect(row.textContent).toContain(german["admin.infra.origin.store"]);
    expect(row.textContent, "no plaintext").not.toMatch(/streng-geheim/);
    expect(row.querySelector("input")).toBeNull();
  });
});

describe("Metrics in the operations card (K-028)", () => {
  it("names the path and how it is reachable, instead of a link into nowhere", async () => {
    // Since K-028 the endpoint demands a token or an administrator session.
    // A plain link cannot do that: a navigation sends neither
    // X-User-Id nor Authorization. That is why the hint stands there.
    const { api } = failingApi({});
    const element = await openPanel(api);
    const operations = cardOf(element, "Betrieb");
    const expected = german["admin.metricsHint"].split("{path}").join("/rc-search/metrics");
    expect(operations.textContent, "the hint names path and access route").toContain(expected);
    const links = [...operations.querySelectorAll("a")].map((link) => link.getAttribute("href") ?? "");
    expect(links.some((href) => href.endsWith("/metrics")), "no link to the protected path").toBe(false);
  });
});

describe("Multiline field (K-034)", () => {
  const prompt: SettingsItem = {
    key: "agent.systemPrompt",
    env: "RCSEARCH_AGENT_SYSTEM_PROMPT",
    kind: "string",
    multiline: true,
    section: "agent",
    value: "line one\nline two",
    locked: false,
  };
  const steps: SettingsItem = {
    key: "agent.maxSteps",
    env: "RCSEARCH_AGENT_MAX_STEPS",
    kind: "number",
    section: "agent",
    value: "6",
    locked: false,
  };

  it("renders a text field of at least eight rows that keeps the line breaks", () => {
    const element = show(baseProps({ items: [steps, prompt], draft: {} }));
    const field = element.querySelector<HTMLTextAreaElement>("#rcs-setting-agent-systemPrompt");
    expect(field, "a text field instead of a single-line field").not.toBeNull();
    expect(field?.tagName).toBe("TEXTAREA");
    expect(field?.rows, "at least eight rows").toBeGreaterThanOrEqual(8);
    expect(field?.value).toBe("line one\nline two");
    // A single-line field stays an input.
    expect(element.querySelector("#rcs-setting-agent-maxSteps")?.tagName).toBe("INPUT");
  });

  it("gives the multiline field a full row of its own below the single-line ones", () => {
    // The field stands before the single-line ones in the array; it is rendered
    // after them — so the visual order is also the keyboard order.
    const element = show(baseProps({ items: [prompt, steps], draft: {} }));
    const boxes = [...element.querySelectorAll(".rcs-admin-grid > .rcs-admin-item")];
    expect(boxes.map((box) => box.getAttribute("data-key"))).toEqual(["agent.maxSteps", "agent.systemPrompt"]);
    expect(boxes[1]?.classList.contains("rcs-admin-item--wide")).toBe(true);
    expect(boxes[0]?.classList.contains("rcs-admin-item--wide")).toBe(false);
  });

  it("reports every input upwards unchanged, including a line break", () => {
    const seen: Array<[string, string]> = [];
    const element = show(
      baseProps({ items: [prompt], draft: {}, onChange: (key, value) => seen.push([key, value]) }),
    );
    const field = element.querySelector<HTMLTextAreaElement>("#rcs-setting-agent-systemPrompt") as HTMLTextAreaElement;
    field.value = "a\nb";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    expect(seen).toEqual([["agent.systemPrompt", "a\nb"]]);
  });
});

describe("Operations: running first build (K-100)", () => {
  it("shows progress and index of the build that the indexer runs", async () => {
    // The build is started by the indexer, not by this view; the card shows it
    // anyway, because otherwise "0 documents" would look like an error.
    const { api } = failingApi({});
    (api as unknown as { adminStatus: () => Promise<unknown> }).adminStatus = async () => ({
      ...statusResponse,
      build: {
        owner: "host:1",
        stage: "backfill",
        index: "rcsearch-messages-v1",
        indexed: 1234,
        total: 5678,
        startedAt: "2026-12-05T20:00:00.000Z",
        heartbeatAt: "2026-12-05T20:00:05.000Z",
      },
    });
    const element = await openPanel(api);
    const operations = cardOf(element, "Betrieb");
    await waitFor(".rcs-admin-progresswrap", operations);

    expect(operations.textContent).toContain("1234");
    expect(operations.textContent).toContain("5678");
    expect(operations.textContent).toContain("rcsearch-messages-v1");
  });
});
