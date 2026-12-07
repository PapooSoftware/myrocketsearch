// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Pure helpers of the administration: grouping by section, the values actually
 * changed when saving a card, the provider form and the
 * representation of rebuild and operating state.
 *
 * Without DOM access, so the rules stay testable without a browser
 * (`test/web/admin-model.test.ts`). The view itself lives in `panel.tsx`.
 */

import type { AdminStatus, ProviderProfile, SettingsItem } from "../api.ts";

/** One entry of an enumeration: value, set? The word for it lives in web/i18n (K-026). */
export interface ListChoice {
  value: string;
  checked: boolean;
  /** Stored, but not in the schema: only deselectable, without a word for it. */
  unknown?: boolean;
}

/**
 * The enumeration of a setting as checkboxes (K-026).
 *
 * What is stored remains the comma text. A value that the schema does not (or
 * no longer) carry gets its own checkbox: otherwise it would be invisible and
 * could never be removed again, while the service rejects it on save.
 */
export function listChoices(value: string, options: readonly { value: string }[]): ListChoice[] {
  const chosen = value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const known = new Set(options.map((option) => option.value));
  const choices: ListChoice[] = options.map((option) => ({ value: option.value, checked: chosen.includes(option.value) }));
  for (const entry of chosen) {
    if (!known.has(entry)) choices.push({ value: entry, checked: true, unknown: true });
  }
  return choices;
}

/**
 * Switch a checkbox on or off and return the new comma text (K-026).
 *
 * A deselected value disappears, a newly set one is appended at the back. The
 * existing sequence is thereby preserved; an added value stands at
 * the end.
 */
export function toggleListValue(value: string, option: string, checked: boolean): string {
  const kept = value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && entry !== option);
  if (checked) kept.push(option);
  return kept.join(",");
}

export interface SettingsGroup {
  section: string;
  items: SettingsItem[];
}

/**
 * Sections in the order the service names; a section it does not
 * carry is appended (a new key should be visible, not disappear).
 */
export function groupSettings(items: SettingsItem[], sections: string[]): SettingsGroup[] {
  const groups: SettingsGroup[] = [];
  const seen = new Set<string>();
  const collect = (section: string): void => {
    if (seen.has(section)) return;
    const inSection = items.filter((entry) => entry.section === section);
    if (inSection.length === 0) return;
    seen.add(section);
    groups.push({ section, items: inSection });
  };
  for (const section of sections) collect(section);
  for (const entry of items) collect(entry.section);
  return groups;
}

/** The settings that do not belong to the infrastructure connection: they form the form cards. */
export function productItems(items: SettingsItem[]): SettingsItem[] {
  return items.filter((entry) => entry.infra !== true);
}

/** One row of the "Infrastructure connection" table (K-029). */
export interface InfraRow {
  key: string;
  /** Name of the environment variable that sets or would set the value. */
  env: string;
  /** Display value; always empty for a secret. */
  value: string;
  /** Where the value comes from: environment variable, store or default. */
  source: "env" | "store" | "default";
  /** True if a secret is set: the view shows the mask. */
  masked: boolean;
}

/** Character string in place of a password that sits in an address (K-029). */
const CREDENTIAL_MASK = "••••••";

/**
 * A password in an address is masked (K-029).
 *
 * `mongo.url` is not a secret in the schema, but as a rule it carries the
 * credentials of the read account (deploy/env.example). The infrastructure
 * table therefore shows user, host and path, but never the password. A user
 * without a password stays as it is: that is none.
 */
export function maskCredentials(value: string): string {
  return value.replace(
    /^([a-z][a-z0-9+.-]*:\/\/)([^/@\s]*)@/i,
    (_match: string, scheme: string, userinfo: string) => {
      const colon = userinfo.indexOf(":");
      if (colon < 0) return `${scheme}${userinfo}@`;
      return `${scheme}${userinfo.slice(0, colon)}:${CREDENTIAL_MASK}@`;
    },
  );
}

/**
 * The rows of the infrastructure table, in the order of the service.
 *
 * A stored secret never appears, not even as a length: the row
 * carries only `masked`. The value of a secret is therefore empty even
 * when the environment variable sets it. A password in an address is
 * masked.
 */
export function infraRows(items: SettingsItem[]): InfraRow[] {
  return items
    .filter((entry) => entry.infra === true)
    .map((entry) => ({
      key: entry.key,
      env: entry.env,
      value: entry.kind === "secret" ? "" : maskCredentials(entry.value),
      source: entry.source ?? "default",
      masked: entry.kind === "secret" && entry.secretSet === true,
    }));
}

