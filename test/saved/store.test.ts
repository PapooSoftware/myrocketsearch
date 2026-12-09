// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Store of the saved searches (card K-024).
 *
 * Two implementations carry the same rules: the in-memory store for trial runs
 * and the SQLite table in the service. Both are checked against the same cases,
 * because a rule only one of the two knows behaves differently in operation
 * than in the test.
 */

import Database from "better-sqlite3";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { memorySavedStore, openSavedStore, SAVED_LIMIT, type SavedScope, type SavedStore } from "../../src/saved/store.ts";
import { scopeKey } from "../../src/saved/state.ts";

function scope(overrides: Partial<SavedScope> = {}): SavedScope {
  return {
    q: "Invoice",
    rooms: [],
    authors: [],
    authorsFree: [],
    after: "",
    before: "",
    hasFile: false,
    threads: "include",
    sort: "newest",
    ...overrides,
  };
}

/** A clock that advances by one second on every read. */
function clock(start = Date.parse("2026-12-03T02:00:00.000Z")): () => Date {
  let at = start;
  return () => {
    const value = new Date(at);
    at += 1000;
    return value;
  };
}

const agent = {
  question: "How high was the invoice?",
  answer: "The invoice was 120 euros [1].",
  citations: [{ n: 1, id: "mrs-message-1", author: "Test user" }],
  at: "2026-12-03T02:10:00.000Z",
};

const cleaned: string[] = [];

function tempDatabase(): string {
  const dir = mkdtempSync(join(tmpdir(), "mrs-saved-"));
  cleaned.push(dir);
  return join(dir, "data.sqlite");
}

