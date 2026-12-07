// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The rules behind `init` (K-099), separated from the tools it drives.
 *
 * Everything here is a pure function: it reads text, answers questions about it
 * and returns text. The Docker socket, MongoDB, Rocket.Chat and the terminal
 * live in `init-docker.ts`, `init-mongo.ts` and `init-run.ts`; keeping the rules
 * apart makes each of them checkable without a running installation
 * (test/setup/init.test.ts).
 */

import { randomBytes as nodeRandomBytes } from "node:crypto";
import { resolveLanguage, type UiLanguage } from "../client/language.ts";
import { DEFAULT_INDEX_LANGUAGE, resolveIndexLanguage, type LangProfile } from "../index/language.ts";

/** Source of random bytes; the tests replace it with a counting stub. */
export interface Random {
  bytes(size: number): Buffer;
}

export const systemRandom: Random = { bytes: (size) => nodeRandomBytes(size) };

// ------------------------------------------------------------------ secrets

/**
 * Key for the stored provider credentials: 48 bytes as base64, the same value
 * `openssl rand -base64 48` produces (deploy/env.example). Losing it makes every
 * stored credential unreadable, so it is generated once and then kept from the
 * existing `.env`.
 */
export function generateSecretKey(random: Random = systemRandom): string {
  return random.bytes(48).toString("base64");
}

/**
 * Password for the OpenSearch administrator. OpenSearch refuses anything
 * shorter than 8 characters without an upper case, a lower case, a digit and a
 * special character; the fixed `Aa1!` prefix satisfies the four classes and the
 * random tail carries the entropy.
 */
export function generateAdminPassword(random: Random = systemRandom): string {
  return `Aa1!${random.bytes(24).toString("base64url")}`;
}

/**
 * Password for the read-only MongoDB account. Hex on purpose: the value goes
 * into a connection string, and hex needs no URL encoding. It is encoded anyway
 * (`encodeURIComponent`) so that a value entered by hand with `@` or `:` works
 * too.
 */
export function generateReaderPassword(random: Random = systemRandom): string {
  return random.bytes(24).toString("hex");
}

// ------------------------------------------------------------- MongoDB URL

export interface MongoTarget {
  /** Host as written in the connection string, e.g. `mongo` or `10.0.0.5`. */
  host: string;
  port: number;
  /** Database Rocket.Chat stores its messages in. */
  database: string;
  /** Replica set name from the connection string, when it carries one. */
  replicaSet?: string;
  /** Database the account authenticates against. */
  authSource?: string;
}

/**
 * The parts of a MongoDB connection string that `init` needs, without ever
 * keeping the credentials: Rocket.Chat's `MONGO_URL` in the container
 * environment carries the administrative account, and the summary must not
 * print it.
 *
 * Only the single-host form is understood. A seed list is not what a Rocket.Chat
 * container carries, and guessing at one would produce a .env that connects to
 * an arbitrary member.
 */
export function parseMongoUrl(url: string): MongoTarget {
  const scheme = "mongodb://";
  if (!url.startsWith(scheme)) {
    // The value comes from the Rocket.Chat container's environment and carries
    // the administrative credentials: name only the scheme, never a fragment.
    const separator = url.indexOf("://");
    const found = separator === -1 ? "(no scheme)" : url.slice(0, separator);
    throw new Error(`the connection string is not mongodb:// (found ${found}); its user information is not printed here`);
  }
  const rest = url.slice(scheme.length);
  const queryStart = rest.indexOf("?");
  const beforeQuery = queryStart === -1 ? rest : rest.slice(0, queryStart);
  const query = queryStart === -1 ? "" : rest.slice(queryStart + 1);
  const slash = beforeQuery.indexOf("/");
  const hostPart = (slash === -1 ? beforeQuery : beforeQuery.slice(0, slash)).replace(/^.*@/, "");
  const database = slash === -1 ? "" : beforeQuery.slice(slash + 1).trim();
  if (hostPart.includes(",")) {
    throw new Error("the connection string names several hosts; init needs the single host the containers reach");
  }
  const colon = hostPart.lastIndexOf(":");
  const host = colon === -1 ? hostPart : hostPart.slice(0, colon);
  const portText = colon === -1 ? "27017" : hostPart.slice(colon + 1);
  if (host.length === 0) throw new Error("the connection string names no host");
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`invalid port in the connection string: ${portText}`);
  const params = new URLSearchParams(query);
  const replicaSet = params.get("replicaSet") ?? undefined;
  const authSource = params.get("authSource") ?? undefined;
  return {
    host,
    port,
    database: database.length === 0 ? "rocketchat" : database,
    ...(replicaSet === undefined ? {} : { replicaSet }),
    ...(authSource === undefined ? {} : { authSource }),
  };
}

