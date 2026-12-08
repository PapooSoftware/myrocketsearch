// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The sources of the doctor report, for real (K-037): MongoDB, OpenSearch, our
 * own loader and Rocket.Chat's administrative account.
 *
 * Separate from `doctor.ts` so that the rules stay testable without services.
 * Only reading and connecting happens here; connections of our own are closed
 * again, borrowed ones (from `startServer`) are not.
 */

import { existsSync } from "node:fs";
import { get } from "node:http";
import { createMongoClient, createOpenSearchClient, pingMongo, pingOpenSearch } from "../clients.ts";
import type { Settings } from "../config/settings.ts";
import type { MongoClient } from "mongodb";
import type { Client as OpenSearchClient } from "@opensearch-project/opensearch";
import { aliasHolders } from "../index/alias.ts";
import { indexLanguage as builtLanguageOf } from "../index/mapping.ts";
import { redactCredentials, runDoctor, type DoctorReport, type DoctorRocketChat, type ProxyProbe, type ServedScripts } from "./doctor.ts";
import type { SetupSetting } from "./apply.ts";
import { resolveAdminAccess } from "./config.ts";
import { dockerSocketRequest, proxyLookup } from "./init-docker.ts";
import { loginAdmin, RocketChatSetupClient, type SetupFetch } from "./rocketchat.ts";

const LOADER_TIMEOUT_MS = 5_000;
const BUNDLE_TIMEOUT_MS = 5_000;
/**
 * No home page or script bundle of a Rocket.Chat this service knows comes near
 * this (production bundle: 8 KB). The address of that server comes from
 * configuration, so a broken or hostile answer must not be buffered without end.
 */
const BODY_CAP = 1024 * 1024;
/** The file name Rocket.Chat gives the bundle it builds from the `Custom_Script_*` settings. */
const SCRIPT_PATH = /\/scripts_[0-9a-f]+\.js/;

export interface LiveDoctorOptions {
  settings: Settings;
  env: NodeJS.ProcessEnv;
  /** Connections already open (from `startServer`); if missing, our own are opened. */
  mongo?: MongoClient;
  openSearch?: OpenSearchClient;
  fetchImpl?: SetupFetch;
  now?: () => Date;
}

/** The address under which the service reaches itself — 127.0.0.1 in the container. */
export function selfBaseUrl(settings: Settings): string {
  const host = settings.server.host === "0.0.0.0" || settings.server.host === "::" ? "127.0.0.1" : settings.server.host;
  const shown = host.includes(":") ? `[${host}]` : host;
  return `http://${shown}:${settings.server.port}${settings.server.basePath}`;
}

/** The address of the loader, as the browser sees it (for the site URL comparison). */
export function publicLoaderUrl(settings: Settings, env: NodeJS.ProcessEnv): string {
  const explicit = env.RCSEARCH_LOADER_URL?.trim();
  if (explicit !== undefined && explicit.length > 0) return explicit;
  try {
    return `${new URL(settings.rocketchat.url).origin}${settings.server.basePath}/static/loader.js`;
  } catch {
    return `${settings.server.basePath}/static/loader.js`;
  }
}

/**
 * The address at which this process reaches Rocket.Chat: `RCSEARCH_SETUP_URL`
 * is the internal address `init` wrote (the service's own view), the configured
 * Rocket.Chat URL the fallback.
 */
function rocketChatBase(settings: Settings, env: NodeJS.ProcessEnv): string {
  const explicit = env.RCSEARCH_SETUP_URL?.trim();
  if (explicit !== undefined && explicit.length > 0) return explicit.replace(/\/+$/, "");
  return settings.rocketchat.url;
}

/**
 * A GET that reports the bytes that arrived even when the body ends early.
 *
 * `fetch` fails with "terminated" on a body that disagrees with its
 * Content-Length (8.9 announces the UTF-16 length of a field and sends its UTF-8
 * bytes, so the announced number is the smaller one), and it cannot name the
 * difference. This reader ends on `end` and on `aborted` with
 * the collected bytes, and the check names the missing count. `Connection: close`
 * is what makes the early end visible at once: with keep-alive the server holds
 * the connection open for the bytes it announced but never sends.
 */
