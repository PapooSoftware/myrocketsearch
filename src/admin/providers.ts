// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Provider profiles for the agent search.
 *
 * This file creates, changes and deletes profiles and hands them out for one
 * call (`connection()`). The connection itself (tool calls, streaming) lives in
 * src/agent/provider.ts; the administration's test button really calls it via
 * `testProfile()`.
 *
 * Secrets: the API key AND the value of sensitive headers (`Authorization`,
 * `X-API-Key`, `Cookie` …) are stored encrypted with `RCSEARCH_SECRET_KEY` and
 * never leave the service in plain text — the view reports only `***` or "set"
 * for them. The profiles live in the operational state (KV store), not in the
 * settings table.
 */

import type { StateStore } from "../config/store.ts";
import { decryptSecret, encryptSecret } from "../config/secrets.ts";
import { ERROR_CODES, HttpError } from "../http/errors.ts";
import type { ProviderConnection } from "../agent/provider.ts";

const PREFIX = "providers.";
const DEFAULT_KEY = "providers.default";
/** This identifier would be the pointer to the default profile, not a profile. */
const RESERVED_ID = "default";
const MAX_NAME = 200;
const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/** Headers whose value is a secret and is stored encrypted. */
const SENSITIVE_HEADER = /^(authorization|proxy-authorization|x-api-key|api-key|cookie|set-cookie)$/i;
/** Headers that a proxy or HTTP client sets itself. */
const FORBIDDEN_HEADERS = new Set([
  "host",
  "content-length",
  "connection",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "keep-alive",
  "proxy-connection",
]);

/** Profile as the administration sees it: without the key, but with the note that one is set. */
export interface ProviderProfile {
  id: string;
  name: string;
  baseUrl?: string;
  model?: string;
  extraHeaders?: Record<string, string>;
  contextWindow?: number;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  /** "external" means: content leaves your own deployment. */
  external: boolean;
  apiKeySet: boolean;
  isDefault: boolean;
}

interface StoredProfile {
  id: string;
  name: string;
  baseUrl?: string;
  model?: string;
  extraHeaders?: Record<string, string>;
  contextWindow?: number;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  external?: boolean;
  apiKeyEncrypted?: string;
}

export interface ProviderInput {
  id?: unknown;
  name?: unknown;
  baseUrl?: unknown;
  model?: unknown;
  extraHeaders?: unknown;
  contextWindow?: unknown;
  maxTokens?: unknown;
  temperature?: unknown;
  timeoutMs?: unknown;
  external?: unknown;
  /** Plain text; if it is missing, the stored key stays, `null` removes it. */
  apiKey?: unknown;
}

function bad(message: string): HttpError {
  return new HttpError(400, message, ERROR_CODES.invalidField);
}

function validId(id: string): boolean {
  return ID_PATTERN.test(id) && id !== RESERVED_ID;
}

function optionalString(value: unknown, name: string, maxLength = 500): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw bad(`${name} must be text.`);
  const trimmed = value.trim();
  if (trimmed.length > maxLength) throw bad(`${name} is too long (at most ${maxLength} characters).`);
  return trimmed;
}

function optionalNumber(value: unknown, name: string, min: number, max: number): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw bad(`${name} must be between ${min} and ${max}.`);
  }
  return parsed;
}

function optionalHeaders(value: unknown): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) throw bad("extraHeaders must be an object.");
  const headers: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry !== "string") throw bad(`extraHeaders.${key} must be text.`);
    if (/[\r\n]/.test(key) || /[\r\n]/.test(entry)) throw bad(`extraHeaders.${key} contains a line break.`);
    if (FORBIDDEN_HEADERS.has(key.toLowerCase())) {
      throw bad(`extraHeaders.${key} sets a header the client manages itself.`);
    }
    headers[key] = entry;
  }
  return Object.keys(headers).length > 0 ? headers : undefined;
}

function parseStored(text: string | undefined): StoredProfile | undefined {
  if (text === undefined) return undefined;
  try {
    const parsed = JSON.parse(text) as StoredProfile;
    if (typeof parsed.id !== "string" || typeof parsed.name !== "string") return undefined;
    return parsed;
  } catch {
    // A damaged entry must not make the list unusable.
    return undefined;
  }
}

export class ProviderStore {
  readonly #store: StateStore;
  readonly #secretKey: string | undefined;

  constructor(store: StateStore, options: { secretKey?: string } = {}) {
    this.#store = store;
    this.#secretKey = options.secretKey || undefined;
  }