/**
 * The read-only connection string the service uses. The password is
 * URL-encoded: a hand-edited value with `@`, `:` or `/` would otherwise end the
 * user information early and connect as somebody else.
 */
export function readerUrl(options: {
  target: MongoTarget;
  user: string;
  password: string;
}): string {
  const { target } = options;
  const params = new URLSearchParams();
  if (target.replicaSet !== undefined) params.set("replicaSet", target.replicaSet);
  params.set("authSource", target.database);
  const credentials = `${encodeURIComponent(options.user)}:${encodeURIComponent(options.password)}`;
  return `mongodb://${credentials}@${target.host}:${target.port}/${target.database}?${params.toString()}`;
}

// -------------------------------------------------------------- addresses

/**
 * The same connection string with another host, for verifying a stored value
 * from outside the installation's network: `.env` names `mongo`, which only
 * resolves inside it, while this run has to reach the container by its IP.
 */
export function replaceConnectionHost(url: string, host: string, port?: number): string {
  const scheme = "mongodb://";
  if (!url.startsWith(scheme)) {
    const separator = url.indexOf("://");
    throw new Error(
      `the connection string is not mongodb:// (found ${separator === -1 ? "(no scheme)" : url.slice(0, separator)})`,
    );
  }
  const rest = url.slice(scheme.length);
  const authorityEnd = rest.search(/[/?]/);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  const tail = authorityEnd === -1 ? "" : rest.slice(authorityEnd);
  const at = authority.lastIndexOf("@");
  const credentials = at === -1 ? "" : `${authority.slice(0, at)}@`;
  const oldHost = authority.slice(at + 1);
  const oldPort = oldHost.includes(":") ? Number(oldHost.slice(oldHost.lastIndexOf(":") + 1)) : 27017;
  return `${scheme}${credentials}${host}:${port ?? oldPort}${tail}`;
}

/** The internal address of Rocket.Chat as the service containers see it. */
export function internalRocketChatUrl(serviceName: string, port = 3000): string {
  return `http://${serviceName}:${port}`;
}

/**
 * The address the browser loads the loader from (doctor compares its host with
 * Rocket.Chat's Site_Url). Only the origin is taken from Site_Url: the proxy may
 * serve Rocket.Chat under its own path, and the loader always sits under the
 * service's base path.
 */
export function loaderUrlFor(siteUrl: string, basePath: string): string {
  const url = new URL(siteUrl);
  return `${url.origin}${basePath}/static/loader.js`;
}

/**
 * The analyzer profile an instance language asks for. An empty `Language` is the
 * rule on 8.9 (the interface follows the account setting) and says nothing about
 * the messages, so it keeps the release default. A value that is no language
 * code at all is the operator's typo and also keeps the default — `init` must
 * not stop on a setting it only reads as a suggestion.
 */
export function indexLanguageFor(instanceLanguage: string | undefined): LangProfile {
  const value = (instanceLanguage ?? "").trim();
  if (value.length === 0) return DEFAULT_INDEX_LANGUAGE;
  try {
    return resolveIndexLanguage(value);
  } catch {
    return DEFAULT_INDEX_LANGUAGE;
  }
}

