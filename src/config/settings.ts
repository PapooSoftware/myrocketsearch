// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Load and write settings (task 1.1).
 *
 * Precedence: environment variable, then stored value, then the schema's
 * default. Values are checked on read — a wrong value shows up here, not only in
 * operation. Secrets sit encrypted in the store and become readable only with
 * `RCSEARCH_SECRET_KEY` from the environment.
 */

import { DEFAULT_INDEX_LANGUAGE, resolveIndexLanguage, type LangProfile } from "../index/language.ts";
import { GERMAN_ALIASES } from "../search/germanAliases.ts";
import { SETTINGS_BY_KEY, type SettingSpec } from "./schema.ts";
import { decryptSecret, encryptSecret } from "./secrets.ts";
import type { SettingsStore } from "./store.ts";

export interface Settings {
  mongo: { url: string; db: string };
  openSearch: { url: string; username?: string; password?: string };
  server: { basePath: string; port: number; host: string; frameAncestors: string[]; trustProxy: string[] };
  auth: { adminRoles: string[]; cacheSeconds: number; sessionSeconds: number };
  rocketchat: { url: string };
  search: {
    includePublicRooms: boolean;
    recencyWeight: number;
    recencyHalfLifeDays: number;
    /**
     * Weight of the nearness bonus (K-051): hits from rooms in which the person
     * has written in the last 90 days, and their own messages. 0 switches it
     * off; it acts only on the score, never on the selection.
     */
    nearnessWeight: number;
    pageSize: number;
    /** Lifetime of the member set per person for the person suggestions (K-025). */
    userCacheSeconds: number;
    typoTolerance: string;
    facets: boolean;
    suggestions: boolean;
    respectBlocklist: boolean;
  };
  service: { roles: string[] };
  log: { level: string };
  index: {
    roomTypes: string[];
    /** The analyzer profile, resolved from RCSEARCH_INDEX_LANGUAGE (K-096). */
    language: LangProfile;
    attachments: boolean;
    /** Address of the extractor; empty switches content detection off (K-043). */
    extractUrl: string;
    /** Languages of text recognition when the instance language is empty (K-043). */
    ocrLanguages: string;
    batchSize: number;
    alias: string;
    excludedRooms: string[];
  };
  reconcile: { time: string };
  ui: { displayMode: string; enterBehavior: string; shortcut: string; language: string };
  filters: {
    rooms: boolean;
    authors: boolean;
    time: boolean;
    attachments: boolean;
    threads: boolean;
    sort: boolean;
    defaultSort: string;
    agePresets: number[];
    order: string[];
  };
  agent: {
    enabled: boolean;
    allowedRoles: string[];
    roomTypes: string[];
    maxSteps: number;
    maxMessages: number;
    /** Total time of one run in seconds; the route bounds it to 10 … 3600. */
    maxRunSeconds: number;
    systemPrompt: string;
    requestsPerDay: number;
    defaultProvider?: string;
  };
  privacy: { logQueries: boolean; warnExternal: boolean };
  /**
   * Saved searches (2.0.0). `agentRetentionDays` is the period after which an
   * entry loses its agent history — the search itself stays. 0 keeps the history
   * until the person deletes it.
   */
  saved: { agentRetentionDays: number };
}

type RawValue = { text: string; fromEnv: boolean };

function unknownKey(key: string): Error {
  return new Error(
    `unknown key "${key}": not in the settings schema (src/config/schema.ts).`,
  );
}

function invalidValue(spec: SettingSpec, text: string, reason: string): Error {
  return new Error(`invalid value for ${spec.key}: ${reason} (was "${text}")`);
}

function parseValue(spec: SettingSpec, text: string): string | number | boolean | string[] {
  switch (spec.kind) {
    case "string":
    case "secret":
      return text;
    case "number": {
      const value = Number(text);
      if (!Number.isInteger(value) || value < 0) throw invalidValue(spec, text, "a whole number >= 0 is expected");
      return value;
    }
    case "decimal": {
      // Decimal: weights such as 0.2 cannot be expressed as a whole number.
      const value = Number(text);
      if (!Number.isFinite(value) || value < 0) throw invalidValue(spec, text, "a number >= 0 is expected");
      return value;
    }
    case "boolean":
      if (text === "true" || text === "1") return true;
      if (text === "false" || text === "0") return false;
      throw invalidValue(spec, text, '"true" or "false" is expected');
    case "list": {
      const items = text
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
      if (items.length === 0) throw invalidValue(spec, text, "at least one entry is expected");
      return items;
    }
  }
}

