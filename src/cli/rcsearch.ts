// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Command line of the service (task 1.1 and 2.3): first fill, status, rebuild,
 * reconcile, stream and the HTTP service.
 *
 *   npm run rcsearch -- backfill [--version N] [--swap]
 *   npm run rcsearch -- swap --version N [--force]
 *   npm run rcsearch -- rebuild
 *   npm run rcsearch -- stream
 *   npm run rcsearch -- status [--json]
 *   npm run rcsearch -- --version
 *   npm run rcsearch -- reconcile
 *   npm run rcsearch -- setup [--restore]
 *   npm run rcsearch -- doctor [--json]
 *   npm run rcsearch -- extract [--limit N]
 *   npm run rcsearch -- server
 *
 * The settings come from the environment and the SQLite store under
 * RCSEARCH_DATA_DIR. A run that moves the alias does so only after the build is
 * complete (plan section 5).
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { createMongoClient, createOpenSearchClient } from "../clients.ts";
import { loadSettings, readSettingValue, type Settings } from "../config/settings.ts";
import { MemoryStore, openSqliteStore, type SettingsStore, type SqliteStore, type StateStore } from "../config/store.ts";
import { aliasHolders, swapAlias } from "../index/alias.ts";
import { runBackfill, type BackfillStats } from "../index/backfill.ts";
import { claimBuild } from "../index/build.ts";
import { createIndex, indexExists, indexNameFor, nextIndexVersion } from "../index/mapping.ts";
import { RECONCILE_RUN_KEY, runReconcile, startReconcileSchedule } from "../index/reconcile.ts";
import { runExtraction } from "../index/extract-run.ts";
import { collectStatus } from "../index/status.ts";
import { startStream } from "../index/stream.ts";
import { ANCHOR_HTML, applySetup, loaderScript, restoreSetup, type SetupClient } from "../setup/apply.ts";
import { fileBackupStore, resolveSetupConfig } from "../setup/config.ts";
import { dockerRestart, dockerSocketRequest, listResources } from "../setup/init-docker.ts";
import { dockerDiscoveryFromSocket, runInit } from "../setup/init-run.ts";
import { createClosedIo, createTerminalIo } from "../setup/prompt.ts";
import { runDoctorLive } from "../setup/live.ts";
import { loginAdmin, RocketChatSetupClient } from "../setup/rocketchat.ts";
import { openSettingsStore } from "../setup/settings-db.ts";
import { VERSION } from "../version.ts";

function flag(argv: string[], name: string): string | undefined {
  const position = argv.indexOf(name);
  return position === -1 ? undefined : argv[position + 1];
}

function section(title: string): void {
  process.stdout.write(`\n${title}\n${"-".repeat(title.length)}\n`);
}

async function withEnvironment<T>(work: (context: {
  settings: Settings;
  store: SettingsStore;
  state: StateStore;
  mongo: ReturnType<typeof createMongoClient>;
  os: ReturnType<typeof createOpenSearchClient>;
}) => Promise<T>): Promise<T> {
  const path = join(process.env.RCSEARCH_DATA_DIR ?? "/data", "data.sqlite");
  const settingsStore = openSqliteStore(path, "settings");
  const state = openSqliteStore(path, "state");
  const settings = loadSettings(process.env, settingsStore);
  const mongo = createMongoClient(settings);
  const os = createOpenSearchClient(settings);
  await mongo.connect();
  try {
    return await work({ settings, store: settingsStore, state, mongo, os });
  } finally {
    await mongo.close().catch(() => undefined);
    settingsStore.close();
    state.close();
  }
}

function printBackfill(stats: BackfillStats, index: string): void {
  section(`Backfill ${index}`);
  process.stdout.write(
    [
      `read:           ${stats.read}`,
      `indexed:        ${stats.indexed}`,
      `skipped:        ${stats.skipped}`,
      `batches:        ${stats.batches}`,
      `total time:     ${(stats.durationMs / 1000).toFixed(1)} s`,
      `p95 per batch:  ${stats.p95BatchMs} ms`,
    ].join("\n") + "\n",
  );
}