/**
 * The interface language an instance language asks for (K-107). Only the two
 * maintained languages are offered: a German instance proposes German, an empty
 * or foreign one keeps the English default. The account language of a person
 * still wins at request time; this value only fills `RCSEARCH_UI_LANGUAGE`.
 */
export function uiLanguageFor(instanceLanguage: string | undefined): UiLanguage {
  return resolveLanguage(undefined, instanceLanguage);
}

// ---------------------------------------------------------------- env file

export interface EnvAssignment {
  key: string;
  value: string;
}

/**
 * The assignments of a `.env` file, in file order. Comments and blank lines are
 * not part of the model: they are preserved by rewriting single lines, never by
 * regenerating the file.
 */
export function parseEnvFile(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (match === null) continue;
    values.set(match[1] as string, unquote((match[2] as string).trim()));
  }
  return values;
}

/** A value Compose reads literally; surrounding quotes of the file are not part of it. */
function unquote(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) return value.slice(1, -1);
  }
  return value;
}

/** A value safe to write into the file: no newlines, no surrounding quotes. */
function quote(value: string): string {
  if (/[\r\n]/.test(value)) throw new Error("a .env value may not contain a line break");
  return value;
}

export interface EnvChange {
  key: string;
  /** Previous value when the key existed; `undefined` for a new key. */
  from?: string;
  to: string;
}

/**
 * The stored value, or `fallback` when the key is absent **or empty**.
 *
 * `.env` is often started from `deploy/env.example`, which ships every key with
 * an empty value (`RCSEARCH_SECRET_KEY=`, `OPENSEARCH_INITIAL_ADMIN_PASSWORD=`).
 * Comparing the raw string would call that "already present", generate nothing,
 * and report success while Compose refuses to start. An empty line is not an
 * answer.
 */
export function storedValue(existing: Map<string, string>, key: string, fallback: string): string {
  const value = existing.get(key);
  return value === undefined || value.trim().length === 0 ? fallback : value;
}

/**
 * The keys whose value differs from the wanted one. A key that already carries
 * the wanted value is not a change — this is what makes the second run report
 * "nothing to change" instead of rewriting the same bytes.
 */
export function planEnv(existing: Map<string, string>, wanted: EnvAssignment[]): EnvChange[] {
  const changes: EnvChange[] = [];
  const seen = new Set<string>();
  for (const { key, value } of wanted) {
    if (seen.has(key)) throw new Error(`init wants to write ${key} twice`);
    seen.add(key);
    const before = existing.get(key);
    if (before === value) continue;
    changes.push({ key, from: before, to: value });
  }
  return changes;
}

/**
 * The file with the changes applied. Existing lines are replaced in place (so
 * the operator's comments and order survive), new keys are appended. Nothing
 * else in the file is touched.
 *
 * `header` is only used when the file is empty: it becomes its first line, which
 * is where the note about `chmod 600` belongs.
 */
export function applyEnvChanges(text: string, changes: EnvChange[], header?: string): string {
  if (changes.length === 0) return text;
  const lines = text.length === 0 ? [] : text.split(/\r?\n/);
  // A file ending in a newline splits into a last empty element; keep it so the
  // rewritten file ends in a newline too.
  const trailingNewline = lines.length > 0 && lines[lines.length - 1] === "";
  const body = trailingNewline ? lines.slice(0, -1) : lines;
  const pending = new Map(changes.map((change) => [change.key, change.to]));
  const written = new Set<string>();

  const rewritten = body.map((line) => {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (match === null) return line;
    const key = match[1] as string;
    const value = pending.get(key);
    if (value === undefined) return line;
    written.add(key);
    return `${key}=${quote(value)}`;
  });

  const missing = changes.filter((change) => !written.has(change.key));
  if (missing.length > 0) {
    if (rewritten.length > 0) rewritten.push("");
    if (rewritten.length === 0 && header !== undefined) {
      rewritten.push(...header.split("\n"));
      rewritten.push("");
    }
    for (const change of missing) rewritten.push(`${change.key}=${quote(change.to)}`);
  }
  return `${rewritten.join("\n")}\n`;
}

