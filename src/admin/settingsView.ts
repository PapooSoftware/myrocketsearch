// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The settings table as a view for the administration (plan section 9).
 *
 * One source: `SETTINGS` from src/config/schema.ts. The interface is therefore
 * generic — a new setting key appears without a form row of its own. Secrets are
 * reported only as "set/not set"; values set through an environment variable are
 * locked and rejected in a PUT.
 */

import { SETTINGS, isInfraKey, type SettingOption, type SettingSpec } from "../config/schema.ts";
import { RETIRED_KEYS, envValue, lockedKeys, saveSetting, sectionOf, validateSetting } from "../config/settings.ts";
import type { SettingsStore } from "../config/store.ts";
import { ERROR_CODES, HttpError } from "../http/errors.ts";

export interface SettingsItem {
  key: string;
  env: string;
  kind: SettingSpec["kind"];
  /** Stable id of the section; the interface translates it (admin.section.<id>). */
  section: string;
  /** Display value; empty for secrets. */
  value: string;
  /** True when an environment variable determines the value. */
  locked: boolean;
  options?: readonly SettingOption[];
  /** Secrets only: is a value stored? */
  secretSet?: boolean;
  /** Multiline text: the administration renders a text area (K-034). */
  multiline?: boolean;
  /** Infrastructure binding: read-only, only via the environment (K-029). */
  infra?: boolean;
  /** Where the displayed value comes from (K-029). Without value for secrets. */
  source: "env" | "store" | "default";
}

/**
 * The sections in the order of plan section 9. Ids, not words: the interface
 * turns them into a heading in the person's language (admin.section.<id>).
 */
export const SECTION_ORDER = ["general", "index", "search", "filters", "agent", "saved", "privacy", "operations"] as const;

function valueOf(spec: SettingSpec, env: NodeJS.ProcessEnv, store: SettingsStore): SettingsItem {
  const fromEnv = envValue(env, spec.env);
  const locked = fromEnv !== undefined && fromEnv !== "";
  const multiline = spec.multiline === true ? { multiline: true as const } : {};
  const infra = spec.infra === true ? { infra: true as const } : {};
  const stored = store.get(spec.key);
  // The source follows the same order as loadSettings: environment, store,
  // default. The infrastructure table names it, so that it is visible whether a
  // value comes from compose or is still the default.
  const source: SettingsItem["source"] = locked ? "env" : stored !== undefined ? "store" : "default";
  if (spec.kind === "secret") {
    return {
      key: spec.key,
      env: spec.env,
      kind: spec.kind,
      section: sectionOf(spec.key),
      value: "",
      locked,
      ...(spec.options ? { options: spec.options } : {}),
      secretSet: locked || stored !== undefined,
      ...infra,
      source,
    };
  }
  let value: string;
  if (locked) value = fromEnv as string;
  else value = stored ?? spec.fallback ?? "";
  return {
    key: spec.key,
    env: spec.env,
    kind: spec.kind,
    section: sectionOf(spec.key),
    value,
    locked,
    ...(spec.options ? { options: spec.options } : {}),
    ...multiline,
    ...infra,
    source,
  };
}

export function describeSettings(env: NodeJS.ProcessEnv, store: SettingsStore): { items: SettingsItem[]; sections: string[] } {
  return {
    sections: [...SECTION_ORDER],
    items: SETTINGS.map((spec) => valueOf(spec, env, store)),
  };
}

/**
 * Value from the body as text for the store (K-012).
 *
 * The administration sends what the form has: a number field a number, a switch
 * a boolean, a multi-select a list. Text stays valid unchanged — existing
 * callers keep sending text.
 */
