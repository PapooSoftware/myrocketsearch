// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Store of the saved searches.
 *
 * Per person at most `SAVED_LIMIT` entries, the newest first. An entry is the
 * search state (the same set that the address carries) plus a timestamp and
 * optionally the agent history.
 *
 * Three rules live here and not in the UI, because otherwise every caller would
 * have to decide them anew:
 *
 * - If an entry already carries the same search scope (everything except the
 *   sorting), it is replaced and moves to the top instead of duplicating.
 *   Otherwise every change of the sorting and every reopening of the same
 *   search would create a second entry.
 * - The limit of 20 entries per person applies on every write. The oldest one
 *   falls out, not the least used one: the list is a history, not a stock.
 * - The list does NOT carry the answer text, only question and timestamp. With
 *   20 entries of 200,000 characters each, every fetch of the list would be
 *   several megabytes; the text comes with the single entry when it is opened.
 *
 * The history belongs to the same person as the search; every query and every
 * write filters over `userId`, so a foreign entry cannot be found.
 */

import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { scopeKey } from "./state.ts";

/** Limit per person (the last 20 per person). */
export const SAVED_LIMIT = 20;

/**
 * How long a write waits for the file lock in operation.
 * better-sqlite3 waits 5000 ms by itself — and synchronously: the event loop
 * stands still for that long. The store shares the file with settings and
 * operational state, so a collision should fail quickly instead of halting the
 * service. Only opening may wait longer: that is where the schema is created,
 * and a brief collision at startup would be a startup error.
 */
const BUSY_TIMEOUT_MS = 500;
const OPEN_TIMEOUT_MS = 5000;

/** The search state as the address of the search page carries it. */
export interface SavedScope {
  q: string;
  rooms: string[];
  authors: string[];
  /** The values from `authors` that were entered as free text. */
  authorsFree: string[];
  after: string;
  before: string;
  hasFile: boolean;
  threads: "include" | "exclude" | "only";
  sort: "relevance" | "newest" | "oldest";
}

/** A source of the agent, as the `citation` event carries it. */
export interface SavedCitation {
  n: number;
  id: string;
  room?: string;
  ts?: string;
  author?: string;
}

/** The history of a question: question, answer text, sources. */
export interface SavedAgent {
  question: string;
  answer: string;
  citations: SavedCitation[];
  at: string;
}

/** The history as the list carries it: without answer text and sources. */
export interface SavedAgentSummary {
  question: string;
  at: string;
}

export interface SavedEntry extends SavedScope {
  id: string;
  createdAt: string;
  updatedAt: string;
  /**
   * When the person last saw the hits of this search.
   * Set on creation and on the click on the entry; saving again leaves it as it
   * is, otherwise every page build would clear the alert.
   */
  lastSeen: string;
  agent?: SavedAgent;
}

/** An entry as the list delivers it. */
export interface SavedListItem extends SavedScope {
  id: string;
  createdAt: string;
  updatedAt: string;
  lastSeen: string;
  agent?: SavedAgentSummary;
}

export interface SavedStore {
  list(userId: string, limit?: number): SavedListItem[];
  /** The complete entry including the history; `undefined` if it does not belong to the person. */
  get(userId: string, id: string): SavedEntry | undefined;
  save(userId: string, scope: SavedScope): SavedEntry;
  /** Appends the history to the matching entry; creates it if none matches. */
  attachAgent(userId: string, scope: SavedScope, agent: SavedAgent): SavedEntry;
  /**
   * Sets `lastSeen` to now; `updatedAt` stays as it is, because the list sorts
   * by use and a look at the counter is none. `undefined` if the entry does not
   * belong to the person.
   */
  markSeen(userId: string, id: string): SavedEntry | undefined;
  remove(userId: string, id: string): boolean;
  /** Removes only the history; the search stays. */
  clearAgent(userId: string, id: string): boolean;
  /** Deletes all entries of the person and reports how many there were. */
  clear(userId: string): number;
  close(): void;
}