// ------------------------------------------------- installation names (K-106)

/**
 * The compose project an installation from before K-106 used: the example named
 * it at the top of the file, so every installation of that release carried it —
 * containers `mrs-*`, volumes `mrs-opensearch-data`/`mrs-search-data`, networks
 * `myrocketsearch_default`/`myrocketsearch_extract`.
 */
export const LEGACY_PROJECT = "myrocketsearch";

/** The volume names the example fixed before K-106. */
export const LEGACY_VOLUMES = { opensearch: "mrs-opensearch-data", search: "mrs-search-data" } as const;

/** The container names the example fixed before K-106. */
export const LEGACY_CONTAINERS = [
  "mrs-opensearch",
  "mrs-search",
  "mrs-search-indexer",
  "mrs-search-xberg",
  "mrs-search-analyzer-resources",
] as const;

/** The services of the compose example; a container is named after its service. */
const SERVICES = ["opensearch", "rc-search", "rc-search-indexer", "xberg", "analyzer-resources"] as const;

/** What Docker accepts as a compose project name. */
const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

/** Whether a value is an IPv4 range a compose network can take (octets, prefix). */
export function isSubnet(text: string): boolean {
  return subnetRange(text) !== undefined;
}

export function validInstallationName(name: string): boolean {
  return NAME_PATTERN.test(name);
}

/**
 * The project's prefix on container, volume and network names (PROJECT_RULES
 * 1004). An installation name given by the operator gets it as well — otherwise
 * the one path the operator chooses would be the one that ignores the rule.
 */
export function withProjectPrefix(name: string): string {
  return name.startsWith("mrs-") ? name : `mrs-${name}`;
}

/**
 * The installation name a directory gets: `mrs-` plus its basename, reduced to
 * what Docker accepts as a project name. The directory is the one thing an
 * operator names anyway, so a fresh installation needs no answer; the name is
 * written to `.env` where it can be changed.
 */
export function installationName(directory: string): string {
  const base = directory.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
  const cleaned = base
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[-_]+$/, "");
  return withProjectPrefix(cleaned.length === 0 ? LEGACY_PROJECT : cleaned);
}

export function defaultVolumeNames(project: string): { opensearch: string; search: string } {
  return { opensearch: `${project}_opensearch-data`, search: `${project}_search-data` };
}

/** The names this installation occupies on the Docker host. */
export interface InstallationNames {
  containers: string[];
  volumes: string[];
  networks: string[];
}

/**
 * The names compose will create for this installation. Compose derives them from
 * the project name (`<project>-<service>-1`, `<project>_<volume>`,
 * `<project>_<network>`) — which is why the check can compare them with what the
 * host already carries before anything is created.
 */
export function installationNames(
  project: string,
  volumes: { opensearch: string; search: string },
): InstallationNames {
  return {
    containers: SERVICES.map((service) => `${project}-${service}-1`),
    volumes: [volumes.opensearch, volumes.search],
    networks: [`${project}_default`, `${project}_extract`],
  };
}

export type ResourceKind = "container" | "volume" | "network";

/** One resource of the Docker host, as far as the name check needs it. */
export interface DockerResource {
  kind: ResourceKind;
  name: string;
  /** The compose project the resource belongs to; absent for anything else. */
  project?: string;
  /** IPv4 ranges of a network, for the subnet choice. */
  subnets?: string[];
  /** Ports published on the host, for the port choice. */
  ports?: number[];
}

/** A resource that carries a name this installation wants and is not its own. */
export interface Collision {
  kind: ResourceKind;
  name: string;
  project?: string;
}