  #defaultId(): string | undefined {
    return this.#store.get(DEFAULT_KEY) ?? undefined;
  }

  #stored(): StoredProfile[] {
    const profiles: StoredProfile[] = [];
    for (const [key, value] of this.#store.list()) {
      if (!key.startsWith(PREFIX) || key === DEFAULT_KEY) continue;
      const parsed = parseStored(value);
      if (parsed) profiles.push(parsed);
    }
    return profiles.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  #view(profile: StoredProfile, defaultId: string | undefined): ProviderProfile {
    const headers = profile.extraHeaders
      ? Object.fromEntries(
          Object.entries(profile.extraHeaders).map(([name, value]) => [
            name,
            SENSITIVE_HEADER.test(name) ? "***" : value,
          ]),
        )
      : undefined;
    return {
      id: profile.id,
      name: profile.name,
      ...(profile.baseUrl ? { baseUrl: profile.baseUrl } : {}),
      ...(profile.model ? { model: profile.model } : {}),
      ...(headers ? { extraHeaders: headers } : {}),
      ...(profile.contextWindow !== undefined ? { contextWindow: profile.contextWindow } : {}),
      ...(profile.maxTokens !== undefined ? { maxTokens: profile.maxTokens } : {}),
      ...(profile.temperature !== undefined ? { temperature: profile.temperature } : {}),
      ...(profile.timeoutMs !== undefined ? { timeoutMs: profile.timeoutMs } : {}),
      external: profile.external === true,
      apiKeySet: profile.apiKeyEncrypted !== undefined,
      isDefault: profile.id === defaultId,
    };
  }

  list(): ProviderProfile[] {
    const defaultId = this.#defaultId();
    return this.#stored().map((profile) => this.#view(profile, defaultId));
  }

  get(id: string): ProviderProfile | undefined {
    if (!validId(id)) return undefined;
    const profile = parseStored(this.#store.get(`${PREFIX}${id}`));
    return profile ? this.#view(profile, this.#defaultId()) : undefined;
  }

  /** The decrypted key for one call; does not leave the process. */
  secret(id: string): string | undefined {
    if (!validId(id)) return undefined;
    const profile = parseStored(this.#store.get(`${PREFIX}${id}`));
    if (!profile?.apiKeyEncrypted) return undefined;
    if (!this.#secretKey) {
      throw new HttpError(409, "A provider key is stored, but RCSEARCH_SECRET_KEY is missing.", ERROR_CODES.secretKeyMissing);
    }
    return decryptSecret(profile.apiKeyEncrypted, this.#secretKey);
  }

  /**
   * The complete profile for one call: key and sensitive headers decrypted.
   * For the process only — the administration still sees the masked view.
   */
  connection(id: string): ProviderConnection | undefined {
    if (!validId(id)) return undefined;
    const profile = parseStored(this.#store.get(`${PREFIX}${id}`));
    if (!profile) return undefined;
    if (!profile.baseUrl) throw new HttpError(409, "The provider profile has no base address.", ERROR_CODES.providerIncomplete);
    if (!profile.model) throw new HttpError(409, "The provider profile has no model name.", ERROR_CODES.providerIncomplete);

    let extraHeaders: Record<string, string> | undefined;
    for (const [name, value] of Object.entries(profile.extraHeaders ?? {})) {
      extraHeaders ??= {};
      if (SENSITIVE_HEADER.test(name)) {
        if (!this.#secretKey) {
          throw new HttpError(409, "RCSEARCH_SECRET_KEY is missing; a sensitive header cannot be decrypted.", ERROR_CODES.secretKeyMissing);
        }
        extraHeaders[name] = decryptSecret(value, this.#secretKey);
      } else {
        extraHeaders[name] = value;
      }
    }

    return {
      id: profile.id,
      name: profile.name,
      baseUrl: profile.baseUrl,
      model: profile.model,
      ...(profile.apiKeyEncrypted !== undefined
        ? { apiKey: this.secret(profile.id) }
        : {}),
      ...(extraHeaders !== undefined ? { extraHeaders } : {}),
      ...(profile.timeoutMs !== undefined ? { timeoutMs: profile.timeoutMs } : {}),
      ...(profile.maxTokens !== undefined ? { maxTokens: profile.maxTokens } : {}),
      ...(profile.contextWindow !== undefined ? { contextWindow: profile.contextWindow } : {}),
      ...(profile.temperature !== undefined ? { temperature: profile.temperature } : {}),
      external: profile.external === true,
    };
  }

  save(input: ProviderInput, options: { create?: boolean } = {}): ProviderProfile {
    const id = optionalString(input.id, "id", 64);
    if (id === undefined || !validId(id)) {
      throw bad(
        RESERVED_ID === id
          ? 'The id "default" is reserved for the default pointer.'
          : "The id must consist of lowercase letters, digits and hyphens, and start with a letter or digit.",
      );
    }
    const existing = parseStored(this.#store.get(`${PREFIX}${id}`));
    // A PUT without `name` is a partial update and keeps the existing name; a
    // creation (`create`) needs one, even if the identifier is already taken —
    // otherwise an accidental POST would overwrite a foreign profile without a
    // name. An empty name counts as missing in both cases.
    const supplied = optionalString(input.name, "name", MAX_NAME);
    const name = supplied || (options.create === true ? undefined : existing?.name) || undefined;
    if (name === undefined) throw bad("name is required.");

    // A PUT without a field keeps the existing value: the administration shows
    // only the general fields, a partial update may not lose baseUrl/model.
    // `null` on the other hand resets the field explicitly, otherwise a stored
    // value could never be cleared (reported by the administration loop).
    const baseUrl = input.baseUrl === null ? undefined : (optionalString(input.baseUrl, "baseUrl") ?? existing?.baseUrl);
    if (baseUrl !== undefined) {
      let parsed: URL;
      try {
        parsed = new URL(baseUrl);
      } catch {
        throw bad("baseUrl is not a valid address.");
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw bad("baseUrl must start with http:// or https://.");
      }
      // Credentials in the address would be stored unencrypted and delivered
      // in plain text with the list; the key belongs in the apiKey field.
      if (parsed.username !== "" || parsed.password !== "") {
        throw bad("baseUrl may not contain credentials; the key belongs in the apiKey field.");
      }
    }
    const model = input.model === null ? undefined : (optionalString(input.model, "model") ?? existing?.model);
    const contextWindow =
      input.contextWindow === null ? undefined : (optionalNumber(input.contextWindow, "contextWindow", 1, 10_000_000) ?? existing?.contextWindow);
    const maxTokens = input.maxTokens === null ? undefined : (optionalNumber(input.maxTokens, "maxTokens", 1, 1_000_000) ?? existing?.maxTokens);
    const temperature = input.temperature === null ? undefined : (optionalNumber(input.temperature, "temperature", 0, 2) ?? existing?.temperature);
    const timeoutMs = input.timeoutMs === null ? undefined : (optionalNumber(input.timeoutMs, "timeoutMs", 1_000, 600_000) ?? existing?.timeoutMs);
    const external = input.external === undefined ? existing?.external === true : input.external === true;

    let extraHeaders: Record<string, string> | undefined = existing?.extraHeaders
      ? { ...existing.extraHeaders }
      : undefined;
    const providedHeaders = optionalHeaders(input.extraHeaders);
    if (providedHeaders) {
      extraHeaders = extraHeaders ?? {};
      for (const [headerName, headerValue] of Object.entries(providedHeaders)) {
        if (SENSITIVE_HEADER.test(headerName)) {
          if (headerValue === "***") continue; // a masked legacy value stays
          if (!this.#secretKey) {
            throw new HttpError(409, "RCSEARCH_SECRET_KEY is missing; a sensitive header cannot be encrypted.", ERROR_CODES.secretKeyMissing);
          }
          extraHeaders[headerName] = encryptSecret(headerValue, this.#secretKey);
        } else {
          extraHeaders[headerName] = headerValue;
        }
      }
    }

    let apiKeyEncrypted = existing?.apiKeyEncrypted;
    // Like the other fields: if apiKey is missing, the stored key stays; null
    // removes it explicitly (its own "remove key" button in the administration).
    // Without this path a stored key could never be got rid of again — an empty
    // field means "do not change".
    if (input.apiKey === null) apiKeyEncrypted = undefined;
    const apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
    if (apiKey.length > 0) {
      if (!this.#secretKey) throw new HttpError(409, "RCSEARCH_SECRET_KEY is missing; a provider key cannot be encrypted.", ERROR_CODES.secretKeyMissing);
      apiKeyEncrypted = encryptSecret(apiKey, this.#secretKey);
    }

    const stored: StoredProfile = {
      id,
      name,
      ...(baseUrl ? { baseUrl } : {}),
      ...(model ? { model } : {}),
      ...(extraHeaders && Object.keys(extraHeaders).length > 0 ? { extraHeaders } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      external,
      ...(apiKeyEncrypted ? { apiKeyEncrypted } : {}),
    };
    this.#store.set(`${PREFIX}${id}`, JSON.stringify(stored));
    return this.#view(stored, this.#defaultId());
  }

  remove(id: string): boolean {
    if (!validId(id)) return false;
    const key = `${PREFIX}${id}`;
    if (this.#store.get(key) === undefined) return false;
    this.#store.delete(key);
    if (this.#defaultId() === id) this.#store.delete(DEFAULT_KEY);
    return true;
  }

  setDefault(id: string): void {
    if (!validId(id) || this.#store.get(`${PREFIX}${id}`) === undefined) {
      throw new HttpError(404, `Provider profile ${id} does not exist.`, ERROR_CODES.providerNotFound);
    }
    this.#store.set(DEFAULT_KEY, id);
  }

  defaultId(): string | undefined {
    return this.#defaultId();
  }
}
