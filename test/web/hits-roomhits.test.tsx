// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German room-hit labels from de.json as data.

/**
 * Room rows above the hit list (K-070).
 *
 * Since K-047 the service delivers up to five room rows (`roomHits`): hits in a
 * room's topic or description. What this test states is what the interface makes
 * of them — up to five rows with room name, excerpt and target, no row without
 * a statement, and no scaffolding at all without `roomHits`.
 */

import { h, render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HitList } from "../../web/app/hits.tsx";
import { createTranslator } from "../../web/app/i18n.ts";
import type { RoomHit, SearchResponse } from "../../web/app/api.ts";

const t = createTranslator("de");

function roomHit(entry: Partial<RoomHit> = {}): RoomHit {
  return {
    rid: "R-topic",
    roomName: "accounting",
    roomType: "c",
    snippet: "The <mark>audit</mark> 2025",
    field: "topic",
    ...entry,
  };
}

/** A response with exactly one message and the room rows handed in. */
function answer(roomHits?: RoomHit[]): SearchResponse {
  return {
    total: 1,
    hits: [
      {
        id: "M1",
        rid: "R1",
        roomName: "channel-a",
        author: { username: "testperson", name: "Test person" },
        ts: "2026-12-04T10:00:00.000Z",
        snippet: "The <mark>audit</mark> is done.",
        hasFile: false,
        isThreadReply: false,
      },
    ],
    ...(roomHits !== undefined ? { roomHits } : {}),
    facets: { rooms: [], authors: [] },
    warnings: [],
    tookMs: 2,
  };
}

let host: HTMLElement | undefined;

function show(data: SearchResponse): HTMLElement {
  if (host !== undefined) {
    render(null, host);
    host.remove();
  }
  host = document.createElement("div");
  document.body.appendChild(host);
  render(
    h(HitList, {
      t,
      language: "de",
      result: data,
      context: undefined,
      onContext: vi.fn(),
      onLoadMore: () => undefined,
      loadingMore: false,
      listKey: "q=audit",
      onExport: async () => undefined,
    }),
    host,
  );
  return host;
}

afterEach(() => {
  if (host !== undefined) {
    render(null, host);
    host.remove();
  }
  host = undefined;
});

describe("Room rows (K-070)", () => {
  it("shows the room row with name, excerpt and target above the hit list", () => {
    const tree = show(answer([roomHit()]));
    const rows = tree.querySelectorAll(".rcs-roomhit");
    expect(rows.length, "one room row").toBe(1);
    const row = rows[0] as HTMLElement;
    expect(row.textContent, "the room name stands there").toContain("accounting");
    expect(row.querySelector("mark")?.textContent, "the term is highlighted").toBe("audit");
    expect(row.textContent, "the target is called Kanal öffnen").toContain("Kanal öffnen");

    const results = tree.querySelector(".rcs-results");
    expect(results, "the hit list stands next to it").not.toBeNull();
    expect(row.compareDocumentPosition(results as Node)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("names the row as a room, not as a message", () => {
    const tree = show(answer([roomHit()]));
    const section = tree.querySelector(".rcs-roomhits");
    expect(section?.getAttribute("aria-label"), "the section is named").toBe("Räume mit diesem Begriff");
    // Its own mark and its own label: the row carries neither the author nor the
    // time of a message.
    expect(tree.querySelector(".rcs-roomhit .rcs-avatar"), "no person image").toBeNull();
    expect(tree.querySelector(".rcs-roomhit time"), "no time").toBeNull();
    expect((tree.querySelector(".rcs-roomhit") as HTMLElement).textContent, "the origin stands there").toContain("Thema");
  });

  it("names the origin of the excerpt matching the field", () => {
    const topic = show(answer([roomHit({ field: "topic" })]));
    expect(topic.querySelector(".rcs-roomhitfield")?.textContent).toBe("Thema");
    const description = show(answer([roomHit({ field: "description", snippet: "Room description with <mark>audit</mark>" })]));
    expect(description.querySelector(".rcs-roomhitfield")?.textContent).toBe("Beschreibung");
  });

  it("does not come into being at all without roomHits", () => {
    expect(show(answer()).querySelector(".rcs-roomhits"), "no field, no scaffolding").toBeNull();
    expect(show(answer([])).querySelector(".rcs-roomhits"), "an empty list is no scaffolding").toBeNull();
  });

  it("shows five rows at most, even when the response carries six", () => {
    const many = Array.from({ length: 6 }, (_, index) =>
      roomHit({ rid: `R-${index}`, roomName: `room-${index}` }),
    );
    expect(show(answer(many)).querySelectorAll(".rcs-roomhit").length, "the cap sits at five").toBe(5);
  });

  it("links to the channel for every room type", () => {
    const tree = show(
      answer([
        roomHit({ rid: "R-c", roomName: "public", roomType: "c" }),
        roomHit({ rid: "R-p", roomName: "private", roomType: "p" }),
        roomHit({ rid: "R-d", roomName: "counterpart", roomType: "d" }),
      ]),
    );
    const targets = [...tree.querySelectorAll(".rcs-roomhit")].map((node) => node.getAttribute("href"));
    expect(targets).toEqual([
      "/channel/public",
      "/group/private",
      // A direct room is opened by its identifier: its name is the counterpart's
      // display name, and a display name is no address (export uses the same form).
      "/direct/R-d",
    ]);
  });

  it("cleans the excerpt like a hit", () => {
    const tree = show(answer([roomHit({ snippet: 'The <mark>audit</mark><script>alert(1)</script>' })]));
    const row = tree.querySelector(".rcs-roomhit") as HTMLElement;
    expect(row.querySelector("script"), "no script in the excerpt").toBeNull();
    expect(row.querySelector("mark")?.textContent).toBe("audit");
  });

  it("encodes the room name in the target and stays with its own origin", () => {
    // The name comes from the service response: a question mark, a hash, a
    // quotation mark or a path part may change neither the query nor the origin
    // of the link.
    const tree = show(answer([roomHit({ rid: "R-x", roomName: 'a?b#c"d/../..', roomType: "c" })]));
    expect(tree.querySelector(".rcs-roomhit")?.getAttribute("href")).toBe("/channel/a%3Fb%23c%22d%2F..%2F..");
  });
});