function textOf(spec: SettingSpec, value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value) && (spec.kind === "number" || spec.kind === "decimal")) {
    return String(value);
  }
  if (typeof value === "boolean" && spec.kind === "boolean") return value ? "true" : "false";
  if (Array.isArray(value) && spec.kind === "list") {
    const items = value.map((entry) => {
      if (typeof entry === "string") return entry;
      if (typeof entry === "number" && Number.isFinite(entry)) return String(entry);
      throw new HttpError(400, `${spec.key}: a list entry must be text or a number.`, ERROR_CODES.invalidField);
    });
    // The store separates lists by commas: an entry containing a comma would
    // become two entries (as with auth.adminRoles) — more would be stored than
    // was selected.
    if (items.some((entry) => entry.includes(","))) {
      throw new HttpError(400, `${spec.key}: a list entry may not contain a comma.`, ERROR_CODES.invalidField);
    }
    return items.join(",");
  }
  throw new HttpError(400, `${spec.key}: the value must be text.`, ERROR_CODES.invalidField);
}

/**
 * Writes several values. First all are checked; only when none is objected to
 * is anything written. Locked and unknown keys yield 409/400, the
 * infrastructure binding 400 (K-029).
 */
export function applySettings(
  env: NodeJS.ProcessEnv,
  store: SettingsStore,
  values: Record<string, unknown>,
  secretKey?: string,
): void {
  const locked = lockedKeys(env);
  const errors: string[] = [];
  const accepted: Array<[string, string | null]> = [];
  let lockedHit = false;
  let infraHit = false;
  let unknownHit = false;
  for (const [key, raw] of Object.entries(values)) {
    // Before the lock: an infrastructure setting is always 400, not 409, and
    // the message names the only way instead of "locked by a variable".
    if (isInfraKey(key)) {
      infraHit = true;
      errors.push(
        `${key}: belongs to the infrastructure binding and is read-only here. ` +
          `Change it through compose or the environment variable; the service reads the value at start, so a restart is needed. ` +
          `An earlier stored value stays in the store and applies again once the variable is gone.`,
      );
      continue;
    }
    if (locked.has(key)) {
      lockedHit = true;
      errors.push(`${key}: locked by an environment variable (${key}).`);
      continue;
    }
    const spec = SETTINGS.find((entry) => entry.key === key);
    if (!spec) {
      // A cached administration bundle may still send a key the schema retired
      // (src/config/settings.ts). It is dropped, exactly as it is dropped on
      // load, and it does not take the neighbouring values down with it.
      if (RETIRED_KEYS.has(key)) continue;
      unknownHit = true;
      errors.push(`${key}: unknown key.`);
      continue;
    }
    // null means "back to the default" (K-034), as with the provider profiles.
    // A secret is not silently deleted by it — there is no caller for that, and a
    // loss would be silent.
    if (raw === null) {
      if (spec.kind === "secret") {
        errors.push(`${key}: null is not allowed for a secret.`);
        continue;
      }
      accepted.push([key, null]);
      continue;
    }
    let value: string;
    try {
      value = textOf(spec, raw);
    } catch (error) {
      errors.push((error as Error).message);
      continue;
    }
    // An empty secret means "do not change", not delete.
    if (spec.kind === "secret" && value.length === 0) continue;
    // An emptied multiline text also means "default" (K-034), even when a caller
    // sends empty text instead of null.
    if (spec.multiline === true && value.length === 0) {
      accepted.push([key, null]);
      continue;
    }
    try {
      validateSetting(key, value);
    } catch (error) {
      errors.push((error as Error).message);
      continue;
    }
    accepted.push([key, value]);
  }
  if (errors.length > 0) {
    // An infrastructure setting makes the request invalid (400), even when a key
    // locked by an environment variable stands next to it: the lock is a state
    // conflict (409) only among product keys.
    //
    // The code names the reason that the interface shows in its language: the
    // binding, the lock by the environment variable, the unknown key (then the
    // setting is the problem, not the value) or the rejected value.
    const code = infraHit
      ? ERROR_CODES.settingsReadOnly
      : lockedHit
        ? ERROR_CODES.settingsLocked
        : unknownHit && accepted.length === 0
          ? ERROR_CODES.unknownSetting
          : ERROR_CODES.invalidSettingValue;
    throw new HttpError(lockedHit && !infraHit ? 409 : 400, errors.join(" "), code);
  }
  for (const [key, value] of accepted) {
    if (value === null) store.delete(key);
    else saveSetting(store, key, value, secretKey);
  }
}
