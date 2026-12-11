// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German dictionary labels (hit tags, actions) as data.

/**
 * No data loss in a hit row (2.1.0, Carsten's condition).
 *
 * The restyle into the Rocket.Chat look may move, fold or repaint every part of
 * a hit — it may not drop one. This test puts a hit with every field set into the
 * list and demands each part back: avatar with initials, name, room link, the
 * time with the full date as title, the three tags, the file title, the excerpt
 * with the highlight, the image preview, the attachment block, the three
 * actions (open, context, copy link) and — once opened — the context block with
 * its own marker and files.
 *
 * The actions stay visible: nothing here waits for a hover.
 */

import { h, render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HitList } from "../../web/app/hits.tsx";
import { createTranslator } from "../../web/app/i18n.ts";
import type { ContextState, SearchHit, SearchResponse } from "../../web/app/api.ts";

const t = createTranslator("de");

/** A hit that carries every field the row can show. */
function fullHit(overrides: Partial<SearchHit> = {}): SearchHit {
  return {
    id: "M1",
    rid: "R1",
    roomName: "channel-a",
    author: { username: "jana.becker", name: "Jana Becker" },
    ts: "2026-11-27T15:58:00.000Z",
    editedAt: "2026-11-27T16:10:00.000Z",
    snippet: "… Rechnung <mark>Rechnung</mark>sbetrag 1.240,00 EUR …",
    hasFile: true,
    attachmentNames: "Rechnung-2026-118.pdf",
    contentFile: "Rechnung-2026-118.pdf",
    fileId: "abc123",
    fileTypes: ["png"],
    isThreadReply: true,
    ...overrides,
  };
}

const CONTEXT: ContextState = {
  id: "M1",
  data: {
    message: {
      id: "M1",
      rid: "R1",
      ts: "2026-11-27T15:58:00.000Z",
      text: "Die Rechnung 2026-118 ist raus.",
      author: { username: "jana.becker", name: "Jana Becker" },
      hasFile: true,
      attachmentNames: "Rechnung-2026-118.pdf",
    },
    before: [
      {
        id: "M0",
        rid: "R1",
        ts: "2026-11-27T15:52:00.000Z",
        text: "Ist die Rechnung schon raus?",
        author: { username: "tom.richter", name: "Tom Richter" },
      },
    ],
    after: [],
    terms: ["Rechnung"],
  },
};

function result(hits: SearchHit[]): SearchResponse {
  return { total: hits.length, hits, facets: { rooms: [], authors: [] }, warnings: [], tookMs: 2 };
}

let host: HTMLElement | undefined;

function show(data: SearchResponse, context: ContextState | undefined = undefined, onContext = (): void => undefined): HTMLElement {
  host = document.createElement("div");
  document.body.appendChild(host);
  render(
    h(HitList, {
      t,
      language: "de",
      result: data,
      context,
      onContext,
      onLoadMore: () => undefined,
      loadingMore: false,
      listKey: "search-1",
    }),
    host as HTMLElement,
  );
  return host;
}

afterEach(() => {
  if (host !== undefined) {
    render(null, host);
    host.remove();
  }
  host = undefined;
  document.body.innerHTML = "";
});