/**
 * Keys that once stood in the schema and no longer do.
 *
 * A stored key outside the schema is an error (see `collectRaw`): a typo must not
 * be ignored silently, or the service runs with a default nobody configured. A
 * key that this project itself retired is the other case — an installation from
 * before the change still carries it in its settings table, and refusing to start
 * would leave the operator with nothing but SQLite. Retired keys are therefore
 * named here and skipped on load. They stay in the table; the service simply does
 * not read them.
 *
 * A key that is in the schema is always read, even if it stands here: the schema
 * decides, so a key added back later cannot be silently shadowed by its history.
 */
export const RETIRED_KEYS: ReadonlySet<string> = new Set([
  // Pretended an audit log that the service never wrote (removed in 2.0.0).
  "privacy.auditRetentionDays",
]);

/** Collects raw values: environment variable before store before default. */
function collectRaw(env: NodeJS.ProcessEnv, store: SettingsStore): Map<string, RawValue> {
  const raw = new Map<string, RawValue>();
  for (const [key, value] of store.list()) {
    if (!SETTINGS_BY_KEY.has(key)) {
      if (RETIRED_KEYS.has(key)) continue;
      throw unknownKey(key);
    }
    raw.set(key, { text: value, fromEnv: false });
  }
  for (const spec of SETTINGS_BY_KEY.values()) {
    const fromEnv = envValue(env, spec.env);
    if (fromEnv !== undefined) raw.set(spec.key, { text: fromEnv, fromEnv: true });
  }
  for (const spec of SETTINGS_BY_KEY.values()) {
    if (!raw.has(spec.key) && spec.fallback !== undefined) raw.set(spec.key, { text: spec.fallback, fromEnv: false });
  }
  return raw;
}

/**
 * A value from the environment, provided it counts as set.
 *
 * Empty means "not set": compose passes missing variables as "", and a default
 * is the right answer there. Whitespace only also counts as not set — otherwise
 * the administration reports a field as locked while the consumer discards the
 * value (K-028, metrics token: a rotation through the administration would then
 * be impossible while the old token stayed valid).
 */
export function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name];
  return value !== undefined && value.trim() !== "" ? value : undefined;
}

function normaliseBasePath(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const full = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  // The path lands in a Fastify route; ":" and "*" create parameter and wildcard
  // routes there.
  if (!/^\/[A-Za-z0-9._/-]*$/.test(full)) {
    throw new Error(`invalid value for server.basePath: allowed are letters, digits, dot, underscore, slash and hyphen (was "${path}")`);
  }
  // "/" means "no prefix": passed on as a prefix it would create routes like
  // "//api/search" that Fastify does not find.
  return full === "/" ? "" : full;
}

/**
 * Bind address: lands unchanged in `listen()`. What is checked is the form, not
 * reachability: IPv4 (every part up to 255), IPv6 (hex and colon only) or a host
 * name. Characters outside an address and a port given along with it are
 * rejected, so that a typo does not show up at the next start. A syntactically
 * valid but non-existent address still fails at start — Node's message needs no
 * detour for that.
 */
function normaliseHost(host: string): string {
  const trimmed = host.trim();
  if (trimmed.length === 0) {
    throw new Error('invalid value for server.host: the address may not be empty');
  }
  // A dotted address is checked as IPv4, not as a host name: otherwise the host
  // name rule would also catch "300.1.1.1" and the security page's promise would
  // be wrong. A name with a purely numeric end ("host.123") stays a host name.
  const quad = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(trimmed);
  if (quad !== null) {
    const octets = quad.slice(1).map(Number);
    if (octets.some((octet) => octet > 255)) {
      throw new Error(
        `invalid value for server.host: an IPv4 part is above 255 (was "${host}")`,
      );
    }
    return trimmed;
  }
  const ipv6 = /^[0-9A-Fa-f:]+$/.test(trimmed) && trimmed.includes(":");
  const hostname = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(trimmed);
  if (!ipv6 && !hostname) {
    throw new Error(
      `invalid value for server.host: an IPv4, IPv6 or host name address without port is expected (was "${host}")`,
    );
  }
  return trimmed;
}