export interface SavedStoreOptions {
  /** Testable: the clock that delivers timestamps. */
  now?: () => Date;
}

/** The list entry for a complete entry. */
export function summaryOf(entry: SavedEntry): SavedListItem {
  const { agent, ...rest } = entry;
  return agent === undefined ? rest : { ...rest, agent: { question: agent.question, at: agent.at } };
}

/** Deep copy: the store shares no objects with its callers. */
function copyEntry(entry: SavedEntry): SavedEntry {
  const copy: SavedEntry = {
    ...entry,
    rooms: [...entry.rooms],
    authors: [...entry.authors],
    authorsFree: [...entry.authorsFree],
  };
  if (entry.agent !== undefined) {
    copy.agent = { ...entry.agent, citations: entry.agent.citations.map((citation) => ({ ...citation })) };
  }
  return copy;
}

/** The search scope of an entry, without sorting and without timestamps. */
function scopeOf(entry: SavedEntry): SavedScope {
  return {
    q: entry.q,
    rooms: entry.rooms,
    authors: entry.authors,
    authorsFree: entry.authorsFree,
    after: entry.after,
    before: entry.before,
    hasFile: entry.hasFile,
    threads: entry.threads,
    sort: entry.sort,
  };
}

function freshEntry(scope: SavedScope, id: string, at: string): SavedEntry {
  return { ...scope, id, createdAt: at, updatedAt: at, lastSeen: at };
}

/* ---------------------------------------------------------------- memory */

class MemorySavedStore implements SavedStore {
  /** Per person, newest first. */
  readonly #byUser = new Map<string, SavedEntry[]>();
  readonly #now: () => Date;

  constructor(options: SavedStoreOptions) {
    this.#now = options.now ?? (() => new Date());
  }

  #entries(userId: string): SavedEntry[] {
    const existing = this.#byUser.get(userId);
    if (existing !== undefined) return existing;
    const created: SavedEntry[] = [];
    this.#byUser.set(userId, created);
    return created;
  }

  #trim(userId: string, entries: SavedEntry[]): void {
    if (entries.length > SAVED_LIMIT) entries.length = SAVED_LIMIT;
    if (entries.length === 0) this.#byUser.delete(userId);
  }

  list(userId: string, limit = SAVED_LIMIT): SavedListItem[] {
    return this.#entries(userId)
      .slice(0, Math.max(0, limit))
      .map((entry) => summaryOf(copyEntry(entry)));
  }

  get(userId: string, id: string): SavedEntry | undefined {
    const entry = this.#entries(userId).find((candidate) => candidate.id === id);
    return entry === undefined ? undefined : copyEntry(entry);
  }

  save(userId: string, scope: SavedScope): SavedEntry {
    const entries = this.#entries(userId);
    const at = this.#now().toISOString();
    return this.#put(userId, entries, scope, at, undefined);
  }

  #put(
    userId: string,
    entries: SavedEntry[],
    scope: SavedScope,
    at: string,
    agent: SavedAgent | undefined,
  ): SavedEntry {
    const key = scopeKey(scope);
    const index = entries.findIndex((entry) => scopeKey(scopeOf(entry)) === key);
    if (index >= 0) {
      const existing = entries[index] as SavedEntry;
      const replaced: SavedEntry = {
        ...existing,
        ...scope,
        updatedAt: at,
        ...(agent !== undefined ? { agent } : {}),
      };
      entries.splice(index, 1);
      entries.unshift(replaced);
      return copyEntry(replaced);
    }
    const entry = freshEntry(scope, randomUUID(), at);
    if (agent !== undefined) entry.agent = agent;
    entries.unshift(entry);
    this.#trim(userId, entries);
    return copyEntry(entry);
  }

  attachAgent(userId: string, scope: SavedScope, agent: SavedAgent): SavedEntry {
    return this.#put(userId, this.#entries(userId), scope, this.#now().toISOString(), agent);
  }

  markSeen(userId: string, id: string): SavedEntry | undefined {
    const entry = this.#entries(userId).find((candidate) => candidate.id === id);
    if (entry === undefined) return undefined;
    entry.lastSeen = this.#now().toISOString();
    return copyEntry(entry);
  }

  remove(userId: string, id: string): boolean {
    const entries = this.#entries(userId);
    const index = entries.findIndex((entry) => entry.id === id);
    if (index < 0) return false;
    entries.splice(index, 1);
    this.#trim(userId, entries);
    return true;
  }

  clearAgent(userId: string, id: string): boolean {
    const entry = this.#entries(userId).find((candidate) => candidate.id === id);
    if (entry === undefined) return false;
    delete entry.agent;
    return true;
  }

  clear(userId: string): number {
    const entries = this.#byUser.get(userId);
    if (entries === undefined) return 0;
    const removed = entries.length;
    this.#byUser.delete(userId);
    return removed;
  }

  close(): void {
    this.#byUser.clear();
  }
}

