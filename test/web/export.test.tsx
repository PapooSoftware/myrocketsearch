// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German dictionary texts, export filename and CSV column as data.

/**
 * Export of the hit list in the interface (K-048).
 *
 * Two things are checked: that the button stands only where there is something
 * to export, and that the choice of format really arrives at the service.
 * The download itself (blob, object URL) is the browser's business; jsdom does
 * not know `URL.createObjectURL`, which is why the way there lives in
 * `download.ts` and is checked here only up to the boundary.
 */

import { h, render } from "preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import german from "../../web/i18n/de.json";
import { HitList, type HitListProps } from "../../web/app/hits.tsx";
import { ApiError, createApi } from "../../web/app/api.ts";
import { saveFile } from "../../web/app/download.ts";
import { createTranslator } from "../../web/app/i18n.ts";
import type { SearchHit, SearchResponse } from "../../web/app/api.ts";

const t = createTranslator("de");

function hit(id: string): SearchHit {
  return {
    id,
    rid: "mrs-own-channel",
    roomName: "mrs-own-channel",
    author: { username: "testperson", name: "Test person" },
    ts: "2026-11-30T10:00:00.000Z",
    snippet: "One hit",
    hasFile: false,
    isThreadReply: false,
  };
}

function result(overrides: Partial<SearchResponse> = {}): SearchResponse {
  return {
    total: 3,
    hits: [hit("mrs-hit-1"), hit("mrs-hit-2")],
    facets: { rooms: [], authors: [] },
    warnings: [],
    tookMs: 4,
    ...overrides,
  };
}

let host: HTMLElement | undefined;

async function flush(): Promise<void> {
  // Preact runs effects in jsdom with a delay (around 100 to 240 ms).
  await new Promise((resolve) => setTimeout(resolve, 260));
}

function props(overrides: Partial<HitListProps> = {}): HitListProps {
  return {
    t,
    language: "de",
    result: result(),
    context: undefined,
    onContext: () => undefined,
    onLoadMore: () => undefined,
    loadingMore: false,
    listKey: "search-1",
    onExport: () => Promise.resolve(),
    ...overrides,
  };
}

function show(overrides: Partial<HitListProps> = {}): HTMLElement {
  host = document.createElement("div");
  document.body.appendChild(host);
  render(h(HitList, props(overrides)), host);
  return host;
}

