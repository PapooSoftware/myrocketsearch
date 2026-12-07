// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import type { UserContext } from "../../src/auth/user.ts";
import { HttpError } from "../../src/http/errors.ts";
import { getContext, createMongoMessageSource, toContextMessage, type ContextMessage, type MessageSource } from "../../src/search/context.ts";
import type { DisplayNames } from "../../src/users/names.ts";

function user(rooms: string[]): UserContext {
  return { userId: "user-1", username: "mira", roles: ["user"], allowedRoomIds: new Set(rooms) };
}

function message(id: string, rid: string, ts: string, text = `Text ${id}`): ContextMessage {
  return { id, rid, ts, text, author: { username: "mira" } };
}

function source(messages: ContextMessage[]): MessageSource & { asked: string[] } {
  const asked: string[] = [];
  const byRoom = (rid: string): ContextMessage[] => messages.filter((entry) => entry.rid === rid);
  return {
    asked,
    async findMessage(id) {
      asked.push(`message:${id}`);
      return messages.find((entry) => entry.id === id);
    },
    async neighbours(rid, at, id, tmid, before, after) {
      asked.push(`neighbours:${rid}`);
      const pool = byRoom(rid).filter((entry) => entry.ts !== at);
      const older = pool
        .filter((entry) => entry.ts < at)
        .sort((a, b) => (a.ts < b.ts ? 1 : -1))
        .slice(0, before)
        .reverse();
      const newer = pool
        .filter((entry) => entry.ts > at)
        .sort((a, b) => (a.ts < b.ts ? -1 : 1))
        .slice(0, after);
      void tmid;
      void id;
      return { before: older, after: newer };
    },
  };
}

async function statusOf(promise: Promise<unknown>): Promise<number | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    expect(error).toBeInstanceOf(HttpError);
    return (error as HttpError).statusCode;
  }
}

describe("getContext (Task 4.3)", () => {
  const messages = [
    message("m1", "room-a", "2026-10-01T10:00:00.000Z"),
    message("m2", "room-a", "2026-10-01T10:01:00.000Z"),
    message("m3", "room-a", "2026-10-01T10:02:00.000Z"),
    message("m4", "room-a", "2026-10-01T10:03:00.000Z"),
    message("foreign", "room-private", "2026-10-01T10:02:00.000Z"),
  ];

  it("delivers the message with the neighbours from the same room", async () => {
    const result = await getContext(source(messages), { user: user(["room-a"]), messageId: "m3", before: 2, after: 2 });
    expect(result.message.id).toBe("m3");
    expect(result.before.map((entry) => entry.id)).toEqual(["m1", "m2"]);
    expect(result.after.map((entry) => entry.id)).toEqual(["m4"]);
  });

  it("a message from a room that is not allowed yields 404", async () => {
    // 404 on purpose and not 403: a 403 would confirm that the message exists.
    const result = await getContext(source(messages), {
      user: user(["room-a"]),
      messageId: "foreign",
      before: 2,
      after: 2,
    }).then(
      () => "no error",
      (error: unknown) => (error as HttpError).statusCode,
    );
    expect(result).toBe(404);
  });

  it("an unknown message yields 404", async () => {
    expect(
      await statusOf(getContext(source(messages), { user: user(["room-a"]), messageId: "doesnotexist", before: 2, after: 2 })),
    ).toBe(404);
  });

  it("without allowed rooms every request yields 404, without asking the database", async () => {
    const fake = source(messages);
    expect(await statusOf(getContext(fake, { user: user([]), messageId: "m3", before: 2, after: 2 }))).toBe(404);
    expect(fake.asked).toEqual([]);
  });

  it("the number of neighbours is limited to 0 to 20", async () => {
    const result = await getContext(source(messages), { user: user(["room-a"]), messageId: "m4", before: 500, after: 500 });
    expect(result.before.map((entry) => entry.id)).toEqual(["m1", "m2", "m3"]);
    expect(result.after).toEqual([]);
  });
});

/**
 * Display name in the context (K-044).
 *
 * The decision sits in the server: the message source puts the name into the
 * field `name`, which the interface shows (`name ?? username`). So exactly that
 * field is checked, in both positions of the setting.
 */
describe("display name of the context messages (K-044)", () => {
  function source(names?: DisplayNames): MessageSource {
    const row = {
      _id: "m1",
      rid: "room-a",
      ts: new Date("2026-10-01T10:00:00.000Z"),
      msg: "Text",
      u: { _id: "u-1", username: "mira", name: "Mira Example" },
    };
    const db = {
      collection: () => ({
        findOne: async () => row,
        find: () => ({ sort: () => ({ limit: () => ({ toArray: async () => [] }) }) }),
      }),
    };
    return names === undefined ? createMongoMessageSource(db as never) : createMongoMessageSource(db as never, names);
  }

  const withRealName: DisplayNames = { useRealName: async () => true };
  const withoutRealName: DisplayNames = { useRealName: async () => false };

  it("names the display name with the setting switched on", async () => {
    const message = await source(withRealName).findMessage("m1");
    expect(message?.author).toMatchObject({ username: "mira", name: "Mira Example" });
  });

  it("names the user name with the setting switched off", async () => {
    const message = await source(withoutRealName).findMessage("m1");
    expect(message?.author).toMatchObject({ username: "mira", name: "mira" });
  });

});
describe("toContextMessage: attachment and visibility", () => {
  const base = { _id: "m1", rid: "room-a", msg: "Text", ts: new Date("2026-10-01T10:00:00.000Z") };

  it("without an attachment hasFile stays false and there are no names", () => {
    const message = toContextMessage(base, false);
    expect(message?.hasFile).toBe(false);
    expect(message?.attachmentNames).toBeUndefined();
  });

  it("a file on the field file turns the message into an attachment message", () => {
    const message = toContextMessage({ ...base, file: { name: "manual.pdf" } }, false);
    expect(message?.hasFile).toBe(true);
    expect(message?.attachmentNames).toBe("manual.pdf");
  });

  it("attachments carry title and file name, separated by a space", () => {
    const message = toContextMessage({ ...base, attachments: [{ title: "Photo" }, { name: "picture.png" }] }, false);
    expect(message?.hasFile).toBe(true);
    expect(message?.attachmentNames).toBe("Photo picture.png");
  });

  it("an attachment without a name counts as an attachment without inventing a name", () => {
    const message = toContextMessage({ ...base, attachments: [{ title: "" }] }, false);
    expect(message?.hasFile).toBe(true);
    expect(message?.attachmentNames).toBeUndefined();
  });

  it("messages without id, room or time are no context", () => {
    expect(toContextMessage({ ...base, _id: undefined }, false)).toBeUndefined();
    expect(toContextMessage({ ...base, rid: undefined }, false)).toBeUndefined();
    expect(toContextMessage({ ...base, ts: undefined }, false)).toBeUndefined();
  });
});