describe("Trefferzeile ohne Datenverlust (2.1.0)", () => {
  it("zeigt jede Angabe eines vollen Treffers", () => {
    const tree = show(result([fullHit()]));
    const row = tree.querySelector(".rcs-hit") as HTMLElement;
    expect(row, "die Zeile steht").not.toBeNull();

    // Avatar mit Initialen und Farbe.
    const avatar = row.querySelector(".rcs-avatar") as HTMLElement;
    expect(avatar.textContent?.trim(), "Initialen im Avatar").toBe("JB");
    expect(avatar.getAttribute("style") ?? "", "Farbe am Avatar").toContain("background");

    // Name, Raum als Verweis, Zeit mit vollem Datum als Titel.
    expect(row.querySelector(".rcs-who")?.textContent).toContain("Jana Becker");
    const room = row.querySelector("a.rcs-roomlink") as HTMLAnchorElement;
    expect(room.textContent).toContain("channel-a");
    expect(room.getAttribute("href"), "der Raum verweist in den Chat").toMatch(/\/channel\/|\/group\//);
    expect(room.getAttribute("target")).toBe("_blank");
    const time = row.querySelector(".rcs-hmeta time") as HTMLTimeElement;
    expect(time.getAttribute("datetime")).toBe("2026-11-27T15:58:00.000Z");
    expect(time.getAttribute("title"), "das volle Datum steht im Titel").toBeTruthy();
    expect(time.textContent?.trim()).not.toBe("");

    // Die drei Marken: Thread, Anhang, bearbeitet.
    const tags = [...row.querySelectorAll(".rcs-tag")].map((tag) => tag.textContent?.trim() ?? "");
    expect(tags, "Thread, Anhang und bearbeitet stehen als Marke").toEqual(
      expect.arrayContaining([t("hit.thread"), t("hit.attachment"), t("hit.edited")]),
    );

    // Dateititel, Ausschnitt mit Hervorhebung, Vorschau, Anhangblock.
    expect(row.querySelector(".rcs-filetitle")?.textContent).toContain("Rechnung-2026-118.pdf");
    expect(row.querySelector(".rcs-snippet")?.innerHTML).toContain("<mark>Rechnung</mark>");
    // Die Vorschau traegt den Anhang; der Dateititel nennt ihn (der
    // Anhangblock tritt nur an ihre Stelle, wenn es kein Bild gibt).
    const thumb = row.querySelector("img.rcs-thumb") as HTMLImageElement | null;
    expect(thumb, "die Vorschau steht").not.toBeNull();
    expect(thumb?.getAttribute("loading")).toBe("lazy");
    expect(thumb?.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(thumb?.getAttribute("height")).toBe("120");
    expect(thumb?.getAttribute("alt")).toContain("Rechnung-2026-118.pdf");
    expect(row.textContent).toContain("Rechnung-2026-118.pdf");

    // Die drei Handlungen, sichtbar und benannt.
    const open = row.querySelector("a.rcs-link--primary") as HTMLAnchorElement;
    expect(open.textContent).toContain(t("hit.open"));
    expect(open.getAttribute("target")).toBe("_blank");
    const context = row.querySelector("button.rcs-link[aria-expanded]") as HTMLButtonElement;
    expect(context.textContent).toContain(t("hit.context"));
    expect(context.getAttribute("aria-expanded")).toBe("false");
    const copy = row.querySelector("button.rcs-iconlink") as HTMLButtonElement;
    expect(copy.getAttribute("aria-label")).toBe(t("hit.copyLink"));
  });

  it("zeigt den Kontext mit eigener Marke und Dateien, wenn er offen ist", () => {
    const onContext = vi.fn();
    const tree = show(result([fullHit({ contentFile: undefined })]), CONTEXT, onContext);

    const block = tree.querySelector(".rcs-context") as HTMLElement;
    expect(block, "der Kontextblock steht").not.toBeNull();
    // Die Zeilen des Kontexts: davor, die eigene Nachricht, danach.
    expect(block.querySelectorAll("[data-rcs-context]")).toHaveLength(2);
    expect(block.textContent).toContain("Tom Richter");
    const target = block.querySelector(".rcs-contextitem--target") as HTMLElement;
    expect(target, "die eigene Nachricht ist markiert").not.toBeNull();
    expect(target.textContent).toContain("Diese Nachricht");
    expect(target.querySelector(".rcs-file")?.textContent).toContain("Rechnung-2026-118.pdf");
    const toggle = tree.querySelector('button.rcs-link[aria-expanded="true"]') as HTMLButtonElement;
    expect(toggle.textContent).toContain(t("hit.context"));
    toggle.click();
    expect(onContext, "der Knopf schliesst den Kontext").toHaveBeenCalledWith("M1");
  });

  it("zeigt die gewoehnliche Zeile ohne Anhang und ohne Marken schlank", () => {
    const tree = show(
      result([fullHit({ hasFile: false, attachmentNames: undefined, contentFile: undefined, editedAt: undefined, isThreadReply: false })]),
    );
    const row = tree.querySelector(".rcs-hit") as HTMLElement;
    expect(row.querySelectorAll(".rcs-tag")).toHaveLength(0);
    expect(row.querySelector(".rcs-thumb")).toBeNull();
    expect(row.querySelector(".rcs-file")).toBeNull();
    expect(row.querySelector(".rcs-filetitle")).toBeNull();
    // Name, Raum, Zeit und die Handlungen bleiben.
    expect(row.querySelector(".rcs-who")).not.toBeNull();
    expect(row.querySelector(".rcs-roomlink")).not.toBeNull();
    expect(row.querySelectorAll(".rcs-hitactions a, .rcs-hitactions button")).toHaveLength(3);
  });
});