function readBytes(url: string): Promise<{ status: number; contentLength?: number; complete: boolean; bytes: Buffer }> {
  return new Promise((resolve, reject) => {
    const collected: Buffer[] = [];
    let total = 0;
    let answered = false;
    let sawResponse = false;
    let status = 0;
    let contentLength: number | undefined;
    const settle = (complete: boolean): void => {
      if (answered) return;
      answered = true;
      resolve({ status, ...(contentLength === undefined ? {} : { contentLength }), complete, bytes: Buffer.concat(collected) });
    };
    const request = get(url, { headers: { connection: "close" }, signal: AbortSignal.timeout(BUNDLE_TIMEOUT_MS) }, (response) => {
      sawResponse = true;
      status = response.statusCode ?? 0;
      const announced = Number(response.headers["content-length"]);
      if (Number.isFinite(announced) && announced > 0) contentLength = announced;
      response.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > BODY_CAP) {
          // Stop at the cap instead of holding an unbounded answer in memory.
          answered = true;
          request.destroy();
          reject(new Error(`the script bundle is larger than ${BODY_CAP} bytes`));
          return;
        }
        collected.push(chunk);
      });
      response.on("end", () => settle(true));
      // `aborted` can arrive before the bytes it follows (measured once in ~800
      // runs): a short grace lets the pending data in, so the count is real.
      response.on("aborted", () => void setTimeout(() => settle(false), 50));
    });
    request.on("error", (error) => {
      // A parser complaint *after* the response started is the body disagreeing
      // with its Content-Length — the measured 8.9 shape (announced in UTF-16
      // units, sent as UTF-8 bytes): "Parse Error: Data after `Connection: close`".
      // The bytes that arrived are the statement; only a failure before any
      // response is an error here. The grace keeps a connection that dies without
      // `end` from leaving the promise open — and it arrives before the body, so
      // settling at once would drop the bytes.
      if (!sawResponse) {
        reject(error);
        return;
      }
      setTimeout(() => settle(false), 50);
    });
    request.setTimeout(BUNDLE_TIMEOUT_MS, () => request.destroy(new Error(`no answer within ${BUNDLE_TIMEOUT_MS / 1000} s`)));
  });
}

/** How many redirects the home page may take before the check gives up. */
const REDIRECT_LIMIT = 3;

/**
 * The home page, following redirects only while they stay on the instance.
 *
 * The address comes from configuration, so a redirect to a foreign host must not
 * carry the check there — and an internal address Rocket.Chat redirects away from
 * is itself worth naming, because the browser then loads another one.
 */