async function backfillCommand(argv: string[]): Promise<void> {
  await withEnvironment(async ({ settings, mongo, os }) => {
    const alias = settings.index.alias;
    const requested = flag(argv, "--version");
    const version = requested ? Number(requested) : await nextIndexVersion(os, alias);
    if (requested && !Number.isInteger(version)) throw new Error(`--version must be a number, was: ${requested}`);
    const index = indexNameFor(alias, version);
    if (await indexExists(os, index)) {
      throw new Error(`Index ${index} already exists — without --version the run takes the next free number.`);
    }
    await createIndex({ client: os, alias, version, lang: settings.index.language });
    const stats = await runBackfill({
      mongo,
      os,
      settings,
      index,
      onProgress: ({ indexed, total }) => process.stderr.write(`  ${indexed}/${total}\n`),
    });
    printBackfill(stats, index);
    if (argv.includes("--swap")) {
      const before = await aliasHolders(os, alias);
      await swapAlias(os, alias, index);
      section(`Alias ${alias}`);
      process.stdout.write(`before:  ${before.length > 0 ? before.join(", ") : "(none)"}\nafter:   ${index}\n`);
    } else {
      process.stdout.write(`\nAlias unchanged; to switch it use \`rebuild\` or \`backfill --swap\`.\n`);
    }
  });
}

async function rebuildCommand(): Promise<void> {
  await withEnvironment(async ({ settings, mongo, os }) => {
    const alias = settings.index.alias;
    // K-100: the indexer builds the first index itself. A manual rebuild running
    // at the same time would produce two indices for the same state, so the lock
    // applies here as well.
    const lease = await claimBuild(os, alias);
    if (lease === null) {
      throw new Error(
        "Another process is building an index right now (the indexer builds the first one when it starts). " +
          "Wait for it — the status card shows its progress — and run rebuild again.",
      );
    }
    try {
      const before = await aliasHolders(os, alias);
      const version = await nextIndexVersion(os, alias);
      const index = await createIndex({ client: os, alias, version, lang: settings.index.language });
      await lease.update({ index, stage: "backfill" });
      const stats = await runBackfill({ mongo, os, settings, index });
      printBackfill(stats, index);
      await lease.update({ stage: "swap", index, indexed: stats.indexed, total: stats.indexed });
      await swapAlias(os, alias, index);
      section(`Alias ${alias}`);
      // The previous index stays in place; it is not deleted, so that a
      // comparison or a return remains possible.
      process.stdout.write(`before:  ${before.length > 0 ? before.join(", ") : "(none)"}\nafter:   ${index}\n`);
    } finally {
      await lease.release();
    }
  });
}

async function swapCommand(argv: string[]): Promise<void> {
  await withEnvironment(async ({ settings, mongo, os, state }) => {
    const alias = settings.index.alias;
    const requested = flag(argv, "--version");
    if (!requested) throw new Error("swap needs --version N (which index takes over the alias).");
    const version = Number(requested);
    const index = indexNameFor(alias, version);
    if (!(await indexExists(os, index))) throw new Error(`Index ${index} does not exist.`);

    // An incomplete index would make the search poorer without anyone noticing.
    // So count first, then switch.
    const expected = (await collectStatus({ mongo, os, settings, store: state })).mongo.expectedDocuments;
    const actual = (await os.count({ index })).body as { count: number };
    if (actual.count !== expected && !argv.includes("--force")) {
      throw new Error(
        `Index ${index} is incomplete: ${actual.count} documents, expected ${expected}. Use --force to switch anyway.`,
      );
    }
    const before = await aliasHolders(os, alias);
    await swapAlias(os, alias, index);
    section(`Alias ${alias}`);
    process.stdout.write(
      `before:  ${before.length > 0 ? before.join(", ") : "(none)"}\nafter:   ${index} (${actual.count} documents)\n`,
    );
  });
}