/**
 * The resources that block this installation: same name, another owner.
 *
 * `firstInstall` matters. Ownership is a compose project label, and a run in a
 * directory without a `.env` owns nothing yet — a resource that carries the same
 * label there belongs to another installation that happens to share the name.
 * Refusing is the safe answer: `--overwrite` says the names are meant.
 */
export function foreignResources(
  resources: DockerResource[],
  names: InstallationNames,
  project: string,
  firstInstall: boolean,
): Collision[] {
  const wanted = new Set([...names.containers, ...names.volumes, ...names.networks]);
  return resources
    .filter((resource) => wanted.has(resource.name) && (firstInstall || resource.project !== project))
    .map((resource) => ({
      kind: resource.kind,
      name: resource.name,
      ...(resource.project === undefined ? {} : { project: resource.project }),
    }));
}

/**
 * The resources with the fixed names of a pre-K-106 installation that belong to
 * the given project. Those are the installation's own — its index and its data
 * live there — while the same names in another project are somebody else's.
 */
export function ownedLegacy(
  resources: DockerResource[],
  project: string,
): { containers: string[]; volumes: string[] } {
  const legacyVolumes = new Set<string>(Object.values(LEGACY_VOLUMES));
  const legacyContainers = new Set<string>(LEGACY_CONTAINERS);
  return {
    containers: resources
      .filter((entry) => entry.kind === "container" && legacyContainers.has(entry.name) && entry.project === project)
      .map((entry) => entry.name),
    volumes: resources
      .filter((entry) => entry.kind === "volume" && legacyVolumes.has(entry.name) && entry.project === project)
      .map((entry) => entry.name),
  };
}

// ------------------------------------------------------------ subnets (K-106)

/** An IPv4 address as a number, or `undefined` when it is not one. */
function ipv4ToNumber(text: string): number | undefined {
  const parts = text.split(".");
  if (parts.length !== 4) return undefined;
  let value = 0;
  for (const part of parts) {
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return undefined;
    value = value * 256 + octet;
  }
  return value;
}

/** The lowest and highest address of an IPv4 range, `10.0.0.0/8` or a bare host. */
function subnetRange(cidr: string): [number, number] | undefined {
  const [addressText, prefixText] = cidr.trim().split("/");
  const address = ipv4ToNumber(addressText ?? "");
  const prefix = prefixText === undefined ? 32 : Number(prefixText);
  if (address === undefined || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return undefined;
  const size = 2 ** (32 - prefix);
  const first = address - (address % size);
  return [first, first + size - 1];
}

function overlaps(a: [number, number], b: [number, number]): boolean {
  return a[0] <= b[1] && b[0] <= a[1];
}

/**
 * Free `/24` ranges out of `10.99.0.0/16`, for the two networks of the compose
 * example.
 *
 * The example used to name 10.99.97.0/24 and 10.99.96.0/24 — on a machine with a
 * second installation the first one to start took the range and the second
 * refused with "Pool overlaps with other one on this address space". The ranges
 * are chosen against what the host already uses, so installations can live side
 * by side. Overlap counts, not equality: a foreign network may hold a larger
 * range that contains the candidates.
 */
export function freeSubnets(taken: string[], count: number, base: [number, number] = [10, 99]): string[] {
  const used = taken
    .map((entry) => subnetRange(entry))
    .filter((range): range is [number, number] => range !== undefined);
  const chosen: string[] = [];
  for (let third = 0; third < 256 && chosen.length < count; third += 1) {
    const candidate = `${base[0]}.${base[1]}.${third}.0/24`;
    const range = subnetRange(candidate);
    if (range === undefined) continue;
    if (used.some((entry) => overlaps(entry, range))) continue;
    chosen.push(candidate);
    used.push(range);
  }
  if (chosen.length < count) {
    throw new Error(
      `no free /24 range in ${base[0]}.${base[1]}.0.0/16 for ${count} network(s); ` +
        "set RCSEARCH_SUBNET_DEFAULT and RCSEARCH_SUBNET_EXTRACT in .env by hand",
    );
  }
  return chosen;
}
