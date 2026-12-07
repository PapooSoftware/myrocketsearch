// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German attachment label from de.json and the production fallback name 'bild'.

/**
 * Image preview in the hit list (K-090).
 *
 * For an image with an id the hit shows the image in a fixed height from
 * Rocket.Chat; in every other case — no image type, no id, image does not load —
 * the previous file block stays. An empty box never arises.
 */

import { h, render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HitList } from "../../web/app/hits.tsx";
import { createTranslator } from "../../web/app/i18n.ts";
import type { SearchHit, SearchResponse } from "../../web/app/api.ts";

const t = createTranslator("de");

function result(hit: Partial<SearchHit>): SearchResponse {
  return {
    total: 1,
    hits: [
      {
        id: "M1",
        rid: "R1",
        roomName: "channel-a",
        author: { username: "testperson", name: "Testperson" },
        ts: "2026-12-03T10:00:00.000Z",
        snippet: "The <mark>photo</mark> from the trip.",
        hasFile: true,
        attachmentNames: "photo.png",
        isThreadReply: false,
        ...hit,
      },
    ],
    facets: { rooms: [], authors: [] },
    warnings: [],
    tookMs: 2,
  };
}

let host: HTMLElement | undefined;

function show(data: SearchResponse): HTMLElement {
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
    }),
    host,
  );
  return host;
}

/** Wait one round: Preact does not set state and effects synchronously. */
async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(async () => {
  if (host !== undefined) {
    render(null, host);
    await tick();
    host.remove();
  }
  host = undefined;
});

describe("Image preview in the hit (K-090)", () => {
  it("shows an image with a fixed height, lazily loaded, from Rocket.Chat", () => {
    const tree = show(result({ fileId: "F1", fileTypes: ["png"] }));
    const img = tree.querySelector<HTMLImageElement>("img.rcs-thumb");
    expect(img, "image preview present").not.toBeNull();
    expect(img?.getAttribute("src")).toBe("/file-upload/F1/photo.png");
    // Fixed height: the row does not jump while loading.
    expect(img?.getAttribute("height")).toBe("120");
    expect(img?.getAttribute("loading")).toBe("lazy");
    // No full-width image: the width follows the aspect ratio.
    expect(img?.hasAttribute("width")).toBe(false);
    // The file block steps back; the name stands on the image instead.
    expect(tree.querySelector(".rcs-file")).toBeNull();
    expect(img?.getAttribute("alt")).toBe("photo.png");
  });

  it("encodes a name with spaces for the address", () => {
    const tree = show(result({ fileId: "F1", fileTypes: ["png"], attachmentNames: "Holiday at the lake.png" }));
    expect(tree.querySelector("img.rcs-thumb")?.getAttribute("src")).toBe(
      "/file-upload/F1/Holiday%20at%20the%20lake.png",
    );
  });

  it("shows no image for a PDF, but the file block", () => {
    const tree = show(result({ fileId: "F1", fileTypes: ["pdf"], attachmentNames: "report.pdf" }));
    expect(tree.querySelector("img.rcs-thumb")).toBeNull();
    const block = tree.querySelector(".rcs-file");
    expect(block).not.toBeNull();
    expect(block?.textContent).toContain("report.pdf");
  });

  it("shows no image without an id, but the file block", () => {
    // Hit from an index before the reindex: the id is missing.
    const tree = show(result({ fileTypes: ["png"] }));
    expect(tree.querySelector("img.rcs-thumb")).toBeNull();
    expect(tree.querySelector(".rcs-file")?.textContent).toContain("photo.png");
  });

  it("falls back to the file block when the image does not load", async () => {
    const tree = show(result({ fileId: "F1", fileTypes: ["png"] }));
    const img = tree.querySelector("img.rcs-thumb");
    expect(img).not.toBeNull();
    // 403 from the server or a network error: the browser reports an error event.
    img?.dispatchEvent(new Event("error"));
    await tick();
    expect(tree.querySelector("img.rcs-thumb"), "image disappears").toBeNull();
    const block = tree.querySelector(".rcs-file");
    expect(block, "file block stands").not.toBeNull();
    expect(block?.textContent).toContain("photo.png");
  });

  it("recognises the image type regardless of the spelling", () => {
    const tree = show(result({ fileId: "F1", fileTypes: ["PNG"] }));
    expect(tree.querySelector("img.rcs-thumb")).not.toBeNull();
  });

  it("shows a preview without a file name too", () => {
    // The name in the path is an accessory — Rocket.Chat evaluates only the id
    // (measured 04.12.2026); a missing name may not cost the preview.
    const tree = show(result({ fileId: "F1", fileTypes: ["png"], attachmentNames: undefined }));
    // "bild" is the fallback name inside web/app/hits.tsx, the source under test.
    expect(tree.querySelector("img.rcs-thumb")?.getAttribute("src")).toBe("/file-upload/F1/bild");
    // The accessible label is translated, not a fixed word.
    expect(tree.querySelector("img.rcs-thumb")?.getAttribute("alt")).toBe(t("hit.attachmentShort"));
  });

  it("loads the image without a referrer", () => {
    // The referrer would be the address of the search — including the search
    // term. Rocket.Chat and every proxy before it should not learn the term from
    // the image request.
    const tree = show(result({ fileId: "F1", fileTypes: ["png"] }));
    expect(tree.querySelector("img.rcs-thumb")?.getAttribute("referrerpolicy")).toBe("no-referrer");
  });

  it("builds no address from an unsafe id", () => {
    // encodeURIComponent leaves "." and ".." standing; ".." would leave the path
    // /file-upload/. Rocket.Chat issues alphanumeric ids, everything else does
    // not get into an address.
    for (const fileId of ["..", ".", "a/b", "a b", "x".repeat(65)]) {
      const tree = show(result({ fileId, fileTypes: ["png"] }));
      expect(tree.querySelector("img.rcs-thumb"), fileId).toBeNull();
      expect(tree.querySelector(".rcs-file"), fileId).not.toBeNull();
    }
    // An ordinary id (24 hex from 8.9) stays allowed.
    const ok = show(result({ fileId: "6b12cab19373e12326ccfe7e", fileTypes: ["png"] }));
    expect(ok.querySelector("img.rcs-thumb")).not.toBeNull();
  });

  it("tries the preview again on a new search", async () => {
    // An image that failed once may not disappear for the rest of the session: a
    // new search brings new hits and with them a new attempt (the same id,
    // another list).
    const tree = show(result({ fileId: "F1", fileTypes: ["png"] }));
    tree.querySelector("img.rcs-thumb")?.dispatchEvent(new Event("error"));
    await tick();
    expect(tree.querySelector("img.rcs-thumb")).toBeNull();

    render(
      h(HitList, {
        t,
        language: "de",
        result: result({ fileId: "F1", fileTypes: ["png"] }),
        context: undefined,
        onContext: vi.fn(),
        onLoadMore: () => undefined,
        loadingMore: false,
      }),
      tree,
    );
    await tick();
    expect(tree.querySelector("img.rcs-thumb"), "there again after the new search").not.toBeNull();
  });
});