export function memorySavedStore(options: SavedStoreOptions = {}): SavedStore {
  return new MemorySavedStore(options);
}

/* -------------------------------------------------------------- SQLite */

/**
 * The same store on disk, in the same file as settings and operational state —
 * but in a table of its own. WAL, so that a second process (status,
 * administration) can read without blocking the writer.
 *
 * The order hangs on `updatedAt` and, with the same timestamp, on the row
 * identifier. For that, a replaced entry is deleted and written anew: it gets
 * the youngest row identifier and therefore stands at the top, even if two
 * writes fall into the same millisecond.
 */
export function openSavedStore(path: string, options: SavedStoreOptions = {}): SavedStore {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const now = options.now ?? (() => new Date());
  const db = new Database(path, { timeout: OPEN_TIMEOUT_MS });
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.exec(
    `CREATE TABLE IF NOT EXISTS saved(
      id TEXT PRIMARY KEY,
      userId TEXT NOT NULL,
      scopeKey TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      payload TEXT NOT NULL
    )`,
  );
  db.exec("CREATE INDEX IF NOT EXISTS saved_user ON saved(userId, updatedAt DESC)");
  // One scope per person: two processes writing the same scope at the same time
  // cannot create a second entry this way. The second run then writes onto the
  // existing row (see `save`).
  //
  // Duplicates are merged beforehand: an earlier version without the index could
  // have left some behind, and then the statement fails — the service would not
  // start at all. The youngest row per scope is kept.
  db.exec("DELETE FROM saved WHERE rowid NOT IN (SELECT max(rowid) FROM saved GROUP BY userId, scopeKey)");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS saved_scope ON saved(userId, scopeKey)");
  // From here on the schema stands; for operation the short wait applies.
  db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);

  const order = "ORDER BY updatedAt DESC, rowid DESC";
  const listStatement = db.prepare<[string, number], { payload: string }>(
    `SELECT payload FROM saved WHERE userId = ? ${order} LIMIT ?`,
  );
  const getStatement = db.prepare<[string, string], { payload: string }>(
    "SELECT payload FROM saved WHERE id = ? AND userId = ?",
  );
  const byScopeStatement = db.prepare<[string, string], { payload: string }>(
    `SELECT payload FROM saved WHERE userId = ? AND scopeKey = ? ${order} LIMIT 1`,
  );
  const insertStatement = db.prepare<[string, string, string, string, string]>(
    "INSERT INTO saved(id, userId, scopeKey, updatedAt, payload) VALUES (?, ?, ?, ?, ?)",
  );
  const updateStatement = db.prepare<[string, string, string, string, string]>(
    "UPDATE saved SET scopeKey = ?, updatedAt = ?, payload = ? WHERE id = ? AND userId = ?",
  );
  const deleteStatement = db.prepare<[string, string]>("DELETE FROM saved WHERE id = ? AND userId = ?");
  const clearStatement = db.prepare<[string]>("DELETE FROM saved WHERE userId = ?");
  const trimStatement = db.prepare<[string, string, number]>(
    `DELETE FROM saved WHERE userId = ? AND id NOT IN (SELECT id FROM saved WHERE userId = ? ${order} LIMIT ?)`,
  );

  const read = (payload: string): SavedEntry => {
    const entry = JSON.parse(payload) as SavedEntry;
    // Rows from before that change carry no lastSeen. They count as "seen since
    // creation", not as "everything new".
    if (typeof entry.lastSeen !== "string") entry.lastSeen = entry.createdAt;
    return entry;
  };

  /**
   * Reading and writing back in one transaction: the store is built for two
   * writing processes (see `put`), and a replacement in between may not be
   * overwritten.
   */
  const markSeenTransaction = db.transaction((userId: string, id: string, at: string): SavedEntry | undefined => {
    const row = getStatement.get(id, userId);
    if (row === undefined) return undefined;
    const entry = read(row.payload);
    entry.lastSeen = at;
    // `updatedAt` stays as it is: the list sorts by use.
    updateStatement.run(scopeKey(entry), entry.updatedAt, JSON.stringify(entry), entry.id, userId);
    return entry;
  });

  /** Delete and write anew: the entry gets the youngest row identifier. */
  const replace = db.transaction((userId: string, entry: SavedEntry): void => {
    deleteStatement.run(entry.id, userId);
    insertStatement.run(entry.id, userId, scopeKey(entry), entry.updatedAt, JSON.stringify(entry));
  });

  const insert = (userId: string, entry: SavedEntry): void => {
    insertStatement.run(entry.id, userId, scopeKey(entry), entry.updatedAt, JSON.stringify(entry));
  };

  const put = (userId: string, scope: SavedScope, at: string, agent: SavedAgent | undefined): SavedEntry => {
    const key = scopeKey(scope);
    const existing = byScopeStatement.get(userId, key);
    if (existing !== undefined) {
      const previous = read(existing.payload);
      const merged: SavedEntry = {
        ...previous,
        ...scope,
        updatedAt: at,
        ...(agent !== undefined ? { agent } : {}),
      };
      replace(userId, merged);
      return merged;
    }
    const entry = freshEntry(scope, randomUUID(), at);
    if (agent !== undefined) entry.agent = agent;
    try {
      insert(userId, entry);
    } catch (error) {
      // Only the entry conflict is redirected: two processes can write the same
      // new scope at the same time, then the second run writes onto the row the
      // first one created. Every other error (lock, disk) stays the error it is.
      if ((error as { code?: string }).code !== "SQLITE_CONSTRAINT_UNIQUE") throw error;
      const winner = byScopeStatement.get(userId, key);
      if (winner === undefined) throw error;
      const taken = read(winner.payload);
      const merged: SavedEntry = { ...taken, ...scope, updatedAt: at, ...(agent !== undefined ? { agent } : {}) };
      // As in the normal path: delete and write anew, so that the entry gets the
      // youngest row identifier and stands at the top.
      replace(userId, merged);
      return merged;
    }
    trimStatement.run(userId, userId, SAVED_LIMIT);
    return entry;
  };

  return {
    list(userId, limit = SAVED_LIMIT) {
      return listStatement.all(userId, Math.max(0, limit)).map((row) => summaryOf(read(row.payload)));
    },

    get(userId, id) {
      const row = getStatement.get(id, userId);
      return row === undefined ? undefined : read(row.payload);
    },

    save(userId, scope) {
      return put(userId, scope, now().toISOString(), undefined);
    },

    attachAgent(userId, scope, agent) {
      return put(userId, scope, now().toISOString(), agent);
    },

    markSeen(userId, id) {
      return markSeenTransaction(userId, id, now().toISOString());
    },

    remove(userId, id) {
      return deleteStatement.run(id, userId).changes > 0;
    },

    clearAgent(userId, id) {
      const row = getStatement.get(id, userId);
      if (row === undefined) return false;
      const entry = read(row.payload);
      delete entry.agent;
      updateStatement.run(scopeKey(entry), entry.updatedAt, JSON.stringify(entry), entry.id, userId);
      return true;
    },

    clear(userId) {
      return clearStatement.run(userId).changes;
    },

    close() {
      db.close();
    },
  };
}
