// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The run behind `init` (K-099): discover or ask, create what is missing, prove
 * what exists, write `.env` — or report that there is nothing to change.
 *
 * Every input and every side effect comes from `InitDeps`: the Docker socket,
 * MongoDB, Rocket.Chat, the terminal and the clock. That keeps the order of the
 * steps — and the promise that a second run neither rotates a secret nor asks a
 * question — checkable without a running installation (test/setup/init-run.test.ts).
 */

import { access, chmod, constants, lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import {
  ANCHOR_HTML,
  applySetup,
  escapeNonAscii,
  loaderScript,
  mergeAnchor,
  mergeLoader,
  printableText,
  type SetupSetting,
} from "./apply.ts";
import { fileBackupStore } from "./config.ts";
import {
  applyEnvChanges,
  defaultVolumeNames,
  foreignResources,
  freeSubnets,
  generateAdminPassword,
  generateReaderPassword,
  generateSecretKey,
  indexLanguageFor,
  installationName,
  installationNames,
  isSubnet,
  LEGACY_PROJECT,
  LEGACY_VOLUMES,
  loaderUrlFor,
  ownedLegacy,
  parseEnvFile,
  parseMongoUrl,
  planEnv,
  readerUrl,
  replaceConnectionHost,
  storedValue,
  systemRandom,
  uiLanguageFor,
  validInstallationName,
  withProjectPrefix,
  type DockerResource,
  type EnvChange,
  type MongoTarget,
  type Random,
} from "./init.ts";
import { discoverInstallation, type DockerDiscovery, type DockerRequest } from "./init-docker.ts";
import { firstFreePort, isPortFree } from "./port.ts";
import {
  adminUrlFor,
  createReaderUser,
  readerVerdict,
  replicaSetName as readReplicaSetName,
  verifyReader,
  type ReaderProbe,
} from "./init-mongo.ts";
import { openSettingsStore, type SettingsStore } from "./settings-db.ts";

const BASE_PATH = "/rc-search";
const READER_USER = "mrs_search";
/** How long the run waits for Rocket.Chat to answer again after its restart. */
const RESTART_WAIT_MS = 180_000;

/** The terminal, as far as `init` needs it. */
export interface InitIo {
  write(line: string): void;
  ask(question: string): Promise<string>;
  askSecret(question: string): Promise<string>;
}

export interface InitDeps {
  /** Directory the `.env` is written into. */
  dir: string;
  env: NodeJS.ProcessEnv;
  io: InitIo;
  /** False for `--non-interactive`: every answer then comes from `env`. */
  interactive: boolean;
  /** Version for `MRS_VERSION` when the file names none. */
  version: string;
  /** The Docker socket; `undefined` when it is not mounted. */
  discover?: () => Promise<DockerDiscovery>;
  /**
   * The containers, volumes and networks of the Docker host, for the name check
   * (K-106). `undefined` means "not checked" — the run then names the names to
   * verify by hand instead of passing silently.
   */
  inspectResources?: () => Promise<DockerResource[]>;
  /** Whether 127.0.0.1:<port> can be bound; the probe behind the port choice. */
  portFree?: (port: number) => Promise<boolean>;
  /** Installation name from `--name`, without a question. */
  name?: string;
  /**
   * Whether the directory's name may be the installation's name. False when the
   * directory is only the container's mount point (`/out`): every installation
   * would otherwise be called after that mount point.
   */
  nameFromDirectory?: boolean;
  /** `--overwrite`: take over names that belong to another installation. */
  overwrite?: boolean;
  verifyReader?: (url: string, database: string) => Promise<ReaderProbe>;
  createReaderUser?: (options: { adminUrl: string; database: string; user: string; password: string; takeOver?: boolean }) => Promise<{
    created: boolean;
    line: string;
  }>;
  replicaSetName?: (adminUrl: string) => Promise<string | undefined>;
  /** Rocket.Chat's settings in its database: read with the reader, written with the administrator. */
  openSettings?: (options: { url: string; database: string }) => Promise<SettingsStore>;
  /** Restarts the Rocket.Chat container; `undefined` without the Docker socket. */
  restartContainer?: (container: string) => Promise<void>;
  /** Returns once Rocket.Chat answers again under the address; throws when it does not. */
  waitForRocketChat?: (url: string) => Promise<void>;
  random?: Random;
  now?: () => Date;
}

export interface InitResult {
  changed: EnvChange[];
  summary: string[];
}

/** The address and database facts of this installation. */
interface Facts {
  network: string;
  /** Address this run reaches Rocket.Chat's API under. */
  adminUrl: string;
  /** Address the service containers reach Rocket.Chat under. */
  internalUrl: string;
  mongo: MongoTarget;
  /** Address this run reaches MongoDB under; `undefined` until somebody needs it. */
  mongoReachHost?: string;
  /** The Rocket.Chat container from the socket; `undefined` when the addresses were entered. */
  container?: string;
  /** Address of the reverse proxy in that network, when the socket found it (P7). */
  trustProxy?: string;
  notes: string[];
}

export class InitFailure extends Error {}

async function readExisting(dir: string): Promise<{ text: string; values: Map<string, string> }> {
  const path = join(dir, ".env");
  let text = "";
  try {
    if ((await lstat(path)).isSymbolicLink()) {
      // The write replaces a symlink with a regular file, the mode check would
      // change the target's mode: both are surprises the operator cannot see.
      throw new InitFailure(`${path} is a symbolic link; init writes its own file. Replace the link with the file it points at.`);
    }
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return { text, values: parseEnvFile(text) };
}

/** The address as a target of this run: no trailing slash, which would defeat every comparison. */
function address(url: string): string {
  return url.replace(/\/+$/, "");
}

/** An answer from the environment, or the number of the question that failed. */
function fromEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

interface Asker {
  (options: { env: string; question: string; fallback?: string; secret?: boolean }): Promise<string>;
}

function asker(deps: InitDeps): Asker {
  return async ({ env, question, fallback, secret }) => {
    const given = fromEnv(deps.env, env);
    if (given !== undefined) return given;
    if (!deps.interactive) {
      // A default is an answer: only a value without one is missing.
      if (fallback !== undefined) return fallback;
      throw new InitFailure(
        `${env} is missing. A non-interactive run takes every answer from the environment; ` +
          `set ${env} (or run without --non-interactive and answer the question).`,
      );
    }
    const answer = secret === true ? await deps.io.askSecret(question) : await deps.io.ask(question);
    const trimmed = answer.trim();
    if (trimmed.length === 0) {
      if (fallback !== undefined) return fallback;
      throw new InitFailure(`${question} - nothing entered; a value is needed.`);
    }
    return trimmed;
  };
}

// ---------------------------------------------------------------- addresses

/**
 * The addresses of the installation: from the Docker socket when it is mounted,
 * otherwise asked. A socket that answers with an error falls back to asking —
 * with the reason in the summary, so an operator whose socket does not help
 * knows why the questions appear.
 */
async function resolveFacts(deps: InitDeps, existing: Map<string, string>, ask: Asker): Promise<Facts> {
  // An empty line is not an answer — `.env` may be a copy of deploy/env.example.
  const present = (key: string): string | undefined => {
    const value = existing.get(key);
    return value === undefined || value.trim().length === 0 ? undefined : value;
  };
  if (deps.discover !== undefined) {
    try {
      const discovery = await deps.discover();
      return {
        network: discovery.network,
        adminUrl: address(discovery.adminUrl),
        internalUrl: address(discovery.internalUrl),
        mongo: discovery.mongo,
        ...(discovery.mongoReachHost === undefined ? {} : { mongoReachHost: discovery.mongoReachHost }),
        container: discovery.container,
        ...(discovery.trustProxy === undefined ? {} : { trustProxy: discovery.trustProxy }),
        notes: discovery.notes,
      };
    } catch (error) {
      deps.io.write(`discovery from the Docker socket did not work: ${(error as Error).message}`);
    }
  }

  const existingUrl = present("RCSEARCH_SETUP_URL");
  const adminUrl =
    existingUrl === undefined
      ? await ask({
          env: "MRS_INIT_RC_URL",
          question: "Address of Rocket.Chat as this run reaches it (e.g. http://172.18.0.5:3000)",
        })
      : existingUrl;
  const network = present("RCSEARCH_RC_NETWORK") ?? (await ask({
    env: "MRS_INIT_RC_NETWORK",
    question: "Docker network of the Rocket.Chat installation (docker network ls)",
  }));
  const storedMongo = present("RCSEARCH_MONGO_URL");
  const storedTarget = storedMongo === undefined ? undefined : parseMongoUrl(storedMongo);
  const database =
    present("RCSEARCH_MONGO_DB") ??
    storedTarget?.database ??
    (await ask({
      env: "MRS_INIT_MONGO_DB",
      question: "Database of Rocket.Chat",
      fallback: "rocketchat",
    }));
  const replicaSet: string | undefined =
    present("RCSEARCH_MONGO_REPLICA_SET") ??
    storedTarget?.replicaSet ??
    (await ask({
      env: "MRS_INIT_MONGO_REPLICA_SET",
      question: "Name of the replica set (rs.status().set)",
      fallback: "rs0",
    }));
  const internalUrl = present("RCSEARCH_RC_INTERNAL_URL") ?? (await ask({
    env: "MRS_INIT_RC_INTERNAL_URL",
    question: "Address of Rocket.Chat inside that network (e.g. http://rocketchat:3000)",
  }));

  return {
    network,
    adminUrl: address(adminUrl),
    internalUrl: address(internalUrl),
    mongo: {
      host: storedTarget?.host ?? "mongo",
      port: storedTarget?.port ?? 27017,
      database,
      ...(replicaSet === undefined ? {} : { replicaSet }),
    },
    // Without the socket the run learns the reachable address only when it needs
    // it: a second run that verifies a stored connection string asks nothing.
    mongoReachHost: undefined,
    notes: ["addresses entered by hand (no Docker socket)"],
  };
}

// ------------------------------------------------------------------ reader

interface ReaderOutcome {
  mongoUrl: string;
  lines: string[];
  /** False when a condition could not be run: the lines say so, nothing was proved. */
  checked: boolean;
  /** The connection the account was proven through; this run reaches MongoDB there. */
  provenUrl?: string;
  /** The address this run reached MongoDB under, when it had to name one. */
  reach?: { host: string; port: number };
  /** The administrator this run was given (in memory only), when it asked for one. */
  admin?: { user: string; password: string };
}

/**
 * The read-only account: the stored connection string is verified, not
 * re-created. Only when it is missing or does not fit does the run ask for the
 * administrative credential — and it does not keep it.
 */
async function ensureReader(deps: InitDeps, facts: Facts, existing: Map<string, string>, ask: Asker): Promise<ReaderOutcome> {
  const verify = deps.verifyReader ?? verifyReader;
  const create = deps.createReaderUser ?? createReaderUser;
  const database = existing.get("RCSEARCH_MONGO_DB") ?? facts.mongo.database;

  const stored = existing.get("RCSEARCH_MONGO_URL");
  if (stored !== undefined && stored.trim().length > 0) {
    const probe = await verify(stored, database);
    const verdict = readerVerdict(probe);
    if (verdict.ok) return { mongoUrl: stored, lines: verdict.lines, checked: true, provenUrl: stored };
    // The stored string names the host inside the installation's network
    // (`mongo`), which does not resolve outside it. The address this run does
    // reach is known from the socket — the same check there decides whether the
    // account fits or the account itself is the problem. Without such an address
    // the run asks nothing beyond what it already has: a second run that only
    // verifies a stored value may not turn into a questionnaire (K-108).
    const reach = reachWithoutAsking(deps, facts);
    // `byAddress !== undefined` cannot be false at runtime (replaceConnectionHost
    // always returns a string); it is here because the compiler only narrows the
    // type through it.
    const byAddress = reach === undefined ? undefined : replaceConnectionHost(stored, reach.host, reach.port);
    if (reach !== undefined && byAddress !== undefined && byAddress !== stored) {
      const retried = readerVerdict(await verify(byAddress, database));
      if (retried.ok) {
        return {
          mongoUrl: stored,
          lines: [...retried.lines, `(verified through ${reach.host}:${reach.port})`],
          checked: true,
          provenUrl: byAddress,
          reach,
        };
      }
      // Not checked there either: the account stays unproven, and the stored
      // value — which the service containers use and this run cannot reach — is
      // not the reason.
      if (!retried.checked) {
        return { mongoUrl: stored, lines: [...retried.lines, notCheckedLine(reach)], checked: false };
      }
      writeLines(deps, retried.lines);
    } else if (!verdict.checked) {
      return { mongoUrl: stored, lines: [...verdict.lines, notCheckedLine(reach)], checked: false };
    } else {
      // The check ran and the account does not fit: that is a finding, and the
      // failing condition has to be readable before the repair starts.
      writeLines(deps, verdict.lines);
    }
    deps.io.write("the stored MongoDB connection does not fit; repairing the account");
  }

  const adminUser = await ask({
    env: "MRS_INIT_MONGO_ADMIN_USER",
    question: "MongoDB administrative account (needs the right to create users)",
    fallback: "admin",
  });
  const adminPassword = await ask({
    env: "MRS_INIT_MONGO_ADMIN_PASSWORD",
    question: `Password of the MongoDB account ${adminUser} (not stored)`,
    secret: true,
  });

  const reach = await reachableMongo(deps, facts, ask);
  const adminUrl = adminUrlFor({
    target: { ...facts.mongo, ...(reach.port === facts.mongo.port ? {} : { port: reach.port }) },
    user: adminUser,
    password: adminPassword,
    host: reach.host,
  });
  const set = (deps.replicaSetName ?? readReplicaSetName);
  const setName = await set(adminUrl);
  const target: MongoTarget = { ...facts.mongo, ...(setName === undefined ? {} : { replicaSet: setName }) };
  const password = generateReaderPassword(deps.random ?? systemRandom);

  // Only the installation that holds the account's credential (its `.env` names
  // it) or an explicit --overwrite may give an existing account a new password.
  const takeOver = (stored !== undefined && stored.trim().length > 0) || deps.overwrite === true;
  const created = await create({ adminUrl, database, user: READER_USER, password, takeOver });
  const mongoUrl = readerUrl({ target, user: READER_USER, password });
  // Verify through the address this run can reach; `.env` keeps the name the
  // service containers use, which does not resolve here.
  const provenUrl = replaceConnectionHost(mongoUrl, reach.host, reach.port);
  const probe = await verify(provenUrl, database);
  const verdict = readerVerdict(probe);
  if (!verdict.ok) {
    // The account already carries the newly generated password (create/reset ran
    // before this proof). Saying "nothing was written" would hide that a running
    // installation's account no longer matches its .env.
    //
    // The opening names what happened: a check that could not run is no finding
    // about the account (K-108).
    const opening = verdict.checked
      ? "the read-only account does not fit the service:"
      : "the read-only account could not be checked:";
    throw new InitFailure(
      `${opening}\n  ${verdict.lines.join("\n  ")}\n` +
        (created.created
          ? `Nothing was written to .env, but the account ${READER_USER} was created with a password this run no longer holds.`
          : `Nothing was written to .env, but the password of ${READER_USER} was already reset to a value this run no longer holds — ` +
            "an installation that used this account has to be pointed at a working one.") +
        " Fix the cause named above and run init again (it sets a new password and writes it).",
    );
  }
  return {
    mongoUrl,
    lines: [created.line, ...verdict.lines],
    checked: true,
    provenUrl,
    reach,
    admin: { user: adminUser, password: adminPassword },
  };
}

/** The failing conditions of a check that ran, so the repair starts from a named cause. */
function writeLines(deps: InitDeps, lines: string[]): void {
  for (const line of lines) deps.io.write(line);
}

/**
 * The sentence that keeps a check which did not run out of the account's verdict
 * (K-108): nothing was measured, so `.env` stays as it is and the line says why.
 */
function notCheckedLine(reach: { host: string; port: number } | undefined): string {
  if (reach === undefined) {
    return (
      "the stored connection was not changed: this run knows no address for MongoDB besides the one it names " +
      "(mount the Docker socket or set MRS_INIT_MONGO_HOST to have it checked)"
    );
  }
  // The address is operator text (MRS_INIT_MONGO_HOST) or a socket answer, and
  // this line is printed and often pasted into a report: no control characters.
  const shown = reach.host.replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
  return `the stored connection was not changed: this run cannot reach MongoDB at ${shown}:${reach.port}`;
}

function parseReach(text: string, port: number): { host: string; port: number } {
  const colon = text.lastIndexOf(":");
  if (colon === -1) return { host: text, port };
  const given = Number(text.slice(colon + 1));
  // A value entered by hand: a port that is not one falls back instead of
  // aiming the connection at port NaN.
  return { host: text.slice(0, colon), port: Number.isInteger(given) && given > 0 && given <= 65535 ? given : port };
}

/**
 * The address this run reaches MongoDB under, when one is already known: the
 * socket's container address, or `MRS_INIT_MONGO_HOST`. Asking is the caller's
 * business — a second run that only verifies a stored value asks nothing.
 */
function reachWithoutAsking(deps: InitDeps, facts: Facts): { host: string; port: number } | undefined {
  const given = facts.mongoReachHost ?? fromEnv(deps.env, "MRS_INIT_MONGO_HOST");
  return given === undefined ? undefined : parseReach(given, facts.mongo.port);
}

/** Host and port this run uses for MongoDB, asked only when nothing named them. */
async function reachableMongo(deps: InitDeps, facts: Facts, ask: Asker): Promise<{ host: string; port: number }> {
  const known = reachWithoutAsking(deps, facts);
  if (known !== undefined) return known;
  const text = await ask({
    env: "MRS_INIT_MONGO_HOST",
    question: "MongoDB as this run reaches it (host:port)",
    // Inside the installation's network the service name resolves; outside it a
    // fallback would try to reach `mongo` and fail with a name-resolution error
    // that does not say what to do.
    ...(deps.interactive ? { fallback: `${facts.mongo.host}:${facts.mongo.port}` } : {}),
  });
  return parseReach(text, 27017);
}

// ------------------------------------------------------------- Rocket.Chat

/** The three entries, as the file that writes them defines them. */
function setupTarget() {
  return { anchorHtml: ANCHOR_HTML, loaderScript: loaderScript(BASE_PATH), blockVisible: true };
}

function matches(setting: SetupSetting | undefined, wanted: unknown): boolean {
  if (setting === undefined || setting.found !== true) return false;
  return JSON.stringify(setting.value) === JSON.stringify(wanted);
}

/**
 * The value of `RCSEARCH_TRUST_PROXY`: the discovered proxy address, or what the
 * file already says.
 *
 * `loopback` is the assumption init wrote itself, so a discovered address
 * replaces it (an installation from 1.0.0-1.0.2 would keep the wrong value
 * forever). Every other value came from the operator and stays.
 */
function trustProxyValue(existing: Map<string, string>, facts: Facts): string {
  const stored = (existing.get("RCSEARCH_TRUST_PROXY") ?? "").trim();
  if (facts.trustProxy === undefined) return stored.length === 0 ? "loopback" : stored;
  return stored.length === 0 || stored === "loopback" ? facts.trustProxy : stored;
}

export interface RocketChatOutcome {
  lines: string[];
  siteUrl?: string;
  language?: string;
}

const SETTINGS_READ = [
  "Layout_Home_Body",
  "Layout_Home_Custom_Block_Visible",
  "Custom_Script_Logged_In",
  "Site_Url",
  "Language",
  "First_Channel_After_Login",
];

/**
 * The Rocket.Chat part, through Rocket.Chat's own database: the entries are read
 * with the read-only account and written — only when one differs — with the
 * MongoDB administrator. No Rocket.Chat account, token or second factor is
 * involved: the REST API asks an administrator with two-factor authentication for
 * a code this run cannot give (measured on 8.9.1).
 *
 * Rocket.Chat reads its settings on start and does not notice a change in the
 * database while it runs, so a write is followed by a restart of its container
 * (through the Docker socket), or by the instruction to restart it.
 */
async function ensureRocketChat(
  deps: InitDeps,
  facts: Facts,
  existing: Map<string, string>,
  ask: Asker,
  reader: ReaderOutcome,
): Promise<RocketChatOutcome> {
  const open = deps.openSettings ?? openSettingsStore;
  const database = existing.get("RCSEARCH_MONGO_DB") ?? facts.mongo.database;
  const lines: string[] = [];

  let readUrl = reader.provenUrl;
  let reach = reader.reach ?? reachWithoutAsking(deps, facts);
  if (readUrl === undefined) {
    // A later run that could not reach MongoDB checks nothing and asks nothing
    // (K-108); a first run needs the entries and the site address, so it asks.
    if (storedValue(existing, "RCSEARCH_LOADER_URL", "").length > 0 && reach === undefined) {
      lines.push(
        "Rocket.Chat entries not checked: this run reaches no MongoDB (mount the Docker socket or set MRS_INIT_MONGO_HOST)",
      );
      return { lines };
    }
    reach = reach ?? (await reachableMongo(deps, facts, ask));
    readUrl = replaceConnectionHost(reader.mongoUrl, reach.host, reach.port);
  }

  const values = new Map<string, SetupSetting>();
  const readStore = await openOrFail(open, readUrl, database, "read");
  try {
    for (const id of SETTINGS_READ) values.set(id, await readStore.getSetting(id));
  } finally {
    await readStore.close();
  }
  const outcome: RocketChatOutcome = { lines };
  const siteUrl = textOf(values.get("Site_Url"));
  const language = textOf(values.get("Language"));
  if (siteUrl !== undefined) outcome.siteUrl = siteUrl;
  if (language !== undefined) outcome.language = language;

  // P8: a fresh login that lands in a channel means people do not see the
  // search on the start page in display mode "home". A hint, never a change —
  // the setting is the operator's choice.
  const firstChannel = textOf(values.get("First_Channel_After_Login"));
  if (firstChannel !== undefined && firstChannel.trim().length > 0) {
    lines.push(
      // printableText: the summary goes to the operator's shell, and a CR or ESC
      // in a Rocket.Chat setting would rewrite the line.
      `First_Channel_After_Login sends a fresh login to "${printableText(firstChannel)}" instead of the home page; ` +
        "in display mode \"home\" the search is then not on the start page after login. " +
        "Clear the setting in Rocket.Chat if the start page should show it — init leaves it as it is (docs/install.md, troubleshooting).",
    );
  }

  if (settingsFit(values)) {
    lines.push("Rocket.Chat entries already in place (read from the database, nothing written)");
    return outcome;
  }

  const admin = reader.admin ?? {
    user: await ask({
      env: "MRS_INIT_MONGO_ADMIN_USER",
      question: "MongoDB administrative account (writes Rocket.Chat's three entries)",
      fallback: "admin",
    }),
    password: "",
  };
  if (reader.admin === undefined) {
    admin.password = await ask({
      env: "MRS_INIT_MONGO_ADMIN_PASSWORD",
      question: `Password of the MongoDB account ${admin.user} (not stored)`,
      secret: true,
    });
  }
  const writeReach = reach ?? (await reachableMongo(deps, facts, ask));
  const adminUrl = adminUrlFor({
    target: { ...facts.mongo, ...(writeReach.port === facts.mongo.port ? {} : { port: writeReach.port }) },
    user: admin.user,
    password: admin.password,
    host: writeReach.host,
  });
  const writeStore = await openOrFail(open, adminUrl, database, "write");
  let changed: string[];
  try {
    const result = await applySetup({
      client: writeStore,
      // The backup belongs in the installation directory: it is the way back,
      // and the run does not know the service's data directory.
      backup: fileBackupStore(join(deps.dir, "setup-backup.json")),
      url: facts.internalUrl,
      target: setupTarget(),
      now: deps.now,
      log: (line) => deps.io.write(`  ${line}`),
    });
    changed = result.changed;
    lines.push(`Rocket.Chat: ${result.changed.length} setting(s) written in its database, ${result.unchanged.length} unchanged`);
  } finally {
    await writeStore.close();
  }
  if (changed.length > 0) lines.push(...(await restartRocketChat(deps, facts)));
  return outcome;
}

/** A connection to the settings, or a failure that names where and why. */
async function openOrFail(
  open: NonNullable<InitDeps["openSettings"]>,
  url: string,
  database: string,
  purpose: "read" | "write",
): Promise<SettingsStore> {
  try {
    return await open({ url, database });
  } catch (error) {
    throw new InitFailure(
      `Rocket.Chat's settings could not be opened to ${purpose} them: ${redactConnection((error as Error).message)}. ` +
        "Nothing was written to Rocket.Chat or .env.",
    );
  }
}

/** A driver message can carry the connection string; the password goes before it is printed. */
function redactConnection(text: string): string {
  return text.replace(/(mongodb(?:\+srv)?:\/\/[^:/@\s]+):[^@\s]+@/g, "$1:***@");
}

/**
 * Restarts Rocket.Chat so it serves the new entries, and waits until it answers
 * again. A failure keeps the written entries — they are right — and tells the
 * operator to restart by hand.
 */
async function restartRocketChat(deps: InitDeps, facts: Facts): Promise<string[]> {
  const byHand =
    "restart Rocket.Chat now so it serves the new entries — it reads them on start " +
    "(e.g. `docker restart <rocket.chat container>`)";
  if (facts.container === undefined || deps.restartContainer === undefined) return [byHand];
  const started = Date.now();
  try {
    await deps.restartContainer(facts.container);
    await (deps.waitForRocketChat ?? waitForRocketChat)(facts.adminUrl);
  } catch (error) {
    return [`restart of Rocket.Chat failed (${(error as Error).message}); the entries are written — ${byHand}`];
  }
  return [`Rocket.Chat restarted to serve the new entries; it answered again after ${Math.round((Date.now() - started) / 1000)} s`];
}

/** Polls Rocket.Chat's info endpoint until it answers 200. */
async function waitForRocketChat(url: string): Promise<void> {
  const deadline = Date.now() + RESTART_WAIT_MS;
  for (;;) {
    try {
      const response = await fetch(`${url}/api/info`, { signal: AbortSignal.timeout(5_000) });
      if (response.status === 200) return;
    } catch {
      // Not up yet.
    }
    if (Date.now() > deadline) throw new Error(`Rocket.Chat did not answer under ${url} within ${RESTART_WAIT_MS / 1000} s`);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
}

function settingsFit(values: Map<string, SetupSetting>): boolean {
  const target = setupTarget();
  // The text fields count as in place when merging would not change them: the
  // loader stands in front, the anchor beside the operator's home page — and the
  // script carries the escapes applySetup writes (src/setup/apply.ts). A field
  // with a raw character outside ASCII would otherwise read as "in place" while
  // the served bundle is cut.
  const text = (id: string): string | undefined => {
    const setting = values.get(id);
    return setting?.found === true && typeof setting.value === "string" ? setting.value : undefined;
  };
  const body = text("Layout_Home_Body");
  const script = text("Custom_Script_Logged_In");
  return (
    body !== undefined &&
    mergeAnchor(body, target.anchorHtml) === body &&
    matches(values.get("Layout_Home_Custom_Block_Visible"), target.blockVisible) &&
    script !== undefined &&
    escapeNonAscii(mergeLoader(script, target.loaderScript)) === script
  );
}

function textOf(setting: SetupSetting | undefined): string | undefined {
  if (setting === undefined || setting.found !== true) return undefined;
  const value = setting.value;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}


// -------------------------------------------------------------------- run

/**
 * The installation's identity (K-106): the name it occupies, the port it
 * publishes, the volume names it keeps and the two network ranges.
 *
 * Resolved before the first side effect — the run writes Rocket.Chat settings
 * and issues a token before it writes `.env`; a name that collides has to stop it
 * before that, not after.
 */
interface Installation {
  project: string;
  port: string;
  volumes: { opensearch: string; search: string };
  subnets: { default: string; extract: string };
}

async function resolveInstallation(
  deps: InitDeps,
  existing: Map<string, string>,
  say: (line: string) => void,
  ask: Asker,
): Promise<Installation> {
  const present = (key: string): string | undefined => {
    const value = existing.get(key);
    return value === undefined || value.trim().length === 0 ? undefined : value.trim();
  };
  /** A stored value wins; recomputing it would move a running installation. */
  const keepStored = (key: string, fallback: string): string => present(key) ?? fallback;
  const firstInstall = existing.size === 0;

  let resources: DockerResource[] | undefined;
  let unchecked: string | undefined;
  if (deps.inspectResources === undefined) {
    unchecked = "no Docker socket is mounted";
  } else {
    try {
      resources = await deps.inspectResources();
    } catch (error) {
      unchecked = `the Docker socket did not answer (${(error as Error).message})`;
    }
  }

  const storedProject = present("COMPOSE_PROJECT_NAME");
  const legacyOwned = resources === undefined ? { containers: [], volumes: [] } : ownedLegacy(resources, LEGACY_PROJECT);
  // An installation from before K-106 always carried the project name
  // myrocketsearch, and its .env carries the generated secret. With the socket
  // the old volumes prove it; without one the .env is all the run has — and
  // inventing a fresh name there would mount two empty volumes over an index
  // that is still on disk.
  const looksLegacy = !firstInstall && present("RCSEARCH_SECRET_KEY") !== undefined && storedProject === undefined;
  const adoptLegacy =
    looksLegacy && (resources === undefined || legacyOwned.volumes.length > 0 || legacyOwned.containers.length > 0);

  const given = deps.name === undefined || deps.name.trim().length === 0 ? undefined : deps.name.trim();
  let project: string;
  let ignoredName: string | undefined;
  if (storedProject !== undefined) {
    // `--name chat` and a stored `mrs-chat` are the same installation; only a
    // name that really differs would point the run at other containers.
    const wanted = given === undefined ? storedProject : withProjectPrefix(given);
    if (wanted !== storedProject) {
      throw new InitFailure(
        `.env already names the installation "${storedProject}"; --name ${given} would create a second set of ` +
          "containers and leave the data in the old volumes behind. Change COMPOSE_PROJECT_NAME in .env if that is intended.",
      );
    }
    project = storedProject;
  } else if (adoptLegacy) {
    // The old project name wins over a name the caller passed: the volumes, and
    // with them the index, belong to it. A rename here would start on an empty
    // index while the data stays where it is.
    project = LEGACY_PROJECT;
    if (given !== undefined && withProjectPrefix(given) !== LEGACY_PROJECT) ignoredName = given;
  } else if (given !== undefined) {
    project = withProjectPrefix(given);
  } else {
    // The installation's directory names a local run. In the container the
    // directory is only the mount point the operator chose (/out), so every
    // installation would be called "out" and the second would collide with the
    // first: there the run has to be told (MRS_INIT_NAME / --name / the answer).
    const derived = deps.nameFromDirectory === false ? undefined : installationName(deps.dir);
    project = withProjectPrefix(
      await ask({
        env: "MRS_INIT_NAME",
        question:
          "Installation name (compose project; letters, digits, - and _; the prefix mrs- is added if missing). " +
          "Two installations on one host differ by this name. The installation directory is mounted into the " +
          'container, so the run cannot derive it: pass -e MRS_INIT_NAME="$(basename "$PWD")" or answer here',
        ...(derived === undefined ? {} : { fallback: derived }),
      }),
    );
  }
  if (!validInstallationName(project)) {
    throw new InitFailure(
      `The installation name "${project}" is not usable: Docker accepts a lowercase letter or digit first, ` +
        "then lowercase letters, digits, - and _. Pass --name with a valid name.",
    );
  }

  // The volumes of a pre-K-106 installation stay where the index and the settings
  // are; a fresh installation names its own. A hand-edited name wins on later
  // runs — recomputing it would start the installation on an empty volume.
  const defaults = defaultVolumeNames(project);
  // Without a socket the old volume names cannot be verified; the .env of a
  // pre-K-106 installation is the evidence that they are meant, so they are kept
  // rather than replaced by two fresh ones.
  const assumed = adoptLegacy && resources === undefined;
  const pinned =
    project !== LEGACY_PROJECT
      ? { containers: [], volumes: [] as string[] }
      : resources !== undefined
        ? ownedLegacy(resources, project)
        : { containers: [] as string[], volumes: assumed ? [LEGACY_VOLUMES.opensearch, LEGACY_VOLUMES.search] : [] };
  const keepLegacyVolume = (name: string): boolean => pinned.volumes.includes(name);
  const volumes = {
    opensearch: keepStored(
      "RCSEARCH_OPENSEARCH_VOLUME",
      keepLegacyVolume(LEGACY_VOLUMES.opensearch) ? LEGACY_VOLUMES.opensearch : defaults.opensearch,
    ),
    search: keepStored(
      "RCSEARCH_SEARCH_VOLUME",
      keepLegacyVolume(LEGACY_VOLUMES.search) ? LEGACY_VOLUMES.search : defaults.search,
    ),
  };
  const names = installationNames(project, volumes);

  if (resources !== undefined) {
    const collisions = foreignResources(resources, names, project, firstInstall);
    if (collisions.length > 0) {
      const findings = collisions.map(
        (entry) =>
          `${entry.kind} ${entry.name} ${entry.project === undefined ? "belongs to no compose project" : `belongs to the compose project ${entry.project}`}`,
      );
      // Only a volume can be taken over: compose mounts it under the name it
      // already has. A container keeps its name and the network keeps its
      // settings, so `up -d` would fail right after an "adoption" that claimed
      // the problem was solved.
      const notAdoptable = collisions.filter((entry) => entry.kind !== "volume");
      if (deps.overwrite !== true || notAdoptable.length > 0) {
        const advice =
          notAdoptable.length > 0
            ? "A container or network of these names cannot be taken over: remove it (docker rm / docker network rm) " +
              "or choose a name of your own (--name). Nothing was written."
            : "--overwrite adopts these names and keeps their content; a name of your own (--name) installs beside them. " +
              "Nothing was written.";
        throw new InitFailure([...findings, advice].join("\n"));
      }
      for (const entry of collisions) {
        const owner = entry.project === undefined ? "no compose project" : `compose project ${entry.project}`;
        say(`adopts ${entry.kind} ${entry.name} (${owner}) — its content stays and this installation writes into it`);
      }
    }
  }

  // The port: kept when stored (a second run must not move a running service),
  // otherwise the first free one from 8080. A port that this installation's own
  // container publishes counts as free — `docker compose up -d` recreates that
  // container, and a legacy installation therefore keeps 8080 while its old
  // containers still hold it. The gap between this probe and the start is
  // documented in docs/install.md.
  const storedPort = present("RCSEARCH_HOST_PORT");
  const usablePort = storedPort !== undefined && /^\d+$/.test(storedPort) && Number(storedPort) > 0 && Number(storedPort) < 65536;
  let port: string;
  if (usablePort) {
    port = storedPort;
    say(`keeps RCSEARCH_HOST_PORT=${port}`);
  } else {
    const ownedPorts = new Set(
      (resources ?? [])
        .filter((entry) => entry.kind === "container" && entry.project === project)
        .flatMap((entry) => entry.ports ?? []),
    );
    const probe = deps.portFree ?? isPortFree;
    const found = await firstFreePort(8080, async (candidate) => ownedPorts.has(candidate) || (await probe(candidate)));
    port = String(found);
    if (found === 8080 && ownedPorts.has(8080)) {
      say("port 8080 is held by this installation's own container and stays the published port");
    } else if (found !== 8080) {
      say(`port 8080 is taken (by another program); this installation publishes 127.0.0.1:${found}`);
    }
  }
  // The installation's identity, made visible: the name the run found, and — when
  // an existing installation was adopted — why that name, and which volumes that
  // keeps. A copied `.env` would adopt the same volumes; the line is the place
  // where the operator notices.
  if (adoptLegacy) {
    say(
      `adopts the existing installation ${LEGACY_PROJECT}: its volumes ${pinned.volumes.join(", ")} belong to it and are kept` +
        (assumed ? " (not verified: no Docker socket)" : ""),
    );
    if (assumed) {
      say(
        "without the Docker socket, this .env is the only evidence that those volumes are this installation's; " +
          "a copied .env would name another installation's index. Check `docker volume ls` before the first start.",
      );
    }
  }
  say(`installation name: ${project}`);
  say(`service on 127.0.0.1:${port}`);

  // Two installations must not claim the same address space: the ranges are
  // chosen against the networks this host already carries (Docker's, not the
  // host's own interfaces), ignoring this installation's own networks so that a
  // second run keeps what it chose. A stored range survives on its own — losing
  // the other one to a fresh pick would undo exactly what the operator set.
  const takenSubnets = (resources ?? [])
    .filter((entry) => entry.kind === "network" && (firstInstall || entry.project !== project))
    .flatMap((entry) => entry.subnets ?? []);
  const storedDefault = present("RCSEARCH_SUBNET_DEFAULT");
  const storedExtract = present("RCSEARCH_SUBNET_EXTRACT");
  const usableSubnet = (value: string | undefined): value is string =>
    value !== undefined && isSubnet(value);
  const missing = [usableSubnet(storedDefault) ? undefined : "default", usableSubnet(storedExtract) ? undefined : "extract"].filter(
    (entry): entry is "default" | "extract" => entry !== undefined,
  );
  const picked = missing.length === 0 ? [] : freeSubnets(takenSubnets, missing.length);
  const subnets = {
    default: usableSubnet(storedDefault) ? storedDefault : (picked.shift() as string),
    extract: usableSubnet(storedExtract) ? storedExtract : (picked.shift() as string),
  };

  if (unchecked !== undefined) {
    // Never a silent pass: the operator gets the names and ranges to look for.
    say(
      `the names of this installation were not checked: ${unchecked}. Verify by hand that nothing of ` +
        `these names exists: docker ps -a, docker volume ls, docker network ls — ` +
        `${[...names.containers, ...names.volumes, ...names.networks].join(", ")}. ` +
        `The network ranges ${subnets.default} and ${subnets.extract} were picked without that check.`,
    );
  }
  if (pinned.containers.length > 0) {
    say(
      `the containers ${pinned.containers.join(", ")} carry this installation's old names and hold the same data; ` +
        "stop them with the old compose file (docker compose down) before `docker compose up -d` with the new one — " +
        "two containers must not mount the same index volume",
    );
  }
  return { project, port, volumes, subnets };
}

export async function runInit(deps: InitDeps): Promise<InitResult> {
  const random = deps.random ?? systemRandom;
  const ask = asker(deps);
  // The first side effect writes Rocket.Chat settings and issues a token; if the
  // directory cannot be written, the run must stop before that, not after it.
  await ensureWritableDirectory(deps.dir);
  const { text, values: existing } = await readExisting(deps.dir);
  const summary: string[] = [];
  // Printed as it happens: a step that fails after five minutes should not hide
  // which of them succeeded. Everything goes through `say` — a second loop over
  // the collected lines printed each of them twice.
  const say = (line: string): void => {
    summary.push(line);
    deps.io.write(line);
  };

  // Before the first side effect: the name, the port, the volumes and the two
  // network ranges, and the check that none of those names belongs to somebody
  // else (K-106).
  const installation = await resolveInstallation(deps, existing, say, ask);

  const facts = await resolveFacts(deps, existing, ask);
  for (const note of facts.notes) say(note);

  const reader = await ensureReader(deps, facts, existing, ask);
  for (const line of reader.lines) say(line);

  const rocketChat = await ensureRocketChat(deps, facts, existing, ask, reader);
  for (const line of rocketChat.lines) say(line);

  const loaderUrl = storedValue(
    existing,
    "RCSEARCH_LOADER_URL",
    rocketChat.siteUrl === undefined ? "" : loaderUrlFor(rocketChat.siteUrl, BASE_PATH),
  );
  if (loaderUrl.length === 0) {
    throw new InitFailure(
      "Rocket.Chat did not report a Site_Url, so the loader address cannot be derived. " +
        "Set it in .env as RCSEARCH_LOADER_URL (the address the browser loads Rocket.Chat under, e.g. https://chat.example.org/rc-search/static/loader.js) and run init again.",
    );
  }
  if (rocketChat.language !== undefined && indexLanguageFor(rocketChat.language) === "de") {
    summary.push(
      "Rocket.Chat speaks German: RCSEARCH_INDEX_LANGUAGE=de. The German analyzer needs the word list; " +
        "the one-shot service analyzer-resources creates it on the first start (it fetches the distribution " +
        "packages once and does nothing on later starts). Nothing to do by hand.",
    );
  }

  const keep = (key: string, fallback: string): string => storedValue(existing, key, fallback);
  // The interface defaults to English, so a non-German instance needs no pinned
  // value: writing `en` would mask a `de` stored in the administration on every
  // upgrade. The key is therefore written only when the instance language asks
  // for German, or when the file already names it (K-107).
  const uiLanguage = uiLanguageFor(rocketChat.language);
  // An empty assignment (deploy/env.example ships one) counts as not set: init
  // must not turn it into a pin of en that masks a stored de.
  const namedUiLanguage = (existing.get("RCSEARCH_UI_LANGUAGE") ?? "").trim().length > 0;
  const pinUiLanguage = namedUiLanguage || uiLanguage === "de";
  const wanted = [
    // MRS_VERSION is not written: the compose file carries the release tag as its
    // default, and a run from a locally built image would otherwise pin that
    // image's version and make the next `docker compose build` look like a release.
    // The identity of the installation (K-106): compose derives container,
    // volume and network names from it, and the port is the one the run found.
    { key: "COMPOSE_PROJECT_NAME", value: installation.project },
    { key: "RCSEARCH_HOST_PORT", value: installation.port },
    { key: "RCSEARCH_OPENSEARCH_VOLUME", value: installation.volumes.opensearch },
    { key: "RCSEARCH_SEARCH_VOLUME", value: installation.volumes.search },
    { key: "RCSEARCH_SUBNET_DEFAULT", value: installation.subnets.default },
    { key: "RCSEARCH_SUBNET_EXTRACT", value: installation.subnets.extract },
    { key: "RCSEARCH_RC_NETWORK", value: facts.network },
    { key: "RCSEARCH_MONGO_URL", value: reader.mongoUrl },
    { key: "RCSEARCH_MONGO_DB", value: keep("RCSEARCH_MONGO_DB", facts.mongo.database) },
    { key: "RCSEARCH_RC_INTERNAL_URL", value: facts.internalUrl },
    { key: "RCSEARCH_SETUP_URL", value: address(keep("RCSEARCH_SETUP_URL", facts.internalUrl)) },
    { key: "RCSEARCH_LOADER_URL", value: loaderUrl },
    { key: "RCSEARCH_SECRET_KEY", value: keep("RCSEARCH_SECRET_KEY", generateSecretKey(random)) },
    {
      key: "OPENSEARCH_INITIAL_ADMIN_PASSWORD",
      value: keep("OPENSEARCH_INITIAL_ADMIN_PASSWORD", generateAdminPassword(random)),
    },
    { key: "RCSEARCH_OPENSEARCH_USER", value: keep("RCSEARCH_OPENSEARCH_USER", "admin") },
    { key: "RCSEARCH_ADMIN_ROLES", value: keep("RCSEARCH_ADMIN_ROLES", "admin") },
    { key: "RCSEARCH_INDEX_LANGUAGE", value: keep("RCSEARCH_INDEX_LANGUAGE", indexLanguageFor(rocketChat.language)) },
    ...(pinUiLanguage
      ? [{ key: "RCSEARCH_UI_LANGUAGE", value: keep("RCSEARCH_UI_LANGUAGE", uiLanguage) }]
      : []),
    // A discovered address when the socket found the proxy container in the
    // Rocket.Chat network (P7); otherwise the assumption that it runs on this
    // host. `loopback` was init's own default before, so a discovered address
    // replaces it — an installation from 1.0.0-1.0.2 would otherwise keep the
    // wrong value forever. Any other value is the operator's and stays.
    { key: "RCSEARCH_TRUST_PROXY", value: trustProxyValue(existing, facts) },
  ];

  const changes = planEnv(existing, wanted);
  // A key the previous model left behind: the administrative password has no
  // place in this file any more (the self check reads the settings from the
  // database).
  const obsolete = ["RCSEARCH_SETUP_PASSWORD", "RCSEARCH_SETUP_ADMIN"].filter((key) => existing.has(key));
  const header =
    `# Written by \`init\` (MyRocketSearch ${deps.version}) on ${(deps.now?.() ?? new Date()).toISOString().slice(0, 10)}.\n` +
    "# Secrets: keep this file at chmod 600 and out of version control. Re-running init changes only what differs.";
  const next = applyEnvChanges(text, changes, header);
  const target = join(deps.dir, ".env");
  const written = changes.length > 0 ? (obsolete.length > 0 ? removeLines(next, obsolete) : next) : undefined;
  if (written !== undefined) {
    await mkdir(deps.dir, { recursive: true });
    await writeSecretFile(target, written);
  } else if (obsolete.length > 0) {
    // Nothing else to write, but the file still has to lose the old password.
    await writeSecretFile(target, removeLines(text, obsolete));
  }
  // The mode is enforced on every run, not only when something changed: an .env
  // that came from a backup or from `cp` elsewhere may be wider, and this file
  // carries the access token as well as the generated secrets.
  const tightened = await enforceOwnerOnly(target);
  if (tightened !== undefined) say(tightened);
  for (const key of obsolete) say(`removed ${key} from .env (the self check reads Rocket.Chat's settings from the database)`);

  for (const line of describeChanges(changes)) say(line);
  if (changes.some((change) => change.key === "RCSEARCH_TRUST_PROXY")) {
    // Named as what it is: a found address and an assumption must not read alike.
    say(
      facts.trustProxy === undefined
        ? "RCSEARCH_TRUST_PROXY=loopback is an assumption: it holds when the reverse proxy runs on this host. " +
            "A proxy in its own container network arrives from that network — set the variable to the proxy's address " +
            "(docs/install.md, step 4). The self check only asks whether the variable is set."
        : `RCSEARCH_TRUST_PROXY=${facts.trustProxy} is the address of the container that publishes a web port in ` +
            `${facts.network} — the proxy in front of Rocket.Chat.`,
    );
  }
  if (changes.length === 0 && obsolete.length === 0 && tightened === undefined) {
    say(
      reader.checked
        ? "nothing to change — .env already carries every value, and the installation fits it"
        : "nothing to change — .env already carries every value; the read-only account was not checked, " +
            "so this run is no proof that the installation fits it — `docker compose exec rc-search " +
            "node src/cli/rcsearch.ts doctor` answers it from inside the container",
    );
  } else if (changes.length === 0) {
    say("no value changed; .env was touched for the points above");
  } else {
    say("next: docker compose up -d");
    say(
      "next: docker compose exec rc-search node src/cli/rcsearch.ts status   " +
        "(the indexer builds the first index by itself; nothing to start by hand)",
    );
    say("next: docker compose exec rc-search node src/cli/rcsearch.ts doctor");
  }
  return { changed: changes, summary };
}

/**
 * Writes the secret file through a temporary name and renames it into place: a
 * crash or a full disk then leaves the previous file, not half a file whose
 * missing RCSEARCH_SECRET_KEY would make every stored provider credential
 * unreadable. `O_NOFOLLOW` on the temporary name and a rename (which replaces a
 * symlink itself) keep a planted link from redirecting the write.
 */
async function writeSecretFile(path: string, content: string): Promise<void> {
  const temporary = `${path}.init-${process.pid}.tmp`;
  const handle = await open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.chmod(0o600);
    await handle.writeFile(content);
    await handle.sync();
  } catch (error) {
    // Never leave a second copy of every secret behind under a name nothing
    // knows about.
    await handle.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
  await handle.close();
  await rename(temporary, path);
}

/**
 * Refuses early when the installation directory cannot be written. The run
 * creates a database account, writes three settings and issues a token before it
 * writes `.env`; without this check a root-owned directory would leave all of
 * that behind and no file naming the account's password.
 */
async function ensureWritableDirectory(dir: string): Promise<void> {
  try {
    await mkdir(dir, { recursive: true });
    await access(dir, constants.W_OK);
  } catch {
    throw new InitFailure(
      `the installation directory ${dir} is not writable by this run (uid ${process.getuid?.() ?? "?"}). ` +
        "Give the run the operator's identity (docker run --user \"$(id -u):$(id -g)\") or make the directory writable for it; " +
        "nothing was changed.",
    );
  }
}

/** Sets .env to 600 and says so when it was wider before. */
async function enforceOwnerOnly(path: string): Promise<string | undefined> {
  try {
    const stats = await lstat(path);
    const before = stats.mode & 0o777;
    if (before === 0o600) return undefined;
    await chmod(path, 0o600);
    return `tightened .env from ${before.toString(8)} to 600 (it carries the generated secrets and the access token)`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Drops the lines of the given keys, leaving everything else untouched. */
function removeLines(text: string, keys: string[]): string {
  const pattern = new RegExp(`^\\s*(?:export\\s+)?(?:${keys.join("|")})\\s*=`);
  return text
    .split(/\r?\n/)
    .filter((line) => !pattern.test(line))
    .join("\n");
}

/** What was written, without printing the value of a secret. */
export function describeChanges(changes: EnvChange[]): string[] {
  const secretKey = /(SECRET|PASSWORD|TOKEN)/;
  return changes.map((change) => {
    if (secretKey.test(change.key)) {
      return `wrote ${change.key} (secret${change.from === undefined ? ", newly generated" : ", replaced"})`;
    }
    // A connection string carries the password in its user information. The
    // summary is printed to a terminal and often pasted into a report. The class
    // is greedy to the last `@`: an unencoded `/` in a hand-edited password ends
    // the old pattern too early and printed the whole string.
    if (/^[a-z+]+:\/\/[^\s]*@/.test(change.to)) {
      const redacted = change.to.replace(/\/\/[^\s]*@/, "//***@");
      return change.from === undefined ? `wrote ${change.key}=${redacted}` : `wrote ${change.key}=${redacted} (was ${change.from.replace(/\/\/[^\s]*@/, "//***@")})`;
    }
    return change.from === undefined
      ? `wrote ${change.key}=${change.to}`
      : `wrote ${change.key}=${change.to} (was ${change.from})`;
  });
}

/** The socket discovery, when `/var/run/docker.sock` answers. */
export function dockerDiscoveryFromSocket(
  request: DockerRequest,
  container?: string,
): () => Promise<DockerDiscovery> {
  return () => discoverInstallation(request, container === undefined ? {} : { container });
}
