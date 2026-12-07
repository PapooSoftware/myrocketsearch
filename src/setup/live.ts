// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The sources of the doctor report, for real (K-037): MongoDB, OpenSearch, our
 * own loader and Rocket.Chat's administrative account.
 *
 * Separate from `doctor.ts` so that the rules stay testable without services.
 * Only reading and connecting happens here; connections of our own are closed
 * again, borrowed ones (from `startServer`) are not.
 */

import { createMongoClient, createOpenSearchClient, pingMongo, pingOpenSearch } from "../clients.ts";
import type { Settings } from "../config/settings.ts";
import type { MongoClient } from "mongodb";
import type { Client as OpenSearchClient } from "@opensearch-project/opensearch";
import { aliasHolders } from "../index/alias.ts";
import { indexLanguage as builtLanguageOf } from "../index/mapping.ts";
import { redactCredentials, runDoctor, type DoctorReport, type DoctorRocketChat } from "./doctor.ts";
import { resolveAdminAccess } from "./config.ts";
import { loginAdmin, RocketChatSetupClient, type SetupFetch } from "./rocketchat.ts";

const LOADER_TIMEOUT_MS = 5_000;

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
 * Blunts foreign errors before they enter a report: a connection string in
 * plain text carries credentials (user:pass@), and the report is retrievable
 * through the administration (finding of the cold review).
 *
 * Defined in `doctor.ts` (the alias check catches its error there); re-exported
 * so the other checks keep one name.
 */
export { redactCredentials };

async function connectRocketChat(
  settings: Settings,
  env: NodeJS.ProcessEnv,
  fetchImpl: SetupFetch | undefined,
): Promise<{ rocketchat: DoctorRocketChat | null; error?: string }> {
  const access = resolveAdminAccess(env, settings);
  // K-099: a personal access token from `init` is enough to read the settings the
  // self check asks for; the administrative password is no longer kept in .env.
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
    return {
      rocketchat: null,
      error:
        "neither RCSEARCH_SETUP_USER_ID/RCSEARCH_SETUP_TOKEN nor RCSEARCH_SETUP_ADMIN/RCSEARCH_SETUP_PASSWORD is set; " +
        "the Rocket.Chat part of the setup cannot be checked (run init again, or `rcsearch setup`).",
    };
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
    access = await connectRocketChat(settings, env, fetchImpl);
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
      ...(options.now ? { now: options.now } : {}),
    });
  } finally {
    if (access?.rocketchat instanceof RocketChatSetupClient) await access.rocketchat.logout();
    if (ownMongo) await mongo.close().catch(() => undefined);
    if (ownOpenSearch) await Promise.resolve(openSearch.close()).catch(() => undefined);
  }
}
