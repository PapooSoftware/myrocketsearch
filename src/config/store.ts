// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Store for settings and operational state (plan section 9 and task 1.1).
 *
 * Two separate tables in the same file: `settings` (what the operator
 * configured) and `state` (resume token, timestamp of the last run). Separate
 * because `loadSettings` rejects unknown keys — if the operational state lay in
 * the same table, the service would fail on its own token at the second start.
 *
 * What is stored is always text; src/config/settings.ts checks the types on
 * reading and writing.
 */

import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface KeyValueStore {
  get(key: string): string | undefined;
  list(): Array<[string, string]>;
  set(key: string, value: string): void;
  delete(key: string): void;
}

export type SettingsStore = KeyValueStore;
export type StateStore = KeyValueStore;

/** In-memory store, for tests and for dry runs without a disk. */
export class MemoryStore implements KeyValueStore {
  #values = new Map<string, string>();

  get(key: string): string | undefined {
    return this.#values.get(key);
  }

  list(): Array<[string, string]> {
    return [...this.#values.entries()].sort(([a], [b]) => a.localeCompare(b));
  }

  set(key: string, value: string): void {
    this.#values.set(key, value);
  }

  delete(key: string): void {
    this.#values.delete(key);
  }
}

export interface SqliteStore extends KeyValueStore {
  close(): void;
}

/**
 * Opens a store under the given path and creates table and directory if they
 * are missing. WAL, so that a second process (status during a run) can read
 * without blocking the writer.
 */
export function openSqliteStore(path: string, table: "settings" | "state" = "settings"): SqliteStore {
  // The type is gone at runtime; the table name sits in the SQL text.
  if (table !== "settings" && table !== "state") throw new Error(`unknown table "${String(table)}"`);
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  // The indexer writes the resume token after every change; without this mode
  // it waits for the write-back to disk on every write. NORMAL loses at most
  // the last token when the machine crashes — then the stream picks up again
  // further up.
  db.pragma("synchronous = NORMAL");
  db.exec(`CREATE TABLE IF NOT EXISTS ${table}(key TEXT PRIMARY KEY, value TEXT NOT NULL)`);

  const getStatement = db.prepare<[string], { value: string }>(`SELECT value FROM ${table} WHERE key = ?`);
  const listStatement = db.prepare<[], { key: string; value: string }>(
    `SELECT key, value FROM ${table} ORDER BY key`,
  );
  const setStatement = db.prepare<[string, string]>(
    `INSERT INTO ${table}(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  );
  const deleteStatement = db.prepare<[string]>(`DELETE FROM ${table} WHERE key = ?`);

  return {
    get(key) {
      return getStatement.get(key)?.value;
    },
    list() {
      return listStatement.all().map((row) => [row.key, row.value] as [string, string]);
    },
    set(key, value) {
      setStatement.run(key, value);
    },
    delete(key) {
      deleteStatement.run(key);
    },
    close() {
      db.close();
    },
  };
}
