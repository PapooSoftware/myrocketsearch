// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German dictionary texts (context.*) as data.

/**
 * The context display under a hit (card K-040).
 *
 * The markdown component hangs on streamdown, which only loads in the browser;
 * here a stand-in takes its place. What is checked is the frame: head line with
 * number and close, one row per message with initials, name, room and time, the
 * found spot marked, the attachment as a chip and the search words that arrive
 * at the markdown component.
 */

import { h, render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ContextMessage, ContextResponse, SearchHit, SearchResponse } from "../../web/app/api.ts";
import { HitList, type ContextState } from "../../web/app/hits.tsx";
import { createTranslator } from "../../web/app/i18n.ts";

const t = createTranslator("de");

/** Sources that were passed to the markdown stand-in. */
const sources: string[] = [];

vi.mock("streamdown", () => ({
  Streamdown: (props: { children?: string }) => {
    if (typeof props.children === "string") sources.push(props.children);
    return null;
  },
}));

function message(id: string, ts: string, text: string, overrides: Partial<ContextMessage> = {}): ContextMessage {
  return {
    id,
    rid: "mrs-own-channel",
    ts,
    text,
    author: { username: "testperson", name: "Testperson" },
    hasFile: false,
    ...overrides,
  };
}

function hit(id: string): SearchHit {
  return {
    id,
    rid: "mrs-own-channel",
    roomName: "mrs-own-channel",
    author: { username: "testperson", name: "Testperson" },
    ts: "2026-11-30T10:02:00.000Z",
    snippet: "A hit",
    hasFile: false,
    isThreadReply: false,
  };
}

function contextData(): ContextResponse {
  return {
    before: [
      message("mrs-k1", "2026-11-30T10:00:00.000Z", "The invoice from yesterday"),
      message("mrs-k2", "2026-11-30T10:01:00.000Z", "Second line"),
    ],
    message: message("mrs-k3", "2026-11-30T10:02:00.000Z", "The **invoice** is open"),
    after: [message("mrs-k4", "2026-11-30T10:03:00.000Z", "Afterwards", { hasFile: true, attachmentNames: "receipt.pdf" })],
    terms: ["invoice"],
  };
}

const result: SearchResponse = {
  total: 1,
  hits: [hit("mrs-k3")],
  facets: { rooms: [], authors: [] },
  warnings: [],
  tookMs: 2,
};

let host: HTMLElement | undefined;

function show(context: ContextState, onContext = vi.fn()): HTMLElement {
  sources.length = 0;
  host = document.createElement("div");
  document.body.appendChild(host);
  render(
    h(HitList, {
      t,
      language: "de",
      result,
      context,
      onContext,
      onLoadMore: () => undefined,
      loadingMore: false,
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

describe("Context display (K-040)", () => {
  it("names the number of messages in the head line and offers close", () => {
    const element = show({ id: "mrs-k3", data: contextData() });
    const head = element.querySelector(".rcs-contexthead");
    expect(head?.textContent).toContain("Kontext · 4 Nachrichten");
    const close = head?.querySelector("button");
    expect(close?.textContent).toBe("Kontext schließen");
  });

  it("names the singular for a single message", () => {
    const data = contextData();
    data.before = [];
    data.after = [];
    const element = show({ id: "mrs-k3", data });
    expect(element.querySelector(".rcs-contexthead")?.textContent).toContain("Kontext · 1 Nachricht");
  });

  it("calls the toggle on closing", () => {
    const onContext = vi.fn();
    const element = show({ id: "mrs-k3", data: contextData() }, onContext);
    element.querySelector<HTMLButtonElement>(".rcs-contexthead button")?.click();
    expect(onContext).toHaveBeenCalledTimes(1);
  });

  it("shows initials, name, room and time per message, older ones on top", () => {
    const element = show({ id: "mrs-k3", data: contextData() });
    const rows = [...element.querySelectorAll(".rcs-contextitem")];
    expect(rows.map((row) => row.getAttribute("data-rcs-context"))).toEqual([
      "mrs-k1",
      "mrs-k2",
      "mrs-k3",
      "mrs-k4",
    ]);
    const first = rows[0];
    expect(first?.querySelector(".rcs-avatar")?.textContent).toBe("TE");
    expect(first?.querySelector(".rcs-who")?.textContent).toBe("Testperson");
    expect(first?.querySelector(".rcs-roomlink")?.textContent).toContain("mrs-own-channel");
    expect(first?.querySelector("time")?.getAttribute("datetime")).toBe("2026-11-30T10:00:00.000Z");
  });

  it("marks the found spot with a frame and a label", () => {
    const element = show({ id: "mrs-k3", data: contextData() });
    const target = element.querySelector('[data-rcs-context="mrs-k3"]');
    expect(target?.classList.contains("rcs-contextitem--target")).toBe(true);
    expect(target?.getAttribute("aria-current")).toBe("true");
    expect(target?.textContent).toContain("Diese Nachricht");
    const others = [...element.querySelectorAll(".rcs-contextitem--target")];
    expect(others).toHaveLength(1);
  });

  it("shows the attachment as a chip with its name", () => {
    const element = show({ id: "mrs-k3", data: contextData() });
    const row = element.querySelector('[data-rcs-context="mrs-k4"]');
    expect(row?.querySelector(".rcs-file")?.textContent).toContain("receipt.pdf");
    expect(element.querySelector('[data-rcs-context="mrs-k3"] .rcs-file')).toBeNull();
  });

  it("passes the search words to the markdown component and marks the term", () => {
    show({ id: "mrs-k3", data: contextData() });
    // All four messages run through the component; the found spot carries the
    // mark.
    expect(sources).toHaveLength(4);
    expect(sources).toContain("The **<mark>invoice</mark>** is open");
  });

  it("shows a notice instead of the list when the context cannot be fetched", () => {
    const element = show({ id: "mrs-k3", error: "error" });
    expect(element.querySelector(".rcs-notice--error")).not.toBeNull();
    expect(element.querySelector(".rcs-contextlist")).toBeNull();
  });

  it("shows a hint while loading", () => {
    const element = show({ id: "mrs-k3" });
    expect(element.querySelector(".rcs-context")?.textContent).toContain("Kontext");
    expect(element.querySelector(".rcs-contextlist")).toBeNull();
  });
});
