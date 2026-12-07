// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German counter band and placeholder texts as data.

/**
 * Hit counts in the agent band (K-078).
 *
 * The band above the question line used to name only messages ("12 Treffer",
 * "Frage zu diesen 0 Treffern"). For a search that hits only room topics, a zero
 * stood there next to a hit list full of room rows. K-074 made the header line
 * consistent, the band not — this test pins the shared number that both now
 * take from the same source.
 *
 * What is read is the rendered text; the band stands in the tree even when it is
 * collapsed and invisible.
 */

import { h, render } from "preact";
import { afterEach, describe, expect, it } from "vitest";
import type { Api, SearchResponse } from "../../web/app/api.ts";
import { AgentView, type AgentScope } from "../../web/app/agent/panel.tsx";
import { createTranslator } from "../../web/app/i18n.ts";
import type { Translator } from "../../web/app/i18n.ts";

const api = { context: async () => Promise.reject(new Error("not needed")) } as unknown as Api;

let host: HTMLElement | undefined;

const emptyResult: SearchResponse = { total: 0, hits: [], facets: { rooms: [], authors: [] }, warnings: [], tookMs: 1 };

function show(count: AgentScope["count"], language = "de"): HTMLElement {
  const t: Translator = createTranslator(language);
  if (host === undefined) {
    host = document.createElement("div");
    document.body.appendChild(host);
  }
  render(
    h(AgentView, {
      t,
      api,
      basePath: "",
      getTokens: () => ({ userId: "u1", token: "t1" }),
      config: { enabled: true },
      scope: {
        q: "Jahresabschluss",
        rooms: [],
        authors: [],
        after: "",
        before: "",
        hasFile: false,
        threads: "include",
        roomNames: new Map(),
        authorLabels: new Map(),
        count,
      },
      result: emptyResult,
      language,
    }),
    host,
  );
  return host;
}

function band(element: HTMLElement): string {
  return element.querySelector(".rcs-agcount")?.textContent ?? "";
}

function placeholder(element: HTMLElement): string {
  return element.querySelector<HTMLTextAreaElement>("#rcs-agent-q")?.placeholder ?? "";
}

afterEach(() => {
  if (host !== undefined) render(null, host);
  host = undefined;
  document.body.innerHTML = "";
});

describe("Hit counts in the agent band (K-078)", () => {
  it("names messages and rooms like the header line", () => {
    const element = show({ messages: 12, rooms: 2 });
    expect(band(element)).toContain("12 Nachrichten · 2 Räume");
    expect(band(element)).toContain("zu „Jahresabschluss");
  });

  it("does not say '0 Treffer' when only room rows match", () => {
    const element = show({ messages: 0, rooms: 3 });
    expect(band(element)).toContain("keine Nachrichten · 3 Räume");
    expect(band(element), "the zero as a hit count is gone").not.toContain("0 Treffer");
    expect(placeholder(element), "the placeholder names no zero either").not.toContain("0 Treffern");
    // The agent gets messages only as context (K-031): the placeholder therefore
    // promises no questions about the rooms.
    expect(placeholder(element)).toBe("Frage zu dieser Suche stellen …");
  });

  it("names the cap of the room rows", () => {
    // Five rows shown, twelve matching rooms.
    const element = show({ messages: 0, rooms: 5, roomsTotal: 12 });
    expect(band(element)).toContain("keine Nachrichten · 5 von 12 Räumen");
  });

  it("keeps the familiar wording without room rows", () => {
    expect(band(show({ messages: 12, rooms: 0 }))).toContain("12 Treffer");
    render(null, host as HTMLElement);
    document.body.innerHTML = "";
    expect(band(show({ messages: 1, rooms: 0 }))).toContain("1 Treffer");
  });

  it("the placeholder keeps naming the number of messages", () => {
    expect(placeholder(show({ messages: 12, rooms: 2 }))).toBe("Frage zu diesen 12 Treffern stellen …");
  });

  it("without hits the placeholder stays as before", () => {
    expect(placeholder(show(undefined))).toBe("Frage zu diesen 0 Treffern stellen …");
  });

  it("names both quantities in English too", () => {
    const element = show({ messages: 0, rooms: 3 }, "en");
    expect(band(element)).toContain("no messages · 3 rooms");
    expect(placeholder(element)).toBe("Ask a question about this search …");
  });
});
