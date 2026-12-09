// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Address building in the API client: suggestions, status and the provider marker.
 *
 * The page's search state goes to two endpoints with different contracts:
 * `/api/search` also knows `sort`, `cursor` and `size`, the suggestion endpoint
 * does not (`size` there is the page size of the search and is rejected with
 * 400). That is why this test checks the submitted address word for word.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, createApi } from "../../web/app/api.ts";

const tokens = { userId: "u1", token: "t1" };

interface Captured {
  url: string;
  init: RequestInit | undefined;
}

function capture(body: unknown = {}): { calls: Captured[]; restore: () => void } {
  const calls: Captured[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("API client: addresses", () => {
  /** The filter state of a call: it travels in the body, not in the address (2.0.0). */
  function bodyOf(call: { init?: RequestInit }): Record<string, string> {
    return JSON.parse(String(call.init?.body ?? "{}")) as Record<string, string>;
  }

  it("sends search and suggestions with the same filter state, but only the search with sort/size", async () => {
    const { calls, restore } = capture({ terms: [], tookMs: 1 });
    try {
      const api = createApi({ basePath: "/rc-search", getTokens: () => tokens });
      await api.search({ q: "invoice", rooms: ["r1"], authors: ["mira"], after: "2026-10-01", has: ["file"], threads: "only", sort: "oldest", size: 10 });
      await api.suggest({ q: "invoice", rooms: ["r1"], authors: ["mira"], after: "2026-10-01", has: ["file"], threads: "only", limit: 3 });

      const search = new URL(calls[0]!.url, "http://x");
      expect(search.pathname).toBe("/rc-search/api/search");
      // No content in the address (2.0.0).
      expect(search.search).toBe("");
      expect(calls[0]!.init?.method).toBe("POST");
      const searchBody = bodyOf(calls[0]!);
      expect(searchBody.sort).toBe("oldest");
      expect(searchBody.size).toBe("10");
      expect(searchBody.q).toBe("invoice");
      expect(searchBody.rooms).toBe("r1");
      expect(searchBody.authors).toBe("mira");
      expect(searchBody.after).toBe("2026-10-01");
      expect(searchBody.has).toBe("file");
      expect(searchBody.threads).toBe("only");

      const suggest = new URL(calls[1]!.url, "http://x");
      expect(suggest.pathname).toBe("/rc-search/api/search/suggest");
      expect(suggest.search).toBe("");
      const suggestBody = bodyOf(calls[1]!);
      expect(suggestBody.limit).toBe("3");
      expect(suggestBody.sort).toBeUndefined();
      expect(suggestBody.size).toBeUndefined();
      expect(suggestBody.threads).toBe("only");
      expect(suggestBody.has).toBe("file");
    } finally {
      restore();
    }
  });

  it("requests status and the provider marker at the paths meant for them", async () => {
    const { calls, restore } = capture({ enabled: false, lastIndexedAt: null });
    try {
      const api = createApi({ basePath: "/rc-search", getTokens: () => tokens });
      await api.status();
      await api.agentConfig();
      expect(calls.map((call) => new URL(call.url, "http://x").pathname)).toEqual([
        "/rc-search/api/status",
        "/rc-search/api/agent/config",
      ]);
      // The session travels along: both endpoints require a login.
      const headers = new Headers(calls[0]?.init?.headers);
      expect(headers.get("X-User-Id")).toBe("u1");
      expect(headers.get("X-Auth-Token")).toBe("t1");
    } finally {
      restore();
    }
  });

  it("asks for the administrator role once per page and not at all without credentials", async () => {
    const { calls, restore } = capture({ admin: false });
    try {
      const api = createApi({ basePath: "/rc-search", getTokens: () => tokens });
      // Two reads, one call: the page renders more than once.
      expect(await api.adminMe()).toEqual({ admin: false });
      expect(await api.adminMe()).toEqual({ admin: false });
      const roleCalls = (): number => calls.filter((call) => call.url.endsWith("/api/admin/me")).length;
      expect(roleCalls(), "one call despite two reads").toBe(1);

      // Without credentials there is nothing to ask: the call would only produce
      // a 401 (a red console entry) and could never say "yes".
      const anonymous = createApi({ basePath: "/rc-search", getTokens: () => ({}) });
      expect(await anonymous.adminMe()).toEqual({ admin: false });
      expect(roleCalls(), "no call without credentials").toBe(1);
    } finally {
      restore();
    }
  });
});

describe("Time zone of the request (K-042)", () => {
  /** The body of a call: the filters travel there, not in the address (2.0.0). */
  function bodyOf(call: { init?: RequestInit }): Record<string, string> {
    return JSON.parse(String(call.init?.body ?? "{}")) as Record<string, string>;
  }

  it("every search names the browser's zone", async () => {
    const { calls, restore } = capture({ terms: [], tookMs: 1 });
    try {
      const api = createApi({ basePath: "/rc-search", getTokens: () => tokens });
      await api.search({ q: "invoice", after: "2026-12-03" });
      expect(bodyOf(calls[0]!).timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    } finally {
      restore();
    }
  });

  it("an explicitly named zone wins", async () => {
    const { calls, restore } = capture({ terms: [], tookMs: 1 });
    try {
      const api = createApi({ basePath: "/rc-search", getTokens: () => tokens });
      await api.search({ q: "invoice", after: "2026-12-03", timeZone: "Asia/Tokyo" });
      const body = bodyOf(calls[0]!);
      expect(body.timeZone).toBe("Asia/Tokyo");
      // The day stays a date, not a timestamp.
      expect(body.after).toBe("2026-12-03");
    } finally {
      restore();
    }
  });
});

describe("Marker of a rejected response (K-100)", () => {
  function failing(status: number, body: unknown): () => void {
    const original = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    return () => {
      globalThis.fetch = original;
    };
  }

  it("takes the code from the body onto the error", async () => {
    const restore = failing(503, { statusCode: 503, message: "The search index is not ready yet.", code: "index_building" });
    try {
      const api = createApi({ basePath: "/rc-search", getTokens: () => tokens });
      const error = await api.search({ q: "invoice" }).catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).status).toBe(503);
      expect((error as ApiError).code).toBe("index_building");
    } finally {
      restore();
    }
  });

  it("leaves out the code when the body names none", async () => {
    const restore = failing(503, { statusCode: 503, message: "The request failed." });
    try {
      const api = createApi({ basePath: "/rc-search", getTokens: () => tokens });
      const error = await api.search({ q: "invoice" }).catch((thrown: unknown) => thrown);
      expect((error as ApiError).code).toBeUndefined();
    } finally {
      restore();
    }
  });
});
