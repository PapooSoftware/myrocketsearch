// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The export names direct rooms with the counterpart (release 1.1.0, point 9).
 *
 * The file is the second reading direction on the same query; the Room column
 * must show what the list shows, and the link must stay a working address. For a
 * direct room those are two different values: the name is the counterpart's, the
 * address is the room id.
 */

import { describe, expect, it } from "vitest";
import type { UserContext } from "../../src/auth/user.ts";
import { startExport, type ExportStream } from "../../src/search/export.ts";
import type { SearchClient } from "../../src/search/query.ts";
import { REAL_NAMES_ALWAYS, USERNAMES_ONLY } from "../../src/users/names.ts";

const config = { pageSize: 25, recencyWeight: 0, recencyHalfLifeDays: 180 };

const INDEXED = "mirasam";

function user(overrides: Partial<UserContext> = {}): UserContext {
  return {
    userId: "user-1",
    username: "mira",
    roles: ["user"],
    allowedRoomIds: new Set(["dm-1"]),
    directRoomLabels: new Map([["dm-1", { name: "sam", fname: "Sam Beispiel" }]]),
    ...overrides,
  };
}

/** One DM message; the export asks for one page and stops. */
function dmClient(): SearchClient {
  return {
    search: async () => ({
      body: {
        hits: {
          total: { value: 1 },
          hits: [
            {
              _id: "m1",
              sort: ["2026-12-01T10:00:00.000Z", "m1"],
              _source: {
                id: "m1",
                rid: "dm-1",
                room_type: "d",
                room_name: INDEXED,
                u_username: "sam",
                u_name: "Sam Beispiel",
                ts: "2026-12-01T10:00:00.000Z",
                msg: "hallo",
              },
            },
          ],
        },
      },
    }),
  };
}

async function exportText(
  names = USERNAMES_ONLY,
  overrides: Partial<UserContext> = {},
  format: "csv" | "json" = "json",
): Promise<string> {
  const stream: ExportStream = await startExport(
    { client: dmClient(), alias: "messages", config, names },
    { user: user(overrides), request: { q: "hallo" }, format, language: "en" },
  );
  let text = "";
  for await (const chunk of stream.chunks) text += chunk;
  return text;
}

describe("the export names a direct room", () => {
  it("with the counterpart's username in the Room column", async () => {
    const parsed = JSON.parse(await exportText()) as { rows: Array<{ room: string }> };
    expect(parsed.rows[0]?.room).toBe("sam");
  });

  it("with the display name when UI_Use_Real_Name is on", async () => {
    const parsed = JSON.parse(await exportText(REAL_NAMES_ALWAYS)) as { rows: Array<{ room: string }> };
    expect(parsed.rows[0]?.room).toBe("Sam Beispiel");
  });

  it("and still links the room by its identifier", async () => {
    const parsed = JSON.parse(await exportText()) as { rows: Array<{ link: string }> };
    // The name is a person's name, not an address: /direct/<name> would not open.
    expect(parsed.rows[0]?.link).toBe("/direct/dm-1?msg=m1");
  });

  it("keeps the indexed name when the person has no label for the room", async () => {
    const parsed = JSON.parse(await exportText(USERNAMES_ONLY, { directRoomLabels: new Map() })) as {
      rows: Array<{ room: string }>;
    };
    expect(parsed.rows[0]?.room).toBe(INDEXED);
  });

  it("keeps the channel form for a channel", async () => {
    const channelClient: SearchClient = {
      search: async () => ({
        body: {
          hits: {
            total: { value: 1 },
            hits: [
              {
                _id: "m2",
                sort: ["2026-12-01T10:00:00.000Z", "m2"],
                _source: {
                  id: "m2",
                  rid: "c-1",
                  room_type: "c",
                  room_name: "kanal-a",
                  u_username: "mira",
                  ts: "2026-12-01T10:00:00.000Z",
                  msg: "hallo",
                },
              },
            ],
          },
        },
      }),
    };
    const stream = await startExport(
      { client: channelClient, alias: "messages", config },
      {
        user: user({ allowedRoomIds: new Set(["c-1"]) }),
        request: { q: "hallo" },
        format: "json",
        language: "en",
      },
    );
    let text = "";
    for await (const chunk of stream.chunks) text += chunk;
    const parsed = JSON.parse(text) as { rows: Array<{ room: string; link: string }> };
    expect(parsed.rows[0]?.room).toBe("kanal-a");
    expect(parsed.rows[0]?.link).toBe("/channel/kanal-a?msg=m2");
  });
});