/**
 * Embedding origins for `frame-ancestors`. The value lands in a header: allowed
 * is exactly one origin — scheme, host, optional port, no path, no credentials,
 * no wildcard. Checking uses the URL parser and what is returned is `origin`:
 * that also makes an IPv6 literal (`http://[::1]:3000`) valid, a port outside
 * 1-65535 is rejected, and a trailing slash disappears.
 *
 * The host part is additionally checked against the characters and the form of
 * an address. Two reasons: the URL parser leaves semicolon and apostrophe in
 * place (in the header they would become a further directive), and it accepts an
 * address like `https://.example.org` although no browser reads it as an origin
 * — the operator would then believe embedding were allowed while it stayed
 * blocked. The list is bounded so that the header does not grow without bound.
 */
const MAX_FRAME_ANCESTORS = 10;

/** Host part of an origin: IPv6 literal or a name of labelled parts. */
function isOriginHost(host: string): boolean {
  if (host.startsWith("[") && host.endsWith("]")) return /^\[[0-9A-Fa-f:.]+\]$/.test(host);
  if (host.length === 0 || host.length > 253) return false;
  // An underscore is usual in names from container networks and cannot form a
  // directive in a header. The limits of a DNS label apply per part (1 to 63
  // characters, not starting or ending with a hyphen); an empty start or end
  // (".example.org", "example..org", "example.org.") falls through because of
  // that.
  return host
    .split(".")
    .every((label) => label.length <= 63 && /^[A-Za-z0-9_](?:[A-Za-z0-9_-]*[A-Za-z0-9_])?$/.test(label));
}

function normaliseFrameAncestors(text: string): string[] {
  const items = text
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (items.length > MAX_FRAME_ANCESTORS) {
    throw new Error(
      `invalid value for server.frameAncestors: at most ${MAX_FRAME_ANCESTORS} origins (were ${items.length})`,
    );
  }
  return items.map((item) => {
    const fail = (): never => {
      throw new Error(
        `invalid value for server.frameAncestors: an origin such as https://chat.example.org is expected (was "${item}")`,
      );
    };
    let parsed: URL;
    try {
      parsed = new URL(item);
    } catch {
      return fail();
    }
    const bare = parsed.pathname === "/" && parsed.search === "" && parsed.hash === "";
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      !bare ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.port === "0" ||
      !isOriginHost(parsed.hostname)
    ) {
      return fail();
    }
    return parsed.origin;
  });
}

/**
 * Trusted proxies for `X-Forwarded-For`.
 *
 * Fastify takes `true` as "every hop is trusted" and then reads the LEFTMOST
 * entry — which the client itself may have set. Hence a list: only our own
 * proxies, and `request.ip` becomes the address that the proxy appended.
 * Allowed are the named ranges of `proxy-addr` (loopback, linklocal,
 * uniquelocal) and addresses respectively networks.
 */
const TRUSTED_RANGES = new Set(["loopback", "linklocal", "uniquelocal"]);

