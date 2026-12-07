// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Sources at the agent panel (card K-022): no standing list. By default only the
 * toggle stands below the answer; the click reveals the list, and an entry jumps
 * to the hit.
 */

import { h, render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Sources } from "../../web/app/agent/panel.tsx";
import type { AgentCitation } from "../../web/app/agent/stream.ts";
import { createTranslator } from "../../web/app/i18n.ts";

const t = createTranslator("de");

const citations: AgentCitation[] = [
  { n: 1, id: "mrs-message-1", author: "Test Person One", room: "mrs-own-channel", ts: "2026-11-30T10:00:00.000Z" },
  { n: 2, id: "mrs-message-2", author: "Test Person Two", room: "mrs-own-channel", ts: "2026-11-30T11:00:00.000Z" },
  { n: 3, id: "mrs-message-3", author: "Test Person Three", room: "mrs-own-channel", ts: "2026-11-30T12:00:00.000Z" },
];

const texts = new Map([
  [1, "First text excerpt"],
  [2, "Second text excerpt"],
  [3, "Third text excerpt"],
]);

let host: HTMLElement | undefined;

/** Preact writes state changes in a microtask; drain before reading. */
async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function click(element: HTMLElement | null | undefined): Promise<void> {
  element?.click();
  await flush();
}

afterEach(() => {
  host?.remove();
  host = undefined;
});

function show(props: Partial<Parameters<typeof Sources>[0]> = {}): HTMLElement {
  host = document.createElement("div");
  document.body.appendChild(host);
  render(
    h(Sources, {
      t,
      language: "de",
      citations,
      texts,
      onJump: () => undefined,
      ...props,
    }),
    host,
  );
  return host;
}

describe("Sources below the answer", () => {
  it("shows only the toggle at first", () => {
    const element = show();
    const toggle = element.querySelector<HTMLButtonElement>(".rcs-agsrcstoggle");
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(toggle?.textContent).toContain("3");
    expect(element.querySelectorAll(".rcs-agsrc")).toHaveLength(0);
  });

  it("shows the list only on click, with name, text excerpt and time", async () => {
    const element = show();
    await click(element.querySelector<HTMLButtonElement>(".rcs-agsrcstoggle"));

    const toggle = element.querySelector<HTMLButtonElement>(".rcs-agsrcstoggle");
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    const entries = element.querySelectorAll<HTMLButtonElement>(".rcs-agsrc");
    expect(entries).toHaveLength(3);
    expect(entries[0]?.querySelector(".rcs-agwho")?.textContent).toBe("Test Person One");
    expect(entries[0]?.querySelector(".rcs-agtx")?.textContent).toBe("First text excerpt");
    expect(entries[0]?.querySelector(".rcs-agm")?.textContent).toBeTruthy();
  });

  it("jumps to the hit when an entry is clicked", async () => {
    const onJump = vi.fn();
    const element = show({ onJump });
    await click(element.querySelector<HTMLButtonElement>(".rcs-agsrcstoggle"));
    await click(element.querySelectorAll<HTMLButtonElement>(".rcs-agsrc")[1]);
    expect(onJump).toHaveBeenCalledTimes(1);
    expect(onJump.mock.calls[0]?.[0]).toMatchObject({ n: 2, id: "mrs-message-2" });
  });

  it("closes the list again", async () => {
    const element = show();
    await click(element.querySelector<HTMLButtonElement>(".rcs-agsrcstoggle"));
    const toggle = element.querySelector<HTMLButtonElement>(".rcs-agsrcstoggle");
    await click(toggle);
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(element.querySelectorAll(".rcs-agsrc")).toHaveLength(0);
  });

  it("stays away entirely without a source", () => {
    const element = show({ citations: [] });
    expect(element.querySelector(".rcs-agsrcstoggle")).toBeNull();
  });
});