/**
 * The values of a card that differ from the loaded state. Only they
 * go to the service: otherwise one card would write the open changes of
 * another card back to the old state. An empty secret means
 * "do not change" and stays out; numbers go as text, as the
 * interface expects them.
 */

export function changedInCard(
  items: SettingsItem[],
  draft: Record<string, string>,
): Record<string, string | null> {
  const values: Record<string, string | null> = {};
  for (const entry of items) {
    const next = draft[entry.key] ?? entry.value;
    const text = String(next);
    if (entry.kind === "secret" && text.length === 0) continue;
    // An emptied multi-line field means "back to the default" (K-034):
    // an empty text field would be an empty system prompt, not the default.
    // That also applies when an empty value is already stored — otherwise there
    // would be no way back to the default text.
    if (entry.multiline === true && text.length === 0) {
      values[entry.key] = null;
      continue;
    }
    // An emptied number field must not go as empty text: the service
    // reads Number("") as 0 and would silently write a zero (for example in
    // index.batchSize). Empty here means "not changed".
    if ((entry.kind === "number" || entry.kind === "decimal") && text.trim().length === 0) continue;
    // An enumeration without a value is invalid ("at least one entry"). Whoever
    // deselects all checkboxes has changed nothing, not stored an empty
    // list; the service would reject the empty text with 400.
    if (entry.kind === "list" && text.trim().length === 0) continue;
    if (text !== entry.value) values[entry.key] = text;
  }
  return values;
}

export interface ProviderForm {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  external: boolean;
  timeoutMs: string;
  contextWindow: string;
  maxTokens: string;
  temperature: string;
}

export const EMPTY_PROVIDER_FORM: ProviderForm = {
  id: "",
  name: "",
  baseUrl: "",
  model: "",
  apiKey: "",
  external: false,
  timeoutMs: "",
  contextWindow: "",
  maxTokens: "",
  temperature: "",
};

function textOf(value: number | undefined): string {
  return value === undefined ? "" : String(value);
}

/** A profile into the form: the key is never shown, only its existence. */
export function providerToForm(profile: ProviderProfile): ProviderForm {
  return {
    id: profile.id,
    name: profile.name,
    baseUrl: profile.baseUrl ?? "",
    model: profile.model ?? "",
    apiKey: "",
    external: profile.external,
    timeoutMs: textOf(profile.timeoutMs),
    contextWindow: textOf(profile.contextWindow),
    maxTokens: textOf(profile.maxTokens),
    temperature: textOf(profile.temperature),
  };
}

/**
 * The body for creating and changing. ID, name and external always go along;
 * ID and name must not be emptied.
 *
 * For the remaining fields the contract of the service applies (src/admin/providers.ts):
 * if a field is missing, the stored value remains; `null` explicitly resets
 * it. An empty text counts there as "not set" — therefore an
 * emptied field is sent as `null`, otherwise it could never be emptied. A field
 * that never had a value does not go along at all.
 *
 * The key is the exception: its field is never prefilled, empty there
 * necessarily means "not changed" and must not trigger a deletion. It is removed
 * only explicitly via `clearApiKey` (separate button with a confirm prompt, K-012); then
 * exclusively `apiKey: null` goes out — no other field, so that on
 * removal no unsaved change of the form travels along and a
 * key typed next to it does not silently take the place of the old one.
 */
export function providerPayload(
  form: ProviderForm,
  original?: ProviderProfile,
  options: { clearApiKey?: boolean } = {},
): Record<string, unknown> {
  if (options.clearApiKey === true && original?.apiKeySet === true) {
    return { id: original.id, name: original.name, apiKey: null };
  }
  const payload: Record<string, unknown> = {
    id: form.id.trim(),
    name: form.name.trim(),
    external: form.external,
  };
  const clearable = [
    ["baseUrl", original?.baseUrl],
    ["model", original?.model],
    ["timeoutMs", original?.timeoutMs],
    ["contextWindow", original?.contextWindow],
    ["maxTokens", original?.maxTokens],
    ["temperature", original?.temperature],
  ] as const;
  for (const [field, previous] of clearable) {
    const value = form[field].trim();
    if (value.length > 0) payload[field] = value;
    else if (previous !== undefined) payload[field] = null;
  }
  if (form.apiKey.length > 0) payload.apiKey = form.apiKey;
  return payload;
}

export interface ProviderFormCheck {
  ok: boolean;
  errors: Record<string, string>;
}

const PROVIDER_ID = /^[a-z0-9][a-z0-9-]*$/;

function numberInRange(value: string, min: number, max: number): boolean {
  const parsed = Number(value);
  return value.trim().length > 0 && Number.isFinite(parsed) && parsed >= min && parsed <= max;
}