async function statusCommand(argv: string[]): Promise<void> {
  await withEnvironment(async ({ settings, mongo, os, state }) => {
    const status = await collectStatus({ mongo, os, settings, store: state });
    if (argv.includes("--json")) {
      process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
      return;
    }
    section("Status");
    process.stdout.write(
      [
        `Alias:            ${status.alias} → ${status.index ?? "(none)"}`,
        `Language:         ${status.language.built ?? "unknown"} (configured ${status.language.configured})`,
        `Documents:        ${status.documents}`,
        `expected (Mongo): ${status.mongo.expectedDocuments} in ${status.mongo.rooms} rooms`,
        `Backlog:          ${status.stream.backlog} documents`,
        `Stream token:     ${status.stream.resumeToken ? "present" : "none"}`,
        `last event:       ${status.stream.lastEventAt ?? "(none)"}${
          status.stream.lagSeconds === null ? "" : ` (${status.stream.lagSeconds} s ago)`
        }`,
        `last reconcile:   ${status.lastReconcile.at ?? "(none)"}${
          status.lastReconcile.reports === null ? "" : ` (${status.lastReconcile.reports} deviations)`
        }`,
        ...(status.build === null
          ? []
          : [
              `Index build:      ${status.build.index || "(index is being created)"} ` +
                `${status.build.indexed} of ${status.build.total} (${status.build.stage})`,
            ]),
      ].join("\n") + "\n",
    );
  });
}

async function reconcileCommand(): Promise<void> {
  await withEnvironment(async ({ settings, mongo, os, state }) => {
    const holders = await aliasHolders(os, settings.index.alias);
    const index = holders[0];
    if (!index) throw new Error(`Alias ${settings.index.alias} points at no index.`);
    const result = await runReconcile({ mongo, os, settings, index, store: state });
    section(`Reconcile ${index}`);
    process.stdout.write(
      `rooms: ${result.roomsInMongo}, with messages: ${result.roomsWithDocs}, duration: ${(result.durationMs / 1000).toFixed(1)} s\n`,
    );
    if (result.reports.length === 0) {
      process.stdout.write("no deviation\n");
      return;
    }
    for (const report of result.reports) {
      process.stdout.write(`  ${report.action}: ${report.rid} (Mongo ${report.mongo}, index ${report.index})\n`);
    }
  });
}

/**
 * Follow-up run for file contents (K-043): extracts every file that carries no
 * text in the index yet. Repeatable — what has text is not read again.
 */
async function extractCommand(argv: string[]): Promise<void> {
  await withEnvironment(async ({ settings, mongo, os }) => {
    const holders = await aliasHolders(os, settings.index.alias);
    const index = holders[0];
    if (!index) throw new Error(`Alias ${settings.index.alias} points at no index.`);
    const requested = flag(argv, "--limit");
    const limit = requested === undefined ? undefined : Number(requested);
    if (requested !== undefined && (!Number.isInteger(limit) || (limit as number) < 1)) {
      throw new Error(`--limit must be an integer >= 1, was: ${requested}`);
    }
    const stats = await runExtraction({
      mongo,
      os,
      settings,
      index,
      ...(limit !== undefined ? { limit } : {}),
      report: (message, error) =>
        process.stderr.write(`  ${message}${error === undefined ? "" : `: ${(error as Error).message}`}\n`),
    });
    section(`File contents ${index}`);
    process.stdout.write(
      [
        `OCR language:       ${stats.language}`,
        `candidates:         ${stats.candidates}`,
        `filled in:          ${stats.updated} messages`,
        `text obtained:      ${stats.extracted} files`,
        `without content:    ${stats.marked} messages marked`,
        `without text:       ${stats.empty}`,
        `unsupported type:   ${stats.unsupportedFormat}`,
        `no transcription:   ${stats.noTranscription}`,
        `security limit:     ${stats.securityLimit}`,
        `invalid input:      ${stats.invalid}`,
        `unreadable bytes:   ${stats.unreadable}`,
        `too large (>20 MB): ${stats.tooLarge}`,
        `not in GridFS:      ${stats.notInGridfs}`,
        `store missing:      ${stats.missing}`,
        `failed:             ${stats.failed}`,
        `not written:        ${stats.notWritten} messages`,
        `duration:           ${(stats.durationMs / 1000).toFixed(1)} s (${stats.averageFileMs} ms per file)`,
      ].join("\n") + "\n",
    );
    // The summary is printed either way; the exit code says that the run did not
    // get everything done, so that a wrapper does not read it as success.
    if (stats.failed > 0 || stats.notWritten > 0) process.exitCode = 1;
  });
}

