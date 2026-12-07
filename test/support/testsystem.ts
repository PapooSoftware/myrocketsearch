// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Access to the local test system for tests that need real accounts and the real
 * index (phases 3 and 4).
 *
 * The manifest lies gitignored under `.yesmem/tmp` and carries identifiers from
 * the dump; it is read at runtime and never taken into the repository. If it is
 * missing, the tests skip themselves with a named reason.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "mongodb";
import { AuthService, MongoSubscriptionSource } from "../../src/auth/user.ts";
import type { Settings } from "../../src/config/settings.ts";
import { createMongoMessageSource } from "../../src/search/context.ts";
import type { SearchClient } from "../../src/search/query.ts";
import { MongoDisplayNames } from "../../src/users/names.ts";
import { buildServer } from "../../src/server.ts";

export interface ManifestRoom {
  _id: string;
  name: string;
  t: string;
  msgs: number;
}

export interface TestsystemManifest {
  version: number;
  accessRoom: ManifestRoom;
  dmRoom: ManifestRoom;
  ownRoom: ManifestRoom;
  limitedRoom: ManifestRoom;
  accessMessageId: string;
  ownMessageId: string;
}

export function loadManifest(): TestsystemManifest | undefined {
  const path = process.env.MRS_TESTSYSTEM_MANIFEST ?? join(process.cwd(), ".yesmem", "tmp", "testsystem-manifest.json");
  try {
    return JSON.parse(readFileSync(path, "utf8")) as TestsystemManifest;
  } catch {
    console.warn(`SKIP: test manifest not readable (${path}); run "bash own/scripts/testsystem.sh up" first.`);
    return undefined;
  }
}

export interface TestAccount {
  userId: string;
  token: string;
}

/** Fetches a login token via the REST login; `undefined` when Rocket.Chat is missing. */
export async function login(rcUrl: string, username: string): Promise<TestAccount | undefined> {
  const password = process.env.MRS_TEST_PASSWORD ?? "MRS-Testpasswort-2026!";
  try {
    const response = await fetch(`${rcUrl}/api/v1/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ user: username, password }),
    });
    const body = (await response.json()) as { status?: string; data?: { userId?: string; authToken?: string } };
    if (body.status !== "success" || !body.data?.userId || !body.data.authToken) return undefined;
    return { userId: body.data.userId, token: body.data.authToken };
  } catch {
    console.warn(`SKIP: Rocket.Chat at ${rcUrl} is not reachable.`);
    return undefined;
  }
}

export interface TestApi {
  baseUrl: string;
  close(): Promise<void>;
}

/**
 * Starts the search API on its own port (not 3000) with the real connections
 * from the settings.
 */
export async function startTestApi(options: {
  settings: Settings;
  db: Db;
  openSearch: unknown;
}): Promise<TestApi> {
  const auth = new AuthService({
    rcApiUrl: options.settings.rocketchat.url,
    subscriptions: new MongoSubscriptionSource(options.db, {
      includePublicRooms: options.settings.search.includePublicRooms,
    }),
    cacheSeconds: options.settings.auth.cacheSeconds,
  });
  const app = buildServer({
    settings: options.settings,
    probes: { openSearch: async () => true, mongo: async () => true },
    api: {
      auth,
      search: options.openSearch as SearchClient,
      messages: createMongoMessageSource(options.db),
      // As in operation: the test bench reads the setting from the same database
      // instead of falling back to the default (user name) (K-044).
      names: new MongoDisplayNames(options.db),
    },
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  if (address === null || typeof address === "string") throw new Error("The test server has no port.");
  return {
    baseUrl: `http://127.0.0.1:${address.port}${options.settings.server.basePath}`,
    close: () => app.close(),
  };
}
