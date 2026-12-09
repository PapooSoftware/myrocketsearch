// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The carrier of the search state (2.0.0): `history.state`, never the address.
 *
 * The point of the module is that a search term never becomes part of a request.
 * These checks hold the three promises: writing keeps the address free of
 * content, reading finds the state of the entry, and an old link is read once.
 */

import { afterEach, describe, expect, it } from "vitest";
import {
  CONTENT_KEYS,
  HANDOFF_KEY,
  giveHandoff,
  legacySearch,
  readCarried,
  STATE_KEY,
  stripContent,
  takeHandoff,
  writeCarried,
} from "../../web/history-state.ts";

afterEach(() => {
  window.history.replaceState(null, "", "/");
  window.sessionStorage.clear();
});

describe("Writing the state", () => {
  it("keeps every content key out of the address", () => {
    writeCarried(window.history, window.location, "q=invoice&rooms=r1&authors=mira&after=2026-10-01", true);

    expect(window.location.pathname).toBe("/");
    expect(window.location.search).toBe("");
    expect(readCarried(window.history)).toBe("q=invoice&rooms=r1&authors=mira&after=2026-10-01");
  });

  it("drops content keys that an old address still carries", () => {
    window.history.replaceState(null, "", "/home?q=invoice&rooms=r1&view=admin");
    // The state that is written back names the view and nothing else.
    writeCarried(window.history, window.location, "view=admin", false, ["view"]);

    // The view stays — it names the view, not what was looked for.
    expect(window.location.search).toBe("?view=admin");
  });

  it("drops the view as well when the new state names none", () => {
    // A search that ends leaves no view behind: the administration view belongs
    // to the search that was open.
    window.history.replaceState(null, "", "/home?view=admin");
    writeCarried(window.history, window.location, "", false, ["view"]);

    expect(window.location.search).toBe("");
  });

  it("keeps only the keys the caller allows in the address", () => {
    window.history.replaceState(null, "", "/rc-search/app/?q=alt&embed=home");
    writeCarried(window.history, window.location, "q=neu&view=admin&embed=overlay&back=admin", false, [
      "view",
      "embed",
      "back",
    ]);

    const params = new URLSearchParams(window.location.search);
    expect(params.get("embed")).toBe("overlay");
    expect(params.get("view")).toBe("admin");
    expect(params.get("back")).toBe("admin");
    expect(params.get("q")).toBeNull();
    expect(readCarried(window.history)).toBe("q=neu&view=admin&embed=overlay&back=admin");
  });

  it("replaces the entry without push and creates one with push", () => {
    const before = window.history.length;
    writeCarried(window.history, window.location, "q=a", false);
    expect(window.history.length).toBe(before);
    writeCarried(window.history, window.location, "q=b", true);
    expect(window.history.length).toBe(before + 1);
  });

  it("keeps what another part of the page stored in the entry", () => {
    window.history.replaceState({ someOtherKey: "kept" }, "", "/");
    writeCarried(window.history, window.location, "q=invoice", false);

    const state = window.history.state as Record<string, unknown>;
    expect(state.someOtherKey).toBe("kept");
    expect(state[STATE_KEY]).toBe("q=invoice");
  });
});

describe("Reading the state", () => {
  it("answers empty without a carrier", () => {
    expect(readCarried(window.history)).toBe("");
  });

  it("ignores a carrier that is not text", () => {
    window.history.replaceState({ [STATE_KEY]: 42 }, "", "/");
    expect(readCarried(window.history)).toBe("");
  });
});

describe("An old link", () => {
  it("reads only the content keys", () => {
    expect(legacySearch("?q=invoice&rooms=r1&view=admin&embed=home")).toBe("q=invoice&rooms=r1");
  });

  it("answers empty for an address without content", () => {
    expect(legacySearch("?view=admin")).toBe("");
    expect(legacySearch("?q=")).toBe("");
  });

  it("strips the content keys and keeps the view", () => {
    const url = new URL("http://x/home?q=invoice&authors=mira&view=admin&embed=home");
    stripContent(url);
    expect(url.searchParams.get("view")).toBe("admin");
    expect(url.searchParams.get("embed")).toBe("home");
    expect(url.searchParams.get("q")).toBeNull();
    expect(url.searchParams.get("authors")).toBeNull();
  });

  it("covers every content key the state knows", () => {
    // A new key that carries content must be listed here, otherwise it would
    // stay in an address and end up in the log.
    expect([...CONTENT_KEYS].sort()).toEqual(
      ["after", "authors", "before", "has", "q", "rooms", "sort", "threads"].sort(),
    );
  });
});

describe("Handoff across a document change", () => {
  it("gives and takes the state once", () => {
    giveHandoff(window.sessionStorage, "q=invoice");

    expect(takeHandoff(window.sessionStorage)).toBe("q=invoice");
    // Read once: a second document must not inherit it.
    expect(takeHandoff(window.sessionStorage)).toBe("");
    expect(window.sessionStorage.getItem(HANDOFF_KEY)).toBeNull();
  });

  it("clears an older handoff when an empty state is given", () => {
    window.sessionStorage.setItem(HANDOFF_KEY, "q=alt");
    giveHandoff(window.sessionStorage, "");
    expect(takeHandoff(window.sessionStorage)).toBe("");
  });
});
