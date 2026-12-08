// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Rows of direct rooms for the room picker (release 1.1.0, point 9).
 *
 * Pure functions, no database: the matching, the label and the ranking are the
 * substance, the queries around them are the same as before. Two properties are
 * pinned here that a page-sized cap would break: the ranking decides which rows
 * survive (not the order of the map), and a subscription without a username
 * never renders a display name where the instance asked for usernames.
 */

import { describe, expect, it } from "vitest";
import type { DirectRoomLabel } from "../../src/auth/user.ts";
import { directRoomRows, rankRoomRows } from "../../src/rooms/routes.ts";

function labelsOf(entries: Array<[string, DirectRoomLabel]>): Map<string, DirectRoomLabel> {
  return new Map(entries);
}

const allowed = new Set(["dm-exact", "dm-many", "dm-other", "dm-plain"]);

describe("rows of direct rooms", () => {
  it("matches the username and the display name", () => {
    const labels = labelsOf([
      ["dm-exact", { name: "sam", fname: "Samy Beispiel" }],
      ["dm-other", { name: "tom", fname: "Tomas Beispiel" }],
    ]);
    expect(directRoomRows(labels, allowed, "sam", true).map((row) => (row as { _id: string })._id)).toEqual([
      "dm-exact",
    ]);
    expect(directRoomRows(labels, allowed, "Samy", true).map((row) => (row as { _id: string })._id)).toEqual([
      "dm-exact",
    ]);
  });

  it("keeps the exact match in front of a crowd of partial ones", () => {
    // The page size must not cut the rows before the ranking: with a cap in map
    // order the exact match would fall behind the partial ones (#42861).
    const entries: Array<[string, DirectRoomLabel]> = [];
    for (let index = 0; index < 25; index += 1) entries.push([`dm-part-${index}`, { name: `samuel${index}` }]);
    entries.push(["dm-exact", { name: "sam" }]);
    const labels = labelsOf(entries);
    const everything = new Set(entries.map(([rid]) => rid));

    const rows = directRoomRows(labels, everything, "sam", false);
    const ranked = rankRoomRows(rows, "sam", 2);
    expect(ranked.map((room) => room.id)).toContain("dm-exact");
  });

  it("shows no display name when the instance asks for usernames and the subscription has none", () => {
    // A subscription with fname but without name is reachable (the source permits
    // it); `personLabel` then yields nothing, and the row must not fall back to
    // the display name — that would contradict UI_Use_Real_Name.
    const labels = labelsOf([["dm-plain", { fname: "Sam Beispiel" }]]);
    expect(directRoomRows(labels, allowed, "Sam", false)).toEqual([{ _id: "dm-plain", t: "d", fname: "Sam Beispiel" }]);
    const ranked = rankRoomRows(directRoomRows(labels, allowed, "Sam", false), "sam", 5);
    expect(ranked).toEqual([{ id: "dm-plain", name: "dm-plain", type: "d" }]);
  });

  it("shows the display name when the instance asks for it", () => {
    const labels = labelsOf([["dm-plain", { fname: "Sam Beispiel" }]]);
    const ranked = rankRoomRows(directRoomRows(labels, allowed, "Sam", true), "sam", 5);
    expect(ranked).toEqual([{ id: "dm-plain", name: "Sam Beispiel", type: "d" }]);
  });

  it("offers nothing for a room the person is not part of", () => {
    const labels = labelsOf([["dm-foreign", { name: "sam" }]]);
    expect(directRoomRows(labels, allowed, "sam", false)).toEqual([]);
  });

  it("needs a search text", () => {
    const labels = labelsOf([["dm-exact", { name: "sam" }]]);
    expect(directRoomRows(labels, allowed, "   ", false)).toEqual([]);
  });
});
