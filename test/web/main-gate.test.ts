// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The rule of the direct call (card K-023): whoever opens the search page without
 * a valid login, or calls it without a parent frame via `embed=home`/`embed=overlay`,
 * is redirected to the home page with all filters — before anything of the page is
 * drawn. The standalone page stays.
 *
 * jsdom for the last block: there it is about the notice that stands instead of
 * the page when the service does not answer.
 */

import { afterEach, describe, expect, it } from "vitest";
import { ApiError } from "../../web/app/api.ts";
import {
  homeUrl,
  sessionCheck,
  showBootNotice,
  startOutcome,
  type SessionVerdict,
  type StartInput,
} from "../../web/app/gate.ts";

const tokens = { userId: "u1", token: "t1" };
const search = "?q=invoice&rooms=r1,r2&authors=mira&has=file&threads=only&sort=relevance&view=admin&embed=home";

function input(patch: Partial<StartInput> = {}): StartInput {
  return { search, embed: "home", framed: true, tokens, ...patch };
}

const verdict = (value: SessionVerdict) => async (): Promise<SessionVerdict> => value;
const never = async (): Promise<SessionVerdict> => {
  throw new Error("the login may not be checked here at all");
};

describe("homeUrl", () => {
  it("carries all filters of its own address and leaves out the display mode", () => {
    expect(homeUrl(search)).toBe(
      "/home?q=invoice&rooms=r1%2Cr2&authors=mira&has=file&threads=only&sort=relevance&view=admin",
    );
  });

  it("names only the home page without state", () => {
    expect(homeUrl("")).toBe("/home");
    expect(homeUrl("?embed=overlay")).toBe("/home");
  });

  it("keeps an explicit sort choice even when it matches the default", () => {
    // The instance's default (filters.defaultSort) is unknown at start; a choice
    // that stands in the address may not disappear as the default.
    expect(homeUrl("?q=x&sort=newest")).toBe("/home?q=x&sort=newest");
    expect(homeUrl("?q=x&sort=oldest")).toBe("/home?q=x&sort=oldest");
    expect(homeUrl("?q=x")).toBe("/home?q=x");
  });
});

describe("startOutcome", () => {
  it("redirects to the home page without a login, without checking", async () => {
    expect(await startOutcome(input({ framed: false, embed: "", tokens: {} }), never)).toEqual({
      kind: "redirect",
      url: homeUrl(search),
    });
    expect(await startOutcome(input({ framed: false, embed: "", tokens: { userId: "u1" } }), never)).toEqual({
      kind: "redirect",
      url: homeUrl(search),
    });
  });

  it("redirects on an invalid login", async () => {
    expect(await startOutcome(input({ framed: false, embed: "" }), verdict("denied"))).toEqual({
      kind: "redirect",
      url: homeUrl(search),
    });
  });

  it("redirects embed=home and embed=overlay without a parent frame", async () => {
    for (const embed of ["home", "overlay"]) {
      expect(await startOutcome(input({ embed, framed: false }), never)).toEqual({
        kind: "redirect",
        url: homeUrl(search),
      });
    }
  });

  it("shows the standalone page and embed=standalone without a parent frame", async () => {
    expect(await startOutcome(input({ embed: "", framed: false }), verdict("ok"))).toEqual({ kind: "render" });
    expect(await startOutcome(input({ embed: "standalone", framed: false }), verdict("ok"))).toEqual({
      kind: "render",
    });
  });

  it("shows a notice instead of the page when the service is unreachable", async () => {
    expect(await startOutcome(input({ framed: false, embed: "" }), verdict("unreachable"))).toEqual({
      kind: "notice",
    });
  });

  it("renders in the parent frame without a redirect and without its own check", async () => {
    // In the frame the login belongs to Rocket.Chat: a redirect would replace the
    // search with a login form, and on our own host name the login does not even
    // sit in this origin's localStorage (it arrives by message from the loader).
    // A rejected call appears as an error band.
    expect(await startOutcome(input({ framed: true, embed: "home", tokens: {} }), never)).toEqual({ kind: "render" });
    expect(await startOutcome(input({ framed: true, embed: "overlay" }), never)).toEqual({ kind: "render" });
    expect(await startOutcome(input({ framed: true, embed: "" }), never)).toEqual({ kind: "render" });
  });
});

describe("sessionCheck", () => {
  it("reports an answered check as valid", async () => {
    const check = sessionCheck(async () => ({ ok: true, userId: "u1" }));
    expect(await check()).toBe("ok");
  });

  it("counts 401 and 403 as denied", async () => {
    for (const status of [401, 403]) {
      const check = sessionCheck(async () => {
        throw new ApiError(status, "denied");
      });
      expect(await check()).toBe("denied");
    }
  });

  it("counts every other error as unreachable", async () => {
    for (const status of [500, 503, 429, 404]) {
      const check = sessionCheck(async () => {
        throw new ApiError(status, "broken");
      });
      expect(await check()).toBe("unreachable");
    }
    const offline = sessionCheck(async () => {
      throw new TypeError("Failed to fetch");
    });
    expect(await offline()).toBe("unreachable");
  });
});

describe("showBootNotice", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("shows the notice instead of the search page and offers a second attempt", () => {
    const root = document.createElement("div");
    document.body.append(root);
    let attempts = 0;
    showBootNotice(root, { text: "The service is not responding.", retry: "Try again" }, () => {
      attempts += 1;
    });

    expect(root.textContent).toContain("The service is not responding.");
    expect(root.querySelector("#rcs-q"), "no search mask").toBeNull();
    const button = root.querySelector("button");
    expect(button?.textContent).toBe("Try again");
    button?.click();
    expect(attempts).toBe(1);
  });

  it("replaces the content of the target element instead of doubling it", () => {
    const root = document.createElement("div");
    root.innerHTML = "<p>old</p>";
    document.body.append(root);
    showBootNotice(root, { text: "new", retry: "Try again" }, () => undefined);
    expect(root.textContent).not.toContain("old");
    expect(root.textContent).toContain("new");
  });
});