function normaliseTrustProxy(text: string): string[] {
  const items = text
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return items.map((item) => {
    const named = item.toLowerCase();
    if (TRUSTED_RANGES.has(named)) return named;
    const [address, prefix, ...rest] = item.split("/");
    const invalid = (): never => {
      throw new Error(
        `invalid value for server.trustProxy: loopback, linklocal, uniquelocal or an address resp. network such as 10.0.0.0/8 is expected (was "${item}")`,
      );
    };
    // A named range is not an address network: "loopback/8" would otherwise be a
    // host name with a prefix.
    if (address === undefined || rest.length > 0 || TRUSTED_RANGES.has(address.toLowerCase())) return invalid();
    // Addresses only, no names: `proxy-addr` compares addresses, and a name like
    // "all" would be an address that never matches — the operator believed in an
    // allowance that does not exist.
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
    // Leading zeros: "010.0.0.1" would hit 8.0.0.1 instead of 10.0.0.1 — a silent
    // wrong allowance.
    const isIpv4 =
      ipv4 !== null &&
      ipv4.slice(1).every((octet) => Number(octet) <= 255) &&
      ipv4.slice(1).every((octet) => octet.length === 1 || !octet.startsWith("0"));
    // IPv6 is checked with the URL parser: a grammar of our own would be a second
    // truth, and `proxy-addr` throws at start over exactly the values that a too
    // loose check let through (review round 2).
    /**
     * IPv6 through the URL parser, and return the NORMALISED form, not the input:
     * WHATWG removes TAB/LF/CR anywhere in the text, but `proxy-addr` rejects the
     * raw string at start. Without normalisation the administration could store a
     * value that the service no longer starts with (review round 3, 153 of 153
     * candidates).
     */
    const ipv6 = (() => {
      if (!address.includes(":")) return undefined;
      try {
        const host = new URL(`http://[${address}]`).hostname;
        return host.startsWith("[") ? host.slice(1, -1) : undefined;
      } catch {
        return undefined;
      }
    })();
    if (!isIpv4 && ipv6 === undefined) return invalid();
    const normalised = isIpv4 ? address : (ipv6 as string);
    // An IPv4-mapped address (::ffff:a.b.c.d) with a network covers every IPv4
    // client — semantically the same as 0.0.0.0/0.
    if (prefix !== undefined && normalised.startsWith("::ffff:")) return invalid();
    if (prefix === undefined) return normalised;
    const maxPrefix = isIpv4 ? 32 : 128;
    if (!/^\d{1,3}$/.test(prefix) || Number(prefix) > maxPrefix) return invalid();
    // A far too wide network also covers the clients: "/1" or "/0" makes every
    // hop trusted and the client address readable with it. Allowed stays a range
    // that only comprises our own proxies (in practice: /24 or a single address).
    if (Number(prefix) < (isIpv4 ? 8 : 16)) return invalid();
    return `${normalised}/${Number(prefix)}`;
  });
}

/**
 * Address of the extractor (K-043): empty or an http(s) origin, optionally with a
 * path. Checked on load and on save: a typo should show up at start, not silently
 * on every extraction. Credentials are not provided for — the extractor is a
 * service in our own network without access protection, and a password in the
 * address would end up unencrypted in the store.
 */