async function fetchHome(base: string): Promise<{ status: number; html: string; origin?: string }> {
  const origin = new URL(base).origin;
  let target = `${base}/home`;
  for (let hop = 0; hop <= REDIRECT_LIMIT; hop += 1) {
    const response = await fetch(target, { signal: AbortSignal.timeout(BUNDLE_TIMEOUT_MS), redirect: "manual" });
    const location = response.headers.get("location");
    if (response.status < 300 || response.status >= 400 || location === null) {
      return { status: response.status, html: (await readCapped(response)).toString("utf8") };
    }
    const next = new URL(location, target);
    if (next.origin !== origin) return { status: response.status, html: "", origin: next.origin };
    target = next.toString();
  }
  return { status: 0, html: "", origin: target };
}
/** Reads a body up to `BODY_CAP` bytes and leaves the rest on the wire. */
async function readCapped(response: Response): Promise<Buffer> {
  if (response.body === null) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done === true) break;
    total += value.byteLength;
    if (total > BODY_CAP) {
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

/**
 * The script bundle Rocket.Chat serves to the browser: from its home page to the
 * `/scripts_<hash>.js` it names there, with the bytes that actually arrive.
 *
 * This is what the setting cannot answer: on production the entry was right and
 * the bundle was truncated, so no custom script ran (08.12.2026).
 */
export async function fetchServedScripts(settings: Settings, env: NodeJS.ProcessEnv): Promise<ServedScripts> {
  const base = rocketChatBase(settings, env);
  try {
    const home = await fetchHome(base);
    if (home.origin !== undefined) {
      return {
        ok: false,
        hint: `${base}/home redirects to ${home.origin}: the check refuses to read a foreign host. RCSEARCH_SETUP_URL must be the address the browser loads Rocket.Chat under (docs/install.md, step 1).`,
      };
    }
    const html = home.html;
    const match = SCRIPT_PATH.exec(html);
    if (match === null) {
      return {
        ok: false,
        hint: `${base}/home answers ${home.status} without a /scripts_<hash>.js reference, so the bundle cannot be checked. Rocket.Chat may still be starting (docs/install.md, step 2).`,
      };
    }
    const script = await readBytes(`${base}${match[0]}`);
    if (script.status !== 200) {
      return {
        ok: false,
        hint: `${base}${match[0]} answers ${script.status}, so the bundle the browser would load cannot be checked (docs/install.md, step 2).`,
      };
    }
    return {
      ok: true,
      byteLength: script.bytes.byteLength,
      ...(script.contentLength === undefined ? {} : { contentLength: script.contentLength }),
      complete: script.complete,
      text: script.bytes.toString("utf8"),
    };
  } catch (error) {
    return {
      ok: false,
      hint: `The script bundle under ${base} could not be read: ${redactCredentials((error as Error).message)} (docs/install.md, step 2).`,
    };
  }
}

/**
 * The reverse proxy as the Docker socket sees it — a container in Rocket.Chat's
 * network that publishes a web port. Without the socket (the service container
 * has none by default) the check says it could not look.
 */
async function probeProxy(env: NodeJS.ProcessEnv): Promise<ProxyProbe> {
  // The socket first: without it the network name would not help, and the hint
  // should name the obstacle the operator can actually see.
  const socketPath = (env.RCSEARCH_INIT_DOCKER_SOCKET ?? "").trim() || "/var/run/docker.sock";
  if (!existsSync(socketPath)) {
    // Not the path: the report is readable by a Rocket.Chat administrator who is
    // no host operator, and the default path says nothing they could use.
    return { checked: false, hint: "the service container has no Docker socket mounted (RCSEARCH_INIT_DOCKER_SOCKET)" };
  }
  const network = (env.RCSEARCH_RC_NETWORK ?? "").trim();
  if (network.length === 0) {
    return { checked: false, hint: "RCSEARCH_RC_NETWORK is not set in the service container" };
  }
  try {
    const lookup = await proxyLookup(dockerSocketRequest(socketPath), network);
    const [only] = lookup.proxies;
    if (only !== undefined && lookup.proxies.length === 1) return { checked: true, network, address: only.address };
    if (lookup.proxies.length === 0) {
      return { checked: true, network, ...(lookup.unknown.length === 0 ? {} : { unknown: lookup.unknown }) };
    }
    return {
      checked: false,
      hint: `more than one container publishes port 80 or 443 in ${network} (${lookup.proxies.map((entry) => entry.name).join(", ")})`,
    };
  } catch (error) {
    // The error code, not the message: a driver message repeats the socket path.
    const code = (error as NodeJS.ErrnoException).code;
    return { checked: false, hint: `the Docker socket did not answer (${code ?? "error"})` };
  }
}

/**
 * Blunts foreign errors before they enter a report: a connection string in
 * plain text carries credentials (user:pass@), and the report is retrievable
 * through the administration (finding of the cold review).
 *
 * Defined in `doctor.ts` (the alias check catches its error there); re-exported
 * so the other checks keep one name.
 */
export { redactCredentials };

/** The part of a MongoDB database the self check reads; the read-only account suffices. */
export interface DoctorDatabase {
  collection(name: string): {
    findOne(query: { _id: string }, options?: unknown): Promise<{ value?: unknown } | null>;
    countDocuments(query: { roles: string; active: boolean }): Promise<number>;
  };
}

/**
 * Rocket.Chat's settings and its administrators, read from its database with the
 * service's read-only account. `init` writes the entries there (no Rocket.Chat
 * account, so an administrator with two-factor authentication is no obstacle);
 * the self check reads them the same way.
 */
export function databaseDoctorAccess(db: DoctorDatabase): DoctorRocketChat {
  return {
    async getSetting(id: string): Promise<SetupSetting> {
      const doc = await db.collection("rocketchat_settings").findOne({ _id: id }, { projection: { value: 1 } });
      return doc === null ? { found: false } : { found: true, value: doc.value };
    },
    async me() {
      try {
        const admins = await db.collection("users").countDocuments({ roles: "admin", active: true });
        return admins > 0
          ? { ok: true, username: "read-only account", roles: [`admin (${admins} account${admins === 1 ? "" : "s"})`] }
          : { ok: false, error: "the database holds no active account with the role admin" };
      } catch (error) {
        return { ok: false, error: redactCredentials((error as Error).message) };
      }
    },
  };
}

async function connectRocketChat(
  settings: Settings,
  env: NodeJS.ProcessEnv,
  fetchImpl: SetupFetch | undefined,
  mongo: MongoClient,
): Promise<{ rocketchat: DoctorRocketChat | null; error?: string }> {
  const access = resolveAdminAccess(env, settings);
  // K-099: a personal access token from an older `init` still reads the settings
  // through Rocket.Chat; the administrative password is no longer kept in .env.
  if (access.userId !== undefined && access.token !== undefined) {
    return {
      rocketchat: new RocketChatSetupClient({
        url: access.url,
        session: { userId: access.userId, authToken: access.token, personalToken: true },
        ...(fetchImpl ? { fetchImpl } : {}),
      }),
    };
  }
  if (access.admin === undefined || access.password === undefined) {
    // The normal case since `init` writes through the database: the service's own
    // read-only account reads the settings, no Rocket.Chat account is involved.
    return { rocketchat: databaseDoctorAccess(mongo.db(settings.mongo.db) as unknown as DoctorDatabase) };
  }
  try {
    const session = await loginAdmin({ url: access.url, user: access.admin, password: access.password, ...(fetchImpl ? { fetchImpl } : {}) });
    return {
      rocketchat: new RocketChatSetupClient({
        url: access.url,
        session,
        password: access.password,
        ...(fetchImpl ? { fetchImpl } : {}),
      }),
    };
  } catch (error) {
    return { rocketchat: null, error: redactCredentials((error as Error).message) };
  }
}

export async function runDoctorLive(options: LiveDoctorOptions): Promise<DoctorReport> {
  const { settings, env } = options;
  const ownMongo = options.mongo === undefined;
  const ownOpenSearch = options.openSearch === undefined;
  const mongo = options.mongo ?? createMongoClient(settings, { serverSelectionTimeoutMS: 5_000 });
  const openSearch = options.openSearch ?? createOpenSearchClient(settings);
  const fetchImpl = options.fetchImpl;
  let access: Awaited<ReturnType<typeof connectRocketChat>> | undefined;
  try {
    access = await connectRocketChat(settings, env, fetchImpl, mongo);
    const loaderUrl = publicLoaderUrl(settings, env);
    const selfUrl = `${selfBaseUrl(settings)}/static/loader.js`;

    return await runDoctor({
      settings,
      env,
      loaderUrl,
      rocketchat: access.rocketchat,
      ...(access.error === undefined ? {} : { rocketchatError: access.error }),
      mongoReadable: async () => {
        try {
          const reachable = await pingMongo(mongo);
          if (!reachable) return { ok: false };
          // A ping alone does not say whether the account may read: a query with
          // a projection reads exactly one field.
          const doc = await mongo.db(settings.mongo.db).collection("users").findOne({}, { projection: { _id: 1 } });
          return { ok: true, detail: doc === null ? "connection is up, the collection is empty" : "connection is up, reading is allowed" };
        } catch (error) {
          return { ok: false, detail: redactCredentials((error as Error).message) };
        }
      },
      openSearchReachable: async () => {
        try {
          return { ok: await pingOpenSearch(openSearch) };
        } catch (error) {
          return { ok: false, detail: redactCredentials((error as Error).message) };
        }
      },
      aliasHolders: () => aliasHolders(openSearch, settings.index.alias),
      builtLanguage: async () => {
        const holders = await aliasHolders(openSearch, settings.index.alias);
        const index = holders[0];
        // Without a holder there is no language to read; the doctor takes that as
        // a hint, not as an error.
        return index === undefined ? undefined : builtLanguageOf(openSearch, index);
      },
      loaderFetch: async () => {
        const response = await fetch(selfUrl, { signal: AbortSignal.timeout(LOADER_TIMEOUT_MS), redirect: "error" });
        return { status: response.status, body: await response.text() };
      },
      servedScripts: () => fetchServedScripts(settings, env),
      proxyAddress: () => probeProxy(env),
      ...(options.now ? { now: options.now } : {}),
    });
  } finally {
    if (access?.rocketchat instanceof RocketChatSetupClient) await access.rocketchat.logout();
    if (ownMongo) await mongo.close().catch(() => undefined);
    if (ownOpenSearch) await Promise.resolve(openSearch.close()).catch(() => undefined);
  }
}
