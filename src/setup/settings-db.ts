// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Rocket.Chat's settings, read and written in its own database.
 *
 * `init` writes the three entries here instead of through Rocket.Chat's REST
 * API: the API asks an administrator with two-factor authentication for a code
 * the run cannot give (measured on 8.9.1: only a personal access token created
 * with "ignore two-factor" passes). The database needs no such code — the MongoDB
 * administrator `init` asks for anyway has the right, and the read-only account
 * can read. Rocket.Chat does not pick a change made here up while it runs
 * (measured: the script bundle stayed old); `init` restarts it afterwards.
 */

import { MongoClient } from "mongodb";
import type { SetupClient, SetupSetting } from "./apply.ts";

const CONNECT_TIMEOUT_MS = 10_000;
const COLLECTION = "rocketchat_settings";

/** Read and write access to the settings, with a connection to close. */
export interface SettingsStore extends SetupClient {
  close(): Promise<void>;
}

export async function openSettingsStore(options: { url: string; database: string }): Promise<SettingsStore> {
  // directConnection: the run reaches one node by its address; following the
  // replica set's own member names would ask for names only the installation's
  // network resolves.
  const client = new MongoClient(options.url, { serverSelectionTimeoutMS: CONNECT_TIMEOUT_MS, directConnection: true });
  await client.connect();
  const settings = client.db(options.database).collection<{ _id: string; value?: unknown }>(COLLECTION);
  return {
    async getSetting(id: string): Promise<SetupSetting> {
      const doc = await settings.findOne({ _id: id }, { projection: { value: 1 } });
      return doc === null ? { found: false } : { found: true, value: doc.value };
    },
    async setSetting(id: string, value: unknown): Promise<void> {
      const result = await settings.updateOne({ _id: id }, { $set: { value, _updatedAt: new Date() } });
      if (result.matchedCount === 0) {
        // Rocket.Chat registers its settings on start; a missing one is no
        // installation of a version this service knows, not something to create.
        throw new Error(`${id} does not exist in ${COLLECTION}; is this Rocket.Chat's database, and has Rocket.Chat started once?`);
      }
    },
    async close(): Promise<void> {
      await client.close();
    },
  };
}