beforeEach(() => {
  // An observer that reports nothing: reloading is not the topic here.
  // Without a stand-in the effect throws in jsdom and the list does not draw.
  (window as unknown as { IntersectionObserver: unknown }).IntersectionObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
    takeRecords(): IntersectionObserverEntry[] {
      return [];
    }
  };
  vi.stubGlobal(
    "matchMedia",
    ((query: string) => ({
      matches: true,
      media: query,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia,
  );
});

afterEach(() => {
  // A Preact tree is only torn down with render(null, host); host.remove()
  // would leave its listeners standing at the window.
  if (host !== undefined) render(null, host);
  host?.remove();
  host = undefined;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Export button in the hit list", () => {
  it("does not stand there without hits", async () => {
    const element = show({ result: result({ total: 0, hits: [] }) });
    await flush();
    expect(element.querySelector(".rcs-export")).toBeNull();
  });

  it("stands with hits in the footer, below the list", async () => {
    const element = show();
    await flush();
    const bar = element.querySelector(".rcs-export");
    expect(bar, "the footer with the export is missing").not.toBeNull();
    expect(element.querySelector(".rcs-results")?.nextElementSibling).toBe(bar);
    expect(bar?.querySelector("button")?.textContent).toContain("Exportieren");
    expect(bar?.querySelectorAll("select option")).toHaveLength(3);
  });

  it("reports the chosen form: CSV as the default, Markdown after the choice", async () => {
    const onExport = vi.fn(() => Promise.resolve());
    const element = show({ onExport });
    await flush();
    const button = element.querySelector<HTMLButtonElement>(".rcs-export button");
    const select = element.querySelector<HTMLSelectElement>(".rcs-export select");
    expect(select?.value).toBe("csv");
    button?.click();
    await flush();
    expect(onExport).toHaveBeenLastCalledWith("csv");

    if (select !== null && select !== undefined) {
      select.value = "md";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }
    await flush();
    element.querySelector<HTMLButtonElement>(".rcs-export button")?.click();
    await flush();
    expect(onExport).toHaveBeenLastCalledWith("md");
  });

  it("shows the sentence for the error code instead of a general sentence", async () => {
    // With 429 the code says that waiting helps; the general sentence would keep
    // quiet about the reason and let the second attempt fail at once. The
    // service's wording is English and does not appear on the screen (K-101a).
    const onExport = vi.fn(() =>
      Promise.reject(new ApiError(429, "Too many exports; please wait a moment.", "rate_limited")),
    );
    const element = show({ onExport });
    await flush();
    element.querySelector<HTMLButtonElement>(".rcs-export button")?.click();
    await flush();
    expect(element.querySelector(".rcs-export .rcs-notice--error")?.textContent).toBe(german["errors.rate_limited"]);
  });

  it("does not start a second export during a run", async () => {
    let release: (() => void) | undefined;
    const onExport = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const element = show({ onExport });
    await flush();
    const button = element.querySelector<HTMLButtonElement>(".rcs-export button");
    button?.click();
    button?.click();
    await flush();
    expect(onExport).toHaveBeenCalledTimes(1);
    expect(button?.hasAttribute("disabled"), "the button stays operable (focus)").toBe(false);
    release?.();
    await flush();
  });

  it("takes the message back when another search is shown", async () => {
    const element = show({ onExport: vi.fn(() => Promise.reject(new Error("broken"))) });
    await flush();
    element.querySelector<HTMLButtonElement>(".rcs-export button")?.click();
    await flush();
    expect(element.querySelector(".rcs-export .rcs-notice--error")).not.toBeNull();

    render(h(HitList, props({ listKey: "search-2" })), element);
    await flush();
    expect(element.querySelector(".rcs-export .rcs-notice--error")).toBeNull();
  });

  it("reports a failed export and allows the second attempt", async () => {
    const onExport = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("401"))
      .mockResolvedValueOnce(undefined);
    const element = show({ onExport });
    await flush();
    element.querySelector<HTMLButtonElement>(".rcs-export button")?.click();
    await flush();
    expect(element.querySelector(".rcs-export .rcs-notice--error")?.textContent).toContain("nicht geklappt");

    element.querySelector<HTMLButtonElement>(".rcs-export button")?.click();
    await flush();
    expect(element.querySelector(".rcs-export .rcs-notice--error")).toBeNull();
    expect(onExport).toHaveBeenCalledTimes(2);
  });
});

describe("API client: export", () => {
  it("asks with format and language and reads the file name from the header", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      // With a byte order mark, the way the service sends it.
      return new Response("\uFEFF\"Zeit\"\r\n", {
        status: 200,
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": 'attachment; filename="treffer-20261203-2245.csv"',
        },
      });
    }) as typeof fetch;
    try {
      const api = createApi({ basePath: "/rc-search", getTokens: () => ({ userId: "u1", token: "t1" }) });
      const file = await api.exportHits({ q: "Rechnung", rooms: ["r1"], sort: "newest" }, "csv", "de");
      const url = new URL(calls[0]?.url ?? "", "http://x");
      expect(url.pathname).toBe("/rc-search/api/search/export");
      // 2.0.0: the filters travel in the body; the address names none of them.
      expect(url.search).toBe("");
      expect(calls[0]?.init?.method).toBe("POST");
      const body = JSON.parse(String(calls[0]?.init?.body)) as Record<string, string>;
      expect(body.q).toBe("Rechnung");
      expect(body.rooms).toBe("r1");
      expect(body.sort).toBe("newest");
      expect(body.format).toBe("csv");
      expect(body.language).toBe("de");
      // Without login values in the header the route answers 401.
      const headers = new Headers(calls[0]?.init?.headers);
      expect(headers.get("x-auth-token")).toBe("t1");
      expect(file.filename).toBe("treffer-20261203-2245.csv");
      // The mark has to stay in the bytes: `text()` would have removed it,
      // and Excel would then read the umlauts wrongly.
      const bytes = new Uint8Array(file.bytes);
      expect([bytes[0], bytes[1], bytes[2]]).toEqual([0xef, 0xbb, 0xbf]);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("without a format in the answer a usable name remains", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response("x", { status: 200, headers: { "content-type": "text/csv" } })) as typeof fetch;
    try {
      const api = createApi({ basePath: "/rc-search", getTokens: () => ({ userId: "u1", token: "t1" }) });
      const file = await api.exportHits({ q: "" }, "md", "en");
      expect(file.filename).toBe("hits.md");
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("Saving the file", () => {
  it("appends a link with the file name and releases it again", async () => {
    const created: Blob[] = [];
    const revoked: string[] = [];
    const clicked: string[] = [];
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: (blob: Blob) => {
        created.push(blob);
        return "blob:search";
      },
      revokeObjectURL: (url: string) => revoked.push(url),
    });
    const originalClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function click(this: HTMLAnchorElement) {
      clicked.push(`${this.download}|${this.getAttribute("href") ?? ""}`);
    };
    try {
      saveFile("treffer-20261203-2245.csv", new TextEncoder().encode("\uFEFF\"Zeit\"\r\n").buffer, "text/csv;charset=utf-8");
    } finally {
      HTMLAnchorElement.prototype.click = originalClick;
    }
    expect(created).toHaveLength(1);
    // The blob carries the bytes unchanged, including the mark.
    const saved = new Uint8Array(await created[0].arrayBuffer());
    expect([saved[0], saved[1], saved[2]]).toEqual([0xef, 0xbb, 0xbf]);
    expect(clicked).toEqual(["treffer-20261203-2245.csv|blob:search"]);
    expect(revoked).toEqual(["blob:search"]);
    // The link may not stay in the document.
    expect(document.querySelector("a[download]")).toBeNull();
  });
});
