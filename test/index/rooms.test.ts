// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { loadSettings } from "../../src/config/settings.ts";
import { MemoryStore } from "../../src/config/store.ts";
import { allowedRoomFilter, ROOMS_PROJECTION, roomIsIndexable } from "../../src/index/rooms.ts";

describe("room filter of the indexer", () => {
  it("takes the released types and excludes encrypted rooms", () => {
    const settings = loadSettings({ RCSEARCH_INDEX_ROOM_TYPES: "c,p,d,l" }, new MemoryStore());
    const filter = allowedRoomFilter(settings) as { t: { $in: string[] }; encrypted: unknown };
    // Omnichannel always drops out, whatever the setting.
    expect(filter.t.$in).toEqual(["c", "p", "d"]);
    expect(filter.encrypted).toEqual({ $ne: true });
  });

  it("leaves excluded rooms out when some are set", () => {
    const settings = loadSettings(
      { RCSEARCH_INDEX_EXCLUDED_ROOMS: "r1, r2" },
      new MemoryStore(),
    );
    const filter = allowedRoomFilter(settings) as { _id?: { $nin: string[] } };
    expect(filter._id).toEqual({ $nin: ["r1", "r2"] });
  });

  it("without an exclusion the filter carries no _id criterion", () => {
    const settings = loadSettings({}, new MemoryStore());
    expect((allowedRoomFilter(settings) as { _id?: unknown })._id).toBeUndefined();
  });

  it("a room is indexable only with a released type and without encryption", () => {
    const settings = loadSettings({ RCSEARCH_INDEX_ROOM_TYPES: "c,p,d" }, new MemoryStore());
    expect(roomIsIndexable({ _id: "r1", t: "c" }, settings)).toBe(true);
    expect(roomIsIndexable({ _id: "r1", t: "l" }, settings)).toBe(false);
    expect(roomIsIndexable({ _id: "r1", t: "c", encrypted: true }, settings)).toBe(false);
    expect(roomIsIndexable({ _id: "r1", t: "x" }, settings)).toBe(false);
  });

  it("the room query fetches topic and description along (K-047)", () => {
    // Without these fields in the projection MongoDB does not deliver them, and
    // the transform would silently write empty fields for every room.
    expect(ROOMS_PROJECTION).toMatchObject({ topic: 1, description: 1 });
  });
});