afterEach(() => {
  for (const dir of cleaned.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const builds: Array<{ name: string; build: (now: () => Date) => SavedStore }> = [
  { name: "Memory", build: (now) => memorySavedStore({ now }) },
  { name: "SQLite", build: (now) => openSavedStore(tempDatabase(), { now }) },
];

for (const implementation of builds) {
  describe(`saved searches (${implementation.name})`, () => {
    it("stores a search and returns it with id and time", () => {
      const store = implementation.build(clock());
      const entry = store.save("u1", scope());
      expect(entry.id.length).toBeGreaterThan(0);
      expect(entry.q).toBe("Invoice");
      expect(entry.sort).toBe("newest");
      expect(entry.agent).toBeUndefined();
      expect(store.list("u1").map((item) => item.id)).toEqual([entry.id]);
      store.close();
    });

    it("returns only the requesting person's entries", () => {
      const store = implementation.build(clock());
      const own = store.save("u1", scope());
      store.save("u2", scope({ q: "Cancellation" }));
      expect(store.list("u1").map((item) => item.id)).toEqual([own.id]);
      expect(store.list("u2").map((item) => item.q)).toEqual(["Cancellation"]);
      store.close();
    });

    it("returns a complete entry only to the person owning it", () => {
      const store = implementation.build(clock());
      const entry = store.save("u1", scope());
      expect(store.get("u1", entry.id)?.q).toBe("Invoice");
      expect(store.get("u2", entry.id)).toBeUndefined();
      store.close();
    });

    it("replaces the entry when only the sort order changes", () => {
      const store = implementation.build(clock());
      const first = store.save("u1", scope({ sort: "newest" }));
      const second = store.save("u1", scope({ sort: "relevance" }));
      expect(store.list("u1")).toHaveLength(1);
      expect(second.id).toBe(first.id);
      expect(second.sort).toBe("relevance");
      expect(Date.parse(second.updatedAt)).toBeGreaterThan(Date.parse(first.updatedAt));
      store.close();
    });

    it("moves a searched scope back to the top instead of doubling it", () => {
      const store = implementation.build(clock());
      const first = store.save("u1", scope({ q: "Invoice" }));
      const other = store.save("u1", scope({ q: "Cancellation" }));
      const again = store.save("u1", scope({ q: "Invoice" }));
      expect(store.list("u1")).toHaveLength(2);
      expect(again.id).toBe(first.id);
      expect(store.list("u1").map((item) => item.id)).toEqual([first.id, other.id]);
      store.close();
    });

    it("moves to the top also on an identical timestamp", () => {
      // Two writes into the same millisecond: the order must not depend on who
      // was there first.
      const store = implementation.build(() => new Date("2026-12-03T02:00:00.000Z"));
      const first = store.save("u1", scope({ q: "Invoice" }));
      const other = store.save("u1", scope({ q: "Cancellation" }));
      store.save("u1", scope({ q: "Invoice" }));
      expect(store.list("u1").map((item) => item.id)).toEqual([first.id, other.id]);
      store.close();
    });

    it("creates a new entry when a filter changes", () => {
      const store = implementation.build(clock());
      store.save("u1", scope());
      store.save("u1", scope({ rooms: ["r1"] }));
      store.save("u1", scope({ hasFile: true }));
      expect(store.list("u1")).toHaveLength(3);
      expect(store.list("u1")[0]?.hasFile).toBe(true);
      store.close();
    });

    it("keeps at most 20 entries and lets the oldest drop out", () => {
      const store = implementation.build(clock());
      for (let index = 1; index <= SAVED_LIMIT + 1; index += 1) {
        store.save("u1", scope({ q: `Term ${index}` }));
      }
      const listed = store.list("u1");
      expect(listed).toHaveLength(SAVED_LIMIT);
      expect(listed[0]?.q).toBe(`Term ${SAVED_LIMIT + 1}`);
      expect(listed.map((item) => item.q)).not.toContain("Term 1");
      store.close();
    });

    it("returns the newest entries first", () => {
      const store = implementation.build(clock());
      store.save("u1", scope({ q: "old" }));
      store.save("u1", scope({ q: "new" }));
      expect(store.list("u1").map((item) => item.q)).toEqual(["new", "old"]);
      store.close();
    });

    it("deletes only one's own entries", () => {
      const store = implementation.build(clock());
      const entry = store.save("u1", scope());
      expect(store.remove("u2", entry.id)).toBe(false);
      expect(store.list("u1")).toHaveLength(1);
      expect(store.remove("u1", entry.id)).toBe(true);
      expect(store.list("u1")).toHaveLength(0);
      store.close();
    });

    it("attaches the history to the entry with the same search scope", () => {
      const store = implementation.build(clock());
      const entry = store.save("u1", scope());
      const updated = store.attachAgent("u1", scope(), agent);
      expect(updated.id).toBe(entry.id);
      expect(store.list("u1")).toHaveLength(1);
      const full = store.get("u1", entry.id);
      expect(full?.agent?.question).toBe("How high was the invoice?");
      expect(full?.agent?.answer).toBe("The invoice was 120 euros [1].");
      expect(full?.agent?.citations).toEqual([{ n: 1, id: "mrs-message-1", author: "Test user" }]);
      store.close();
    });

    it("creates an entry when no search is stored for the history", () => {
      const store = implementation.build(clock());
      const created = store.attachAgent("u1", scope({ q: "Cancellation" }), agent);
      expect(store.list("u1")).toHaveLength(1);
      expect(store.list("u1")[0]?.q).toBe("Cancellation");
      expect(store.get("u1", created.id)?.agent?.answer).toBe("The invoice was 120 euros [1].");
      store.close();
    });

    it("does not carry the answer text into the list", () => {
      const store = implementation.build(clock());
      const entry = store.save("u1", scope());
      store.attachAgent("u1", scope(), agent);
      const listed = store.list("u1")[0];
      expect(listed?.agent).toEqual({ question: "How high was the invoice?", at: agent.at });
      expect(JSON.stringify(listed)).not.toContain("120 euros");
      expect(store.get("u1", entry.id)?.agent?.answer).toContain("120 euros");
      store.close();
    });

    it("deletes the history but leaves the search in place", () => {
      const store = implementation.build(clock());
      const entry = store.save("u1", scope());
      store.attachAgent("u1", scope(), agent);
      expect(store.clearAgent("u1", entry.id)).toBe(true);
      const listed = store.list("u1");
      expect(listed).toHaveLength(1);
      expect(listed[0]?.agent).toBeUndefined();
      expect(listed[0]?.q).toBe("Invoice");
      store.close();
    });

    it("does not report a foreign person's history as deleted", () => {
      const store = implementation.build(clock());
      const entry = store.save("u1", scope());
      expect(store.clearAgent("u2", entry.id)).toBe(false);
      store.close();
    });

    /* ------------------------------------ retention (2.0.0 point 2) */

    it("sweeps a history past its period and leaves the search", () => {
      const store = implementation.build(clock());
      const entry = store.save("u1", scope());
      store.attachAgent("u1", scope(), { ...agent, at: "2026-01-01T00:00:00.000Z" });
      expect(store.sweepAgents(30, new Date("2026-12-03T00:00:00.000Z")), "one history swept").toBe(1);
      expect(store.list("u1"), "the search stays").toHaveLength(1);
      expect(store.list("u1")[0]?.q).toBe("Invoice");
      expect(store.get("u1", entry.id)?.agent).toBeUndefined();
      store.close();
    });

    it("leaves a history inside its period alone on sweep", () => {
      const store = implementation.build(clock());
      const entry = store.save("u1", scope());
      store.attachAgent("u1", scope(), { ...agent, at: "2026-11-05T00:00:00.000Z" });
      expect(store.sweepAgents(30, new Date("2026-12-03T00:00:00.000Z")), "still inside the 30 days").toBe(0);
      expect(store.get("u1", entry.id)?.agent?.answer).toContain("120 euros");
      store.close();
    });

    it("takes the deadline as the first moment that is gone", () => {
      const store = implementation.build(clock());
      const entry = store.save("u1", scope());
      store.attachAgent("u1", scope(), { ...agent, at: "2026-11-03T00:00:00.000Z" });
      // Exactly 30 days later: the period is over, not "still running".
      expect(store.sweepAgents(30, new Date("2026-12-03T00:00:00.000Z"))).toBe(1);
      expect(store.get("u1", entry.id)?.agent).toBeUndefined();
      store.close();
    });

    it("keeps every history while the period is 0", () => {
      const store = implementation.build(clock());
      const entry = store.save("u1", scope());
      store.attachAgent("u1", scope(), { ...agent, at: "2020-01-01T00:00:00.000Z" });
      expect(store.sweepAgents(0, new Date("2026-12-03T00:00:00.000Z")), "0 keeps until deleted").toBe(0);
      expect(store.get("u1", entry.id)?.agent).toBeDefined();
      store.close();
    });

    it("keeps the history when the same search is saved again", () => {
      // The click may come twice: the second one carries no answer and must not
      // wipe what the first one stored.
      const store = implementation.build(clock());
      const entry = store.save("u1", scope());
      store.attachAgent("u1", scope(), agent);
      store.save("u1", scope());
      expect(store.get("u1", entry.id)?.agent?.answer).toContain("120 euros");
      store.close();
    });

    it("treats a history with an unreadable time as expired", () => {
      const store = implementation.build(clock());
      const entry = store.save("u1", scope());
      store.attachAgent("u1", scope(), { ...agent, at: "not a date" });
      // An age nobody can name is no reason to keep the text.
      expect(store.sweepAgents(30, new Date("2026-12-03T00:00:00.000Z"))).toBe(1);
      expect(store.get("u1", entry.id)?.agent).toBeUndefined();
      store.close();
    });

    it("does not disturb a search without a history on sweep", () => {
      const store = implementation.build(clock());
      store.save("u1", scope());
      expect(store.sweepAgents(1, new Date("2030-01-01T00:00:00.000Z"))).toBe(0);
      expect(store.list("u1")).toHaveLength(1);
      store.close();
    });

    it("empties one person's list and leaves foreign ones alone", () => {
      const store = implementation.build(clock());
      store.save("u1", scope());
      store.save("u1", scope({ q: "Cancellation" }));
      store.save("u2", scope());
      expect(store.clear("u1")).toBe(2);
      expect(store.list("u1")).toHaveLength(0);
      expect(store.list("u2")).toHaveLength(1);
      store.close();
    });

    it("shares no objects with the caller", () => {
      const store = implementation.build(clock());
      const entry = store.save("u1", scope({ rooms: ["r1"], authors: ["mira"], authorsFree: ["mira"] }));
      store.attachAgent("u1", scope({ rooms: ["r1"], authors: ["mira"], authorsFree: ["mira"] }), agent);
      entry.rooms.push("foreign");
      const read = store.get("u1", entry.id);
      read?.rooms.push("foreign");
      read?.agent?.citations.push({ n: 9, id: "foreign" });
      const again = store.get("u1", entry.id);
      expect(again?.rooms).toEqual(["r1"]);
      expect(again?.agent?.citations).toHaveLength(1);
      store.close();
    });

    it("sets lastSeen to the time of the search on creation", () => {
      const store = implementation.build(clock());
      const entry = store.save("u1", scope());
      expect(entry.lastSeen).toBe(entry.createdAt);
      expect(store.list("u1")[0]?.lastSeen).toBe(entry.createdAt);
      store.close();
    });

    it("leaves lastSeen in place on saving again", () => {
      // A search that has already been looked at must not lose its lastSeen
      // through the automatic saving: otherwise the alert would be back after
      // every page build.
      const store = implementation.build(clock());
      const entry = store.save("u1", scope());
      const marked = store.markSeen("u1", entry.id);
      expect(marked?.lastSeen).not.toBe(entry.createdAt);
      const replaced = store.save("u1", scope({ sort: "oldest" }));
      expect(replaced.id).toBe(entry.id);
      expect(replaced.lastSeen).toBe(marked?.lastSeen);
      expect(replaced.updatedAt).not.toBe(entry.updatedAt);
      store.close();
    });

    it("sets lastSeen to now on markSeen and leaves updatedAt in place", () => {
      // The list sorts by "last used"; a look at the counter is not a use.
      const store = implementation.build(clock());
      const entry = store.save("u1", scope());
      const marked = store.markSeen("u1", entry.id);
      expect(marked?.lastSeen).toBe("2026-12-03T02:00:01.000Z");
      expect(marked?.updatedAt).toBe(entry.updatedAt);
      store.close();
    });

    it("reports markSeen for a foreign entry as not present", () => {
      const store = implementation.build(clock());
      const entry = store.save("u1", scope());
      expect(store.markSeen("u2", entry.id)).toBeUndefined();
      expect(store.get("u1", entry.id)?.lastSeen).toBe(entry.createdAt);
      store.close();
    });
  });
}

describe("SQLite store", () => {
  it("leaves no answer text behind in the file after a sweep", () => {
    // SQLite keeps overwritten cells in free pages and, while the service runs,
    // in the -wal file. A deletion that only rewrites the payload would promise
    // more than the files keep (2.0.0 point 2, security review). Both files are
    // read while the store is still open — that is the state in operation.
    const path = tempDatabase();
    const store = openSavedStore(path, { now: clock() });
    const secret = `GEHEIM-${Date.now()}-${"x".repeat(200)}`;
    store.save("u1", scope());
    store.attachAgent("u1", scope(), {
      question: "How high was the invoice?",
      answer: secret,
      citations: [{ n: 1, id: "mrs-message-1" }],
      at: "2026-01-01T00:00:00.000Z",
    });
    // Present before the sweep: otherwise the assertion below proves nothing.
    expect(readFileSync(path, "latin1") + readFileSync(`${path}-wal`, "latin1")).toContain("GEHEIM-");
    expect(store.sweepAgents(30, new Date("2026-12-03T00:00:00.000Z"))).toBe(1);
    const files = readFileSync(path, "latin1") + readFileSync(`${path}-wal`, "latin1");
    store.close();
    expect(files.includes("GEHEIM-"), "the swept text must not survive in the database or its write-ahead log").toBe(false);
  });

  it("keeps the entries across a re-open", () => {
    const path = tempDatabase();
    const first = openSavedStore(path, { now: clock() });
    const entry = first.save("u1", scope());
    first.close();

    const second = openSavedStore(path, { now: clock() });
    expect(second.list("u1").map((item) => item.id)).toEqual([entry.id]);
    second.close();
  });

  it("assigns the creation time to an old entry without lastSeen", () => {
    // Rows from before K-049 carry no lastSeen. They must not count as "all
    // new" and must not tip the list either.
    const path = tempDatabase();
    const raw = new Database(path);
    raw.exec(
      "CREATE TABLE saved(id TEXT PRIMARY KEY, userId TEXT NOT NULL, scopeKey TEXT NOT NULL, updatedAt TEXT NOT NULL, payload TEXT NOT NULL)",
    );
    const base = scope();
    const createdAt = "2026-12-03T01:00:00.000Z";
    raw
      .prepare("INSERT INTO saved(id, userId, scopeKey, updatedAt, payload) VALUES (?, ?, ?, ?, ?)")
      .run("old", "u1", scopeKey(base), createdAt, JSON.stringify({ ...base, id: "old", createdAt, updatedAt: createdAt }));
    raw.close();

    const store = openSavedStore(path, { now: clock() });
    expect(store.list("u1")[0]?.lastSeen).toBe(createdAt);
    expect(store.get("u1", "old")?.lastSeen).toBe(createdAt);
    store.close();
  });

  it("tolerates two accesses to the same file (WAL)", () => {
    const path = tempDatabase();
    const writer = openSavedStore(path, { now: clock() });
    const reader = openSavedStore(path, { now: clock() });
    const entry = writer.save("u1", scope());
    expect(reader.list("u1").map((item) => item.id)).toEqual([entry.id]);
    writer.close();
    reader.close();
  });

  it("creates the unique index also on a store with duplicates", () => {
    // A version without an index and without a transaction could leave two
    // rows with the same scope behind; the index then failed and the service
    // did not start.
    const path = tempDatabase();
    const raw = new Database(path);
    raw.exec(
      "CREATE TABLE saved(id TEXT PRIMARY KEY, userId TEXT NOT NULL, scopeKey TEXT NOT NULL, updatedAt TEXT NOT NULL, payload TEXT NOT NULL)",
    );
    const base = scope();
    const key = scopeKey(base);
    const rows = [
      { id: "old", updatedAt: "2026-12-03T01:00:00.000Z" },
      { id: "new", updatedAt: "2026-12-03T02:00:00.000Z" },
    ];
    const insert = raw.prepare("INSERT INTO saved(id, userId, scopeKey, updatedAt, payload) VALUES (?, ?, ?, ?, ?)");
    for (const row of rows) {
      insert.run(row.id, "u1", key, row.updatedAt, JSON.stringify({ ...base, id: row.id, createdAt: row.updatedAt, updatedAt: row.updatedAt }));
    }
    raw.close();

    const store = openSavedStore(path, { now: clock() });
    const listed = store.list("u1");
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe("new");
    store.close();
  });

  it("creates no second entry for the same scope across two stores", () => {
    const path = tempDatabase();
    const first = openSavedStore(path, { now: clock() });
    const second = openSavedStore(path, { now: clock() });
    const entry = first.save("u1", scope());
    const again = second.save("u1", scope({ sort: "oldest" }));
    expect(again.id).toBe(entry.id);
    expect(first.list("u1")).toHaveLength(1);
    first.close();
    second.close();
  });
});
