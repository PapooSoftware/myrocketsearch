// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The bridge from the loader into the search page (card K-020).
 *
 * The loader sends `{type:"rc-search:focus"}` to the frame; the page accepts
 * the message and passes it on as a window event that the app listens to for
 * the jump into the search line. What is checked here is the acceptance of the
 * message: origin, sender and the hand-off.
 */

import { beforeEach, describe, expect, it } from "vitest";

// The entry point of the page without `#app`: the rendering is left out, the
// message bridge comes into being all the same.
await import("../../web/app/main.tsx");

function fromParent(type: string, origin = window.location.origin): MessageEvent {
  return new MessageEvent("message", { data: { type }, origin, source: window.parent });
}

beforeEach(() => {
  document.body.innerHTML = "";
});

describe("Bridge of the results page", () => {
  it("passes the loader's focus request on as a window event", () => {
    const seen: string[] = [];
    const record = (): void => {
      seen.push("focus");
    };
    window.addEventListener("rc-search:focus", record);

    window.dispatchEvent(fromParent("rc-search:focus"));

    window.removeEventListener("rc-search:focus", record);
    expect(seen).toEqual(["focus"]);
  });

  it("does not accept the request from a foreign origin", () => {
    const seen: string[] = [];
    const record = (): void => {
      seen.push("focus");
    };
    window.addEventListener("rc-search:focus", record);

    window.dispatchEvent(fromParent("rc-search:focus", "https://foreign.example"));

    window.removeEventListener("rc-search:focus", record);
    expect(seen, "foreign pages do not set the focus").toEqual([]);
  });

  it("leaves other messages untouched", () => {
    const seen: string[] = [];
    const record = (): void => {
      seen.push("focus");
    };
    window.addEventListener("rc-search:focus", record);

    window.dispatchEvent(fromParent("rc-search:unknown"));

    window.removeEventListener("rc-search:focus", record);
    expect(seen).toEqual([]);
  });
});