async function streamCommand(): Promise<void> {
  await withEnvironment(async ({ settings, mongo, os, state }) => {
    const handle = await startStream({
      mongo,
      os,
      settings,
      store: state,
      onChange: (event) => process.stderr.write(`  ${event.collection} ${event.operation} ${event.id ?? ""}\n`),
      report: (message, error) =>
        process.stderr.write(`  ${message}${error === undefined ? "" : `: ${(error as Error).message}`}\n`),
    });
    // Before waiting for the first index: a `docker compose restart` in the
    // middle of a build should release the lock, or the next start waits up to
    // five minutes for a sign of life nobody sends any more.
    let closeSchedule: (() => Promise<void>) | undefined;
    const stop = async (): Promise<void> => {
      await closeSchedule?.();
      await handle.close();
      process.exit(0);
    };
    process.on("SIGINT", () => void stop());
    process.on("SIGTERM", () => void stop());
    // The first index can be created on start (K-100); the call waits for it
    // instead of printing an empty name and planning the reconcile without an
    // index.
    const index = await handle.ready;
    if (index.length === 0) {
      const error = handle.lastError();
      process.stderr.write(`stream ended: ${error?.message ?? "no index"}\n`);
      process.exitCode = 1;
      return;
    }
    // Only once the stream is open does the line below hold: what was written
    // before, it does not see (docs/install.md names that window).
    await handle.live;
    // The reconcile is a timed run (K-012): the same setting that describes the
    // command schedules it here, inside the indexer.
    const schedule =
      settings.reconcile.time === "off"
        ? undefined
        : startReconcileSchedule({
            time: settings.reconcile.time,
            run: async () => {
              const result = await runReconcile({ mongo, os, settings, index, store: state });
              process.stderr.write(
                `  reconcile ${index}: ${result.reports.length} deviations in ${(result.durationMs / 1000).toFixed(1)} s\n`,
              );
            },
            report: (message, error) => process.stderr.write(`  ${message}: ${(error as Error).message}\n`),
            ...(state.get(RECONCILE_RUN_KEY)
              ? { lastRunAt: () => Date.parse(state.get(RECONCILE_RUN_KEY) as string) }
              : {}),
          });
    section(`Change stream on ${index}`);
    process.stdout.write(
      `Reconcile: ${schedule?.nextAt()?.toLocaleString("en-GB") ?? "off (reconcile.time = off)"}\nStop with Ctrl+C\n`,
    );
    closeSchedule = async () => {
      await schedule?.close();
    };
    await handle.closed;
    const error = handle.lastError();
    if (error) {
      process.stderr.write(`stream ended: ${error.message}\n`);
      process.exitCode = 1;
    }
  });
}

/**
 * The settings store alone — without MongoDB and OpenSearch. Setup and check
 * talk only to Rocket.Chat and to the service itself; a database access here
 * would be one more reason to fail without helping.
 *
 * Only the base path and the instance address are needed. If a secret sits in
 * the store and the key to decrypt it is missing, `loadSettings` fails — that
 * may not hold up the setup: the search service waits for it (`depends_on`),
 * and without a setup it never starts again.
 */
