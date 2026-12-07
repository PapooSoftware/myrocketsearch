// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Where setup and check take their values from (K-037).
 *
 * The four values come from the environment so that the same command runs in
 * the container and on the machine: `RCSEARCH_SETUP_URL`, `RCSEARCH_SETUP_ADMIN`,
 * `RCSEARCH_SETUP_PASSWORD` and `RCSEARCH_LOADER_URL`. A missing one is said,
 * not guessed — a silent default would be a write call onto the wrong instance.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Settings } from "../config/settings.ts";
import type { BackupStore, SetupBackup } from "./apply.ts";

export interface SetupConfig {
  /** Address of Rocket.Chat that is written to. */
  url: string;
  /** Rocket.Chat administrator; only on the REST path. */
  admin?: string;
  /** Plain-text password; only to compute the confirmation code (REST path). */
  password?: string;
  /**
   * MongoDB administrator (connection string): the settings are written in
   * Rocket.Chat's database, no Rocket.Chat account is needed. Rocket.Chat reads
   * them on start, so it has to be restarted afterwards.
   */
  mongoUrl?: string;
  /** Path prefix of the service, from `server.basePath`. */
  basePath: string;
  /** Address of the loader, as the browser sees it (for the check). */
  loaderUrl: string;
  backupPath: string;
}

function required(env: NodeJS.ProcessEnv, name: string, hint: string): string {
  const value = env[name];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${name} is missing. ${hint}`);
  }
  return value.trim();
}

/**
 * The administrative access the self-check needs (K-099): either the one-time
 * login with account and password, or the personal access token that `init`
 * leaves behind. That keeps the password out of the file. The token acts with
 * the full rights of its account — it only reads here, which is a property of
 * this code, not a limit of the token.
 */
export interface AdminAccess {
  url: string;
  /** Account and password, when the run receives them (setup, manual operation). */
  admin?: string;
  password?: string;
  /** Personal access token from `init` (RCSEARCH_SETUP_USER_ID/TOKEN). */
  userId?: string;
  token?: string;
}

export function resolveAdminAccess(env: NodeJS.ProcessEnv, settings: Settings): AdminAccess {
  const url = (env.RCSEARCH_SETUP_URL ?? settings.rocketchat.url).replace(/\/+$/, "");
  const userId = env.RCSEARCH_SETUP_USER_ID?.trim();
  const token = env.RCSEARCH_SETUP_TOKEN?.trim();
  const admin = env.RCSEARCH_SETUP_ADMIN?.trim();
  const password = env.RCSEARCH_SETUP_PASSWORD;
  return {
    url,
    ...(typeof admin === "string" && admin.length > 0 ? { admin } : {}),
    ...(typeof password === "string" && password.length > 0 ? { password } : {}),
    ...(typeof userId === "string" && userId.length > 0 ? { userId } : {}),
    ...(typeof token === "string" && token.length > 0 ? { token } : {}),
  };
}

/**
 * Resolves the values. The instance address falls back to `rocketchat.url`
 * (the service's inner address), the loader address to the same host.
 */
export function resolveSetupConfig(env: NodeJS.ProcessEnv, settings: Settings): SetupConfig {
  const url = (env.RCSEARCH_SETUP_URL ?? settings.rocketchat.url).replace(/\/+$/, "");
  const basePath = settings.server.basePath;
  const loaderUrl = (env.RCSEARCH_LOADER_URL ?? `${new URL(url).origin}${basePath}/static/loader.js`).trim();
  const dataDir = env.RCSEARCH_DATA_DIR ?? "/data";
  const backupPath = join(dataDir, "setup-backup.json");
  const mongoUrl = env.RCSEARCH_SETUP_MONGO_URL?.trim();
  if (mongoUrl !== undefined && mongoUrl.length > 0) return { url, mongoUrl, basePath, loaderUrl, backupPath };
  if (env.RCSEARCH_SETUP_ADMIN === undefined && env.RCSEARCH_SETUP_PASSWORD === undefined) {
    throw new Error(
      "Name the MongoDB administrator (RCSEARCH_SETUP_MONGO_URL=mongodb://<user>:<password>@<host>:27017/?authSource=admin; " +
        "no Rocket.Chat account needed, restart Rocket.Chat afterwards) or a Rocket.Chat administrator " +
        "(RCSEARCH_SETUP_ADMIN and RCSEARCH_SETUP_PASSWORD; fails for an account with two-factor authentication).",
    );
  }
  const admin = required(env, "RCSEARCH_SETUP_ADMIN", "Name the administrative account of the instance (e.g. RCSEARCH_SETUP_ADMIN=mrs-admin).");
  const password = required(env, "RCSEARCH_SETUP_PASSWORD", "Name the password of the administrative account.");
  return { url, admin, password, basePath, loaderUrl, backupPath };
}

/**
 * The backup as a file in the data directory. It holds the previous values, no
 * passwords, and is created readable for the owner only (0600).
 */
export function fileBackupStore(path: string): BackupStore {
  return {
    async read(): Promise<SetupBackup | null> {
      let text: string;
      try {
        text = await readFile(path, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
      try {
        return JSON.parse(text) as SetupBackup;
      } catch {
        // A half-written backup is the only copy of the original. A bare syntax
        // error would leave the person helpless; the path and what to do is
        // stated here.
        throw new Error(
          `The backup ${path} is unreadable (no complete JSON). It is the only copy of the state before the setup; please check it by hand or move the file away to set up anew.`,
        );
      }
    },
    async write(backup: SetupBackup): Promise<void> {
      await mkdir(dirname(path), { recursive: true });
      try {
        // "wx" fails when the file exists: an existing backup may never be
        // overwritten. At the same time it removes the symlink case and the gap
        // in which the file briefly exists with 0644 — `mode` applies to the
        // creation under "wx".
        await writeFile(path, `${JSON.stringify(backup, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          throw new Error(
            `A backup already exists (${path}); it is not overwritten, because the way back has to keep the state before the first change.`,
          );
        }
        throw error;
      }
    },
  };
}