function normaliseExtractUrl(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, "");
  if (trimmed.length === 0) return "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(
      `invalid value for index.extractUrl: an address such as http://xberg:8000 is expected (was "${value}")`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`invalid value for index.extractUrl: allowed are http and https (was "${value}")`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("invalid value for index.extractUrl: the address may not contain credentials");
  }
  // The indexer sends file bytes to this address; it stands in the compose example
  // and has been read-only in the administration since K-029. Link-local (metadata
  // endpoints of the cloud), the unspecified address and multicast are therefore
  // rejected; loopback and names in our own network stay allowed, because that is
  // where the extractor lives.
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const linkLocal =
    /^169\.254\.\d{1,3}\.\d{1,3}$/.test(host) ||
    host === "0.0.0.0" ||
    /^22[4-9]\.|^23\d\./.test(host) ||
    /^fe[89ab][0-9a-f]:/.test(host) ||
    /^ff[0-9a-f]{2}:/.test(host);
  if (linkLocal) {
    throw new Error(
      `invalid value for index.extractUrl: link-local, multicast and unspecified addresses are not allowed (was "${value}")`,
    );
  }
  const path = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${path}`;
}

/**
 * Languages of text recognition (`index.ocrLanguages`): ISO 639-3 codes, several
 * joined with `+`. What is checked is the form, not whether the extractor brings
 * the model along — that shows in the run.
 */
const OCR_LANGUAGES_PATTERN = /^[A-Za-z_]{2,10}(?:\+[A-Za-z_]{2,10})*$/;

function normaliseOcrLanguages(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) return "";
  if (!OCR_LANGUAGES_PATTERN.test(trimmed)) {
    throw new Error(
      `invalid value for index.ocrLanguages: codes such as deu+eng are expected (was "${value}")`,
    );
  }
  return trimmed;
}

/**
 * Time of the reconcile (K-012): "HH:MM" in local time or "off". The value drives
 * a timer; a typo should show up on load and on save, not silently fall back to
 * the default.
 */
function normaliseReconcileTime(text: string): string {
  const trimmed = text.trim().toLowerCase();
  if (trimmed === "off" || (GERMAN_ALIASES.off as readonly string[]).includes(trimmed)) return "off";
  const match = /^(\d{1,2}):(\d{1,2})$/.exec(trimmed);
  const hour = match ? Number(match[1]) : Number.NaN;
  const minute = match ? Number(match[2]) : Number.NaN;
  if (!match || hour > 23 || minute > 59) {
    throw new Error(
      `invalid value for reconcile.time: HH:MM in local time or "off" is expected (was "${text}")`,
    );
  }
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

/**
 * A single value, with the same order as `loadSettings`: environment variable,
 * stored value, default. Meant for switches that are read per request or per log
 * line: `loadSettings` reads all settings and decrypts stored secrets in the
 * process (`decryptSecret` computes scrypt, synchronously); for a single switch
 * that is too expensive by orders of magnitude and blocks the event loop.
 *
 * Two differences from `loadSettings`, both deliberate: secrets are rejected
 * instead of decrypted, and the normalisers (`normaliseHost`,
 * `normaliseFrameAncestors`, `normaliseBasePath`) do not run — today's callers
 * read only switches without a form check of their own.
 */
export function readSettingValue(env: NodeJS.ProcessEnv, store: SettingsStore, key: string): unknown {
  const spec = SETTINGS_BY_KEY.get(key);
  if (!spec) throw unknownKey(key);
  // Secrets stay with loadSettings: they sit encrypted, and a silent ciphertext
  // would be a login with the wrong value.
  if (spec.kind === "secret") {
    throw new Error(`${key} is a secret and is read only through loadSettings`);
  }
  const fromEnv = envValue(env, spec.env);
  if (fromEnv !== undefined) return parseValue(spec, fromEnv);
  const stored = store.get(key);
  if (stored !== undefined) return parseValue(spec, stored);
  if (spec.fallback !== undefined) return parseValue(spec, spec.fallback);
  return undefined;
}

/**
 * Time of the reconcile with a fallback to the default.
 *
 * An unreadable VALUE FROM THE ENVIRONMENT is the operator's typo and fails at
 * start. An unreadable STORED value, by contrast, must not hold up the whole
 * service (that is how the code handles client configuration and agent too): the
 * default applies, the value stays visible in the administration and is checked
 * there on the next save.
 */
function readReconcileTime(raw: Map<string, RawValue>, env: NodeJS.ProcessEnv): string {
  const entry = raw.get("reconcile.time");
  if (entry === undefined) return "03:30";
  try {
    return normaliseReconcileTime(entry.text);
  } catch (error) {
    if (entry.fromEnv) throw error;
    return "03:30";
  }
}

/**
 * The analyzer character of the index from the setting (K-096), resolved onto one
 * of the prepared profiles.
 *
 * Same rule as with the reconcile time: only the VALUE FROM THE ENVIRONMENT — the
 * documented way — aborts the start with its message. Before K-096 the setting
 * was writable and unchecked, and since then it can only be set through the
 * environment; a stored value from that time could therefore neither be used nor
 * deleted through the administration. For it the default applies.
 */
function readIndexLanguage(raw: Map<string, RawValue>): LangProfile {
  const entry = raw.get("index.language");
  try {
    return resolveIndexLanguage(entry?.text ?? "");
  } catch (error) {
    if (entry?.fromEnv === true) throw error;
    return DEFAULT_INDEX_LANGUAGE;
  }
}

export function loadSettings(env: NodeJS.ProcessEnv, store: SettingsStore): Settings {
  const secretKey = env.RCSEARCH_SECRET_KEY || undefined;
  const raw = collectRaw(env, store);

  function read(spec: SettingSpec): unknown {
    const entry = raw.get(spec.key);
    if (entry === undefined) return undefined;
    if (spec.kind === "secret") {
      // From the environment comes the plaintext, from the store only the ciphertext.
      if (entry.fromEnv) return entry.text;
      if (!secretKey) {
        throw new Error(
          `${spec.key} is stored but RCSEARCH_SECRET_KEY is missing: stored secrets cannot be read without it.`,
        );
      }
      return decryptSecret(entry.text, secretKey);
    }
    return parseValue(spec, entry.text);
  }

  function text(key: string): string {
    const value = read(SETTINGS_BY_KEY.get(key) as SettingSpec);
    if (typeof value !== "string") throw new Error(`${key} is not set`);
    return value;
  }

  const username = read(SETTINGS_BY_KEY.get("opensearch.username") as SettingSpec) as string | undefined;
  const password = read(SETTINGS_BY_KEY.get("opensearch.password") as SettingSpec) as string | undefined;

  return {
    mongo: { url: text("mongo.url"), db: text("mongo.db") },
    openSearch: {
      url: text("opensearch.url").replace(/\/+$/, ""),
      ...(username ? { username } : {}),
      ...(password ? { password } : {}),
    },
    server: {
      basePath: normaliseBasePath(text("server.basePath")),
      port: read(SETTINGS_BY_KEY.get("server.port") as SettingSpec) as number,
      host: normaliseHost(text("server.host")),
      frameAncestors: normaliseFrameAncestors(text("server.frameAncestors")),
      trustProxy: normaliseTrustProxy(text("server.trustProxy")),
    },
    auth: {
      adminRoles: read(SETTINGS_BY_KEY.get("auth.adminRoles") as SettingSpec) as string[],
      cacheSeconds: read(SETTINGS_BY_KEY.get("auth.cacheSeconds") as SettingSpec) as number,
      sessionSeconds: read(SETTINGS_BY_KEY.get("auth.sessionSeconds") as SettingSpec) as number,
    },
    rocketchat: { url: text("rocketchat.url").replace(/\/+$/, "") },
    search: {
      includePublicRooms: read(SETTINGS_BY_KEY.get("search.includePublicRooms") as SettingSpec) as boolean,
      recencyWeight: read(SETTINGS_BY_KEY.get("search.recencyWeight") as SettingSpec) as number,
      recencyHalfLifeDays: read(SETTINGS_BY_KEY.get("search.recencyHalfLifeDays") as SettingSpec) as number,
      nearnessWeight: read(SETTINGS_BY_KEY.get("search.nearnessWeight") as SettingSpec) as number,
      pageSize: read(SETTINGS_BY_KEY.get("search.pageSize") as SettingSpec) as number,
      userCacheSeconds: read(SETTINGS_BY_KEY.get("search.userCacheSeconds") as SettingSpec) as number,
      typoTolerance: text("search.typoTolerance"),
      facets: read(SETTINGS_BY_KEY.get("search.facets") as SettingSpec) as boolean,
      suggestions: read(SETTINGS_BY_KEY.get("search.suggestions") as SettingSpec) as boolean,
      respectBlocklist: read(SETTINGS_BY_KEY.get("search.respectBlocklist") as SettingSpec) as boolean,
    },
    service: { roles: read(SETTINGS_BY_KEY.get("service.roles") as SettingSpec) as string[] },
    log: { level: text("log.level") },
    index: {
      roomTypes: read(SETTINGS_BY_KEY.get("index.roomTypes") as SettingSpec) as string[],
      language: readIndexLanguage(raw),
      attachments: read(SETTINGS_BY_KEY.get("index.attachments") as SettingSpec) as boolean,
      extractUrl: normaliseExtractUrl(text("index.extractUrl")),
      ocrLanguages: normaliseOcrLanguages(text("index.ocrLanguages")),
      batchSize: read(SETTINGS_BY_KEY.get("index.batchSize") as SettingSpec) as number,
      alias: text("index.alias"),
      excludedRooms: text("index.excludedRooms")
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0),
    },
    reconcile: { time: readReconcileTime(raw, env) },
    ui: {
      displayMode: text("ui.displayMode"),
      enterBehavior: text("ui.enterBehavior"),
      shortcut: text("ui.shortcut"),
      language: text("ui.language"),
    },
    filters: {
      rooms: read(SETTINGS_BY_KEY.get("filters.rooms") as SettingSpec) as boolean,
      authors: read(SETTINGS_BY_KEY.get("filters.authors") as SettingSpec) as boolean,
      time: read(SETTINGS_BY_KEY.get("filters.time") as SettingSpec) as boolean,
      attachments: read(SETTINGS_BY_KEY.get("filters.attachments") as SettingSpec) as boolean,
      threads: read(SETTINGS_BY_KEY.get("filters.threads") as SettingSpec) as boolean,
      sort: read(SETTINGS_BY_KEY.get("filters.sort") as SettingSpec) as boolean,
      defaultSort: text("filters.defaultSort"),
      agePresets: (read(SETTINGS_BY_KEY.get("filters.agePresets") as SettingSpec) as string[]).map(Number),
      order: read(SETTINGS_BY_KEY.get("filters.order") as SettingSpec) as string[],
    },
    agent: {
      enabled: read(SETTINGS_BY_KEY.get("agent.enabled") as SettingSpec) as boolean,
      allowedRoles: read(SETTINGS_BY_KEY.get("agent.allowedRoles") as SettingSpec) as string[],
      roomTypes: read(SETTINGS_BY_KEY.get("agent.roomTypes") as SettingSpec) as string[],
      maxSteps: read(SETTINGS_BY_KEY.get("agent.maxSteps") as SettingSpec) as number,
      maxMessages: read(SETTINGS_BY_KEY.get("agent.maxMessages") as SettingSpec) as number,
      maxRunSeconds: read(SETTINGS_BY_KEY.get("agent.maxRunSeconds") as SettingSpec) as number,
      systemPrompt: text("agent.systemPrompt"),
      requestsPerDay: read(SETTINGS_BY_KEY.get("agent.requestsPerDay") as SettingSpec) as number,
      ...(read(SETTINGS_BY_KEY.get("agent.defaultProvider") as SettingSpec) !== undefined
        ? { defaultProvider: read(SETTINGS_BY_KEY.get("agent.defaultProvider") as SettingSpec) as string }
        : {}),
    },
    privacy: {
      logQueries: read(SETTINGS_BY_KEY.get("privacy.logQueries") as SettingSpec) as boolean,
      warnExternal: read(SETTINGS_BY_KEY.get("privacy.warnExternal") as SettingSpec) as boolean,
    },
    saved: {
      agentRetentionDays: read(SETTINGS_BY_KEY.get("saved.agentRetentionDays") as SettingSpec) as number,
    },
  };
}

/**
 * Writes a setting. The key must be in the schema and the value must match its
 * type; secrets are stored encrypted.
 */
/**
 * Checks a value against the schema without writing. The administration validates
 * all values of a PUT with it before writing the first — a typo in the last field
 * must not leave the first eight changes standing.
 */
/**
 * Bounds that the schema alone does not express but the start of the API checks
 * (src/config/settings.ts: searchConfig). Without them a PUT could store a value
 * that the service fails to start with next time — a self-lockout that could only
 * be solved through the environment or SQLite.
 */
const SETTING_BOUNDS: Readonly<Record<string, { min: number; max?: number }>> = {
  "search.pageSize": { min: 1, max: 100 },
  "search.recencyWeight": { min: 0, max: 1 },
  "search.recencyHalfLifeDays": { min: 1 },
  "search.nearnessWeight": { min: 0, max: 1 },
};

/**
 * Minimum length of the metrics token (K-028).
 *
 * A token is the only proof at the metrics endpoint, and nothing brakes failed
 * attempts there (counting starts only after the check passed). 32 characters make
 * guessing hopeless; `openssl rand -hex 32` yields 64.
 */
export const MIN_METRICS_TOKEN = 32;

export function validateSetting(key: string, value: string): void {
  const spec = SETTINGS_BY_KEY.get(key);
  if (!spec) throw unknownKey(key);
  const parsed = parseValue(spec, value);
  // A short access token would be guessed in seconds, and guessing is not rate
  // limited (the endpoint counts only passed checks).
  if (key === "metrics.token" && value.trim().length < MIN_METRICS_TOKEN) {
    throw invalidValue(spec, value, `at least ${MIN_METRICS_TOKEN} characters are expected`);
  }
  if (key === "server.host") normaliseHost(value);
  if (key === "server.trustProxy") normaliseTrustProxy(value);
  if (key === "reconcile.time") normaliseReconcileTime(value);
  if (key === "server.frameAncestors") normaliseFrameAncestors(value);
  if (key === "index.extractUrl") normaliseExtractUrl(value);
  if (key === "index.ocrLanguages") normaliseOcrLanguages(value);
  if (spec.options && spec.options.length > 0) {
    const allowed = spec.options.map((option) => option.value);
    // In a list every entry must be allowed: an unknown room type would be
    // silently skipped when indexing, and nobody would know that the stored value
    // does not do what it promises.
    const given = Array.isArray(parsed) ? parsed.map(String) : [String(parsed)];
    // A duplicated entry is a typo, not a wish for two equal values: the consumers
    // read lists as a set.
    const duplicated = given.filter((entry, index) => given.indexOf(entry) !== index);
    if (duplicated.length > 0) {
      throw invalidValue(spec, value, `each value once only (duplicated: ${[...new Set(duplicated)].join(", ")})`);
    }
    const unknown = given.filter((entry) => !allowed.includes(entry));
    if (unknown.length > 0) {
      throw invalidValue(spec, value, `allowed are ${allowed.join(", ")}`);
    }
  }
  const bounds = SETTING_BOUNDS[key];
  if (bounds && typeof parsed === "number") {
    const within = parsed >= bounds.min && (bounds.max === undefined || parsed <= bounds.max);
    if (!within) {
      throw invalidValue(
        spec,
        value,
        bounds.max === undefined ? `at least ${bounds.min} is expected` : `${bounds.min} to ${bounds.max} is expected`,
      );
    }
  }
}

export function saveSetting(store: SettingsStore, key: string, value: string, secretKey?: string): void {
  const spec = SETTINGS_BY_KEY.get(key);
  if (!spec) throw unknownKey(key);
  validateSetting(key, value);
  if (spec.kind === "secret") {
    if (!secretKey) throw new Error(`${key} is a secret and needs RCSEARCH_SECRET_KEY to encrypt.`);
    store.set(key, encryptSecret(value, secretKey));
    return;
  }
  store.set(key, value);
}

/**
 * Keys that an environment variable sets. Such values are locked in the
 * administration: GitOps operators expect the environment to keep precedence
 * (plan section 9).
 */
export function lockedKeys(env: NodeJS.ProcessEnv): Set<string> {
  const locked = new Set<string>();
  for (const spec of SETTINGS_BY_KEY.values()) {
    if (envValue(env, spec.env) !== undefined) locked.add(spec.key);
  }
  return locked;
}

/** Section of the administration that a setting belongs to (plan section 9). */
export function sectionOf(key: string): string {
  const prefix = key.split(".")[0];
  switch (prefix) {
    case "ui":
      return "general";
    case "index":
      return "index";
    case "search":
      return "search";
    case "filters":
      return "filters";
    case "agent":
      return "agent";
    case "saved":
      return "saved";
    case "privacy":
      return "privacy";
    default:
      return "operations";
  }
}

/**
 * Bounds of the search settings, checked at the start of the API (not on load).
 *
 * Deliberately separate: a typo in a pure search setting must not keep the indexer
 * from starting — otherwise the index goes stale while the search keeps running.
 */
export function searchConfig(settings: Settings): Settings["search"] {
  const { recencyWeight, recencyHalfLifeDays, nearnessWeight, pageSize } = settings.search;
  if (recencyWeight > 1) {
    throw new Error(`invalid value for search.recencyWeight: a value between 0 and 1 is expected (was "${recencyWeight}")`);
  }
  if (recencyHalfLifeDays < 1) {
    throw new Error(
      `invalid value for search.recencyHalfLifeDays: at least 1 day is expected (was "${recencyHalfLifeDays}")`,
    );
  }
  if (nearnessWeight > 1) {
    throw new Error(`invalid value for search.nearnessWeight: a value between 0 and 1 is expected (was "${nearnessWeight}")`);
  }
  if (pageSize < 1 || pageSize > 100) {
    throw new Error(`invalid value for search.pageSize: 1 to 100 is expected (was "${pageSize}")`);
  }
  return settings.search;
}