function openSettingsOnly(): { settings: Settings; store: SqliteStore } {
  const path = join(process.env.RCSEARCH_DATA_DIR ?? "/data", "data.sqlite");
  const store = openSqliteStore(path, "settings");
  try {
    return { settings: loadSettings(process.env, store), store };
  } catch {
    const fromEnvironment = loadSettings(process.env, new MemoryStore());
    const basePath = readSettingValue(process.env, store, "server.basePath");
    const url = readSettingValue(process.env, store, "rocketchat.url");
    return {
      settings: {
        ...fromEnvironment,
        server: { ...fromEnvironment.server, basePath: typeof basePath === "string" ? basePath : fromEnvironment.server.basePath },
        rocketchat: { url: typeof url === "string" ? url : fromEnvironment.rocketchat.url },
      },
      store,
    };
  }
}

/** Runs a setup subcommand and reports an error in one line. */
async function reported(work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    // One line instead of a stack: the person reads which variable is missing.
    // The stack names internal paths only; other subcommands keep it.
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = 1;
  }
}

async function setupCommand(argv: string[]): Promise<void> {
  const { settings, store } = openSettingsOnly();
  let close: (() => Promise<void>) | undefined;
  try {
    const config = resolveSetupConfig(process.env, settings);
    let client: SetupClient;
    if (config.mongoUrl !== undefined) {
      // Rocket.Chat's own database, with the MongoDB administrator: no Rocket.Chat
      // account, so an administrator with two-factor authentication is no obstacle.
      const database = settings.mongo.db;
      const db = await openSettingsStore({ url: config.mongoUrl, database });
      client = db;
      close = () => db.close();
    } else {
      const password = config.password ?? "";
      const session = await loginAdmin({ url: config.url, user: config.admin ?? "", password });
      client = new RocketChatSetupClient({ url: config.url, session, password });
    }
    const backup = fileBackupStore(config.backupPath);
    const log = (line: string): void => void process.stdout.write(`  ${line}\n`);
    const restartNote =
      config.mongoUrl === undefined
        ? ""
        : "Rocket.Chat reads its settings on start: restart it now (e.g. `docker restart <rocket.chat container>`).\n";

    section(`Setup ${config.mongoUrl === undefined ? config.url : "through Rocket.Chat's database"}`);
    process.stdout.write(`  backup: ${config.backupPath}\n\n`);
    if (argv.includes("--restore")) {
      const result = await restoreSetup({ client, backup, url: config.url, log });
      process.stdout.write(
        `\n${result.restored.length} setting(s) restored, ${result.untouched.length} untouched.\n`,
      );
      if (result.restored.length > 0) process.stdout.write(restartNote);
      return;
    }
    const result = await applySetup({
      client,
      backup,
      url: config.url,
      target: { anchorHtml: ANCHOR_HTML, loaderScript: loaderScript(config.basePath), blockVisible: true },
      log,
    });
    process.stdout.write(`\n${result.changed.length} setting(s) set, ${result.unchanged.length} unchanged.\n`);
    if (result.changed.length > 0) process.stdout.write(restartNote);
    process.stdout.write("Revert: npm run setup -- --restore\n");
  } finally {
    await close?.();
    store.close();
  }
}

async function doctorCommand(argv: string[]): Promise<void> {
  const { settings, store } = openSettingsOnly();
  try {
    const report = await runDoctorLive({ settings, env: process.env });
    if (argv.includes("--json")) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      section(`Check ${report.checkedAt}`);
      for (const check of report.checks) {
        const state = check.ok ? (check.warn === true ? "yellow " : "green  ") : "red    ";
        process.stdout.write(`  ${state}  ${check.title}\n          ${check.hint}\n`);
      }
      const red = report.checks.filter((check) => !check.ok).length;
      const hints = report.checks.filter((check) => check.ok && check.warn === true).length;
      process.stdout.write(
        `\n${report.checks.length - red} of ${report.checks.length} checks green${
          hints === 0 ? "" : `, ${hints} of them with a hint`
        }.\n`,
      );
    }
    // Red means "something to do", not "broken": the exit code carries that to
    // the outside so that a container start script can evaluate it.
    process.exitCode = report.ok ? 0 : 1;
  } finally {
    store.close();
  }
}