/**
 * Validation before submitting; the same limits as in the service
 * (`src/admin/providers.ts`), so that a typo in the form is noticed
 * and does not only come back as a 400. When changing, the ID stays fixed and a
 * missing base address is allowed (partial update).
 */
export function providerFormValid(form: ProviderForm, options: { editing?: boolean } = {}): ProviderFormCheck {
  const errors: Record<string, string> = {};
  const editing = options.editing === true;
  const id = form.id.trim();
  if (!editing) {
    if (id.length === 0) errors.id = "admin.err.providerId";
    else if (!PROVIDER_ID.test(id) || id === "default") errors.id = "admin.err.providerId";
  }
  if (form.name.trim().length === 0) errors.name = "admin.err.providerName";
  if (!editing && form.model.trim().length === 0) errors.model = "admin.err.providerModel";
  const baseUrl = form.baseUrl.trim();
  if (!editing || baseUrl.length > 0) {
    let parsed: URL | undefined;
    try {
      parsed = new URL(baseUrl);
    } catch {
      parsed = undefined;
    }
    if (parsed === undefined || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
      errors.baseUrl = "admin.err.providerBaseUrl";
    } else if (parsed.username !== "" || parsed.password !== "") {
      // https://user:password@gateway/v1 would land in plain text in the store and
      // in the response of the administration; the key belongs in apiKey.
      errors.baseUrl = "admin.err.providerBaseUrlCredentials";
    }
  }
  if (form.timeoutMs.trim().length > 0 && !numberInRange(form.timeoutMs, 1000, 600_000)) {
    errors.timeoutMs = "admin.err.providerTimeout";
  }
  // The same limit as in the service (1 to 10,000,000 tokens). The field is
  // optional: empty means "not set" and leaves the default to the provider.
  if (form.contextWindow.trim().length > 0 && !numberInRange(form.contextWindow, 1, 10_000_000)) {
    errors.contextWindow = "admin.err.providerContextWindow";
  }
  if (form.maxTokens.trim().length > 0 && !numberInRange(form.maxTokens, 1, 1_000_000)) {
    errors.maxTokens = "admin.err.providerMaxTokens";
  }
  if (form.temperature.trim().length > 0 && !numberInRange(form.temperature, 0, 2)) {
    errors.temperature = "admin.err.providerTemperature";
  }
  return { ok: Object.keys(errors).length === 0, errors };
}

export interface ReindexView {
  state: "idle" | "running" | "done" | "error";
  index?: string;
  indexed: number;
  total: number;
  percent: number;
  /** First line, shortened — for the display. */
  error?: string;
  /** Full wording — belongs in the browser log, not on the page. */
  fullError?: string;
}

/** Length of the error message that stands on the page. */
const MAX_ERROR_CHARS = 200;

/**
 * The wording of the service names internals (index names, hosts). On the page
 * therefore only the first line stands, shortened; the rest stays in the log.
 */
function trimError(text: string): string {
  const firstLine = (text.split("\n")[0] ?? text).trim();
  return firstLine.length > MAX_ERROR_CHARS ? `${firstLine.slice(0, MAX_ERROR_CHARS - 1)}…` : firstLine;
}

/** The state of the rebuild as simple states for the display. */
export function reindexView(job: AdminStatus["reindex"]): ReindexView {
  if (job === null || job === undefined) return { state: "idle", indexed: 0, total: 0, percent: 0 };
  const indexed = job.indexed ?? 0;
  const total = job.total ?? 0;
  const percent = total > 0 ? Math.min(100, Math.max(0, Math.round((indexed / total) * 100))) : 0;
  const base = {
    ...(job.index !== undefined ? { index: job.index } : {}),
    indexed,
    total,
    percent,
  };
  if (job.error !== undefined && job.error.length > 0) {
    return { ...base, state: "error", error: trimError(job.error), fullError: job.error };
  }
  if (job.running) return { ...base, state: "running" };
  if (job.index !== undefined) return { ...base, state: "done" };
  return { state: "idle", indexed: 0, total: 0, percent: 0 };
}

/**
 * Must the card reload the progress? Yes, as soon as the service reports a run
 * — even if it was not started in this view (reload,
 * second tab). Without this information the bar would stand still while the run
 * continues.
 */
export function shouldPollReindex(job: AdminStatus["reindex"]): boolean {
  return job !== null && job !== undefined && job.running === true;
}

/**
 * Must the card reload the progress? The first build (K-100) runs in the
 * indexer, not in this view: without reloading the bar would stand still.
 */
export function shouldPollBuild(build: AdminStatus["build"]): boolean {
  return build !== null && build !== undefined;
}
