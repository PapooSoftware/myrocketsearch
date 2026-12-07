// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Thread history (tool `get_thread`): the question a thread belongs to is
 * part of the history — otherwise the answers answer without their reference.
 * Reads come from a simulated collection; the access protection stays the
 * same as everywhere (foreign room → not found).
 */

import { describe, expect, it } from "vitest";
import type { UserContext } from "../../src/auth/user.ts";
import { HttpError } from "../../src/http/errors.ts";
import { createMongoThreadSource } from "../../src/agent/messages.ts";

const user: UserContext = { userId: "u1", username: "mira", roles: ["user"], allowedRoomIds: new Set(["channel"]) };

interface Row {
  _id: string;
  rid: string;
  msg?: string;
  ts: Date;
  tmid?: string;
  u?: { username?: string };
}

function source(rows: Row[]): ReturnType<typeof createMongoThreadSource> {
  const db = {
    collection: () => ({
      findOne: async (filter: { _id?: string }) => rows.find((row) => row._id === filter._id) ?? null,
      find: (filter: { tmid?: string; rid?: string }) => ({
        sort: () => ({
          limit: (count: number) => ({
            toArray: async () =>
              rows
                .filter((row) => row.tmid === filter.tmid && row.rid === filter.rid)
                .slice(0, count),
          }),
        }),
      }),
    }),
  };
  return createMongoThreadSource(db as never);
}

const rows: Row[] = [
  { _id: "root", rid: "channel", msg: "Question", ts: new Date("2026-11-28T10:00:00Z"), u: { username: "mira" } },
  { _id: "a1", rid: "channel", msg: "Answer one", ts: new Date("2026-11-28T10:01:00Z"), tmid: "root", u: { username: "tom" } },
  { _id: "a2", rid: "channel", msg: "Answer two", ts: new Date("2026-11-28T10:02:00Z"), tmid: "root", u: { username: "mira" } },
];

describe("Thread history", () => {
  it("returns the question and its answers in chronological order", async () => {
    const messages = await source(rows).thread(user, "root", 10);
    expect(messages.map((message) => message.id)).toEqual(["root", "a1", "a2"]);
    expect(messages[0]?.text).toBe("Question");
  });

  it("sticks to the upper bound, including the question", async () => {
    const messages = await source(rows).thread(user, "root", 2);
    expect(messages.map((message) => message.id)).toEqual(["root", "a1"]);
  });

  it("a database failure on the thread yields 503, not 500", async () => {
    const broken = {
      collection: () => ({
        findOne: async () => {
          throw new Error("connection closed");
        },
        find: () => ({ sort: () => ({ limit: () => ({ toArray: async () => [] }) }) }),
      }),
    };
    const source = createMongoThreadSource(broken as never);
    await expect(source.thread(user, "root", 5)).rejects.toMatchObject({ statusCode: 503 });
  });

  it("a thread from a foreign room yields not found", async () => {
    await expect(source(rows).thread({ ...user, allowedRoomIds: new Set() }, "root", 10)).rejects.toBeInstanceOf(HttpError);
    await expect(source(rows).thread({ ...user, allowedRoomIds: new Set(["other"]) }, "root", 10)).rejects.toMatchObject({
      statusCode: 404,
    });
  });
});

/**
 * Display name in the thread history (K-044).
 *
 * The same decision as in the context: the server puts the name into the field
 * `name`; with the setting switched off that is the username.
 */
describe("Display name in the thread (K-044)", () => {
  interface NamedRow {
    _id: string;
    rid: string;
    msg?: string;
    ts: Date;
    tmid?: string;
    u?: { username?: string; name?: string };
  }

  const namedRows: NamedRow[] = [
    {
      _id: "root",
      rid: "channel",
      msg: "Question",
      ts: new Date("2026-11-28T10:00:00Z"),
      u: { username: "mira", name: "Mira Muster" },
    },
  ];

  function named(useRealName: boolean): ReturnType<typeof createMongoThreadSource> {
    const db = {
      collection: () => ({
        findOne: async (filter: { _id?: string }) => namedRows.find((row) => row._id === filter._id) ?? null,
        find: () => ({ sort: () => ({ limit: () => ({ toArray: async () => [] }) }) }),
      }),
    };
    return createMongoThreadSource(db as never, { useRealName: async () => useRealName });
  }

  it("names the display name with the setting switched on", async () => {
    const messages = await named(true).thread(user, "root", 5);
    expect(messages[0]?.author).toMatchObject({ username: "mira", name: "Mira Muster" });
  });

  it("names the username with the setting switched off", async () => {
    const messages = await named(false).thread(user, "root", 5);
    expect(messages[0]?.author).toMatchObject({ username: "mira", name: "mira" });
  });
});