async function initCommand(argv: string[]): Promise<void> {
  // In the container the installation directory is only the mount point; its
  // name says nothing about the host directory, so the name has to be given.
  const namedDir = flag(argv, "--dir") ?? process.env.RCSEARCH_INIT_DIR;
  const dir = namedDir ?? "/out";
  const interactive = !argv.includes("--non-interactive") && process.stdin.isTTY === true;
  // The socket is optional: without it init asks for the addresses instead of
  // discovering them (K-099). Discovery only reads; the one write is the restart
  // of the Rocket.Chat container after init changed its settings.
  const socketPath = process.env.RCSEARCH_INIT_DOCKER_SOCKET ?? "/var/run/docker.sock";
  const container = process.env.MRS_INIT_RC_CONTAINER?.trim();
  const request = existsSync(socketPath) ? dockerSocketRequest(socketPath) : undefined;
  const discover = request === undefined
    ? undefined
    : dockerDiscoveryFromSocket(request, container === undefined || container.length === 0 ? undefined : container);
  const io = interactive ? createTerminalIo() : createClosedIo();
  const name = flag(argv, "--name") ?? process.env.MRS_INIT_NAME;

  section(`MyRocketSearch init ${VERSION}`);
  try {
    const result = await runInit({
      dir,
      env: process.env,
      io,
      interactive,
      version: VERSION,
      // K-106: the same socket lists the names this installation would occupy,
      // so a foreign container, volume or network stops the run before it writes.
      ...(request === undefined
        ? {}
        : { discover, inspectResources: () => listResources(request), restartContainer: dockerRestart(socketPath) }),
      ...(name === undefined || name.trim().length === 0 ? {} : { name }),
      ...(namedDir === undefined ? { nameFromDirectory: false } : {}),
      ...(argv.includes("--overwrite") ? { overwrite: true } : {}),
    });
    process.stdout.write(`\n${result.changed.length} value(s) written to ${join(dir, ".env")}.\n`);
    process.exitCode = 0;
  } catch (error) {
    // One line and the failing step: a stack names internal paths the operator
    // cannot use, and the message already says what to do.
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  const raw = process.argv.slice(2);
  // K-099: the image gained an ENTRYPOINT (node src/cli/rcsearch.ts). A compose
  // file written before that change still names the whole command, which would
  // arrive here as "node src/cli/rcsearch.ts stream". Dropping the known prefix
  // keeps such an installation starting after an image update instead of failing
  // with "unknown command node".
  const argv =
    raw[0] === "node" && raw[1] === "src/cli/rcsearch.ts" ? raw.slice(2) : raw;
  const command = argv[0] ?? "server";
  // Before the subcommand switch and without the store: the version answers
  // "which release is running?" in any container, even before setup (K-097).
  if (command === "--version" || command === "-v") {
    process.stdout.write(`rcsearch ${VERSION}\n`);
    return;
  }
  switch (command) {
    case "server": {
      const { startServer } = await import("../server.ts");
      await startServer();
      return;
    }
    case "setup":
      return reported(() => setupCommand(argv));
    case "init":
      return initCommand(argv);
    case "doctor":
      return reported(() => doctorCommand(argv));
    case "backfill":
      return backfillCommand(argv);
    case "rebuild":
      return rebuildCommand();
    case "status":
      return statusCommand(argv);
    case "swap":
      return swapCommand(argv);
    case "reconcile":
      return reconcileCommand();
    case "extract":
      return reported(() => extractCommand(argv));
    case "stream":
      return streamCommand();
    default:
      process.stderr.write(
        `unknown command "${command}" — init, server, setup, doctor, backfill/swap --version N (index number), rebuild, stream, extract, status, reconcile, --version (build version)\n`,
      );
      process.exitCode = 2;
  }
}

await main();
