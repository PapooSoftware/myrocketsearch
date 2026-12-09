// SPDX-License-Identifier: AGPL-3.0-only

/**
 * URLs in the text of a message delivered in this run (DSFA R5, 2.0.0).
 *
 * The panel keeps every link that does not stand literally in a delivered
 * message as plain text. That only works when the extractor is neither too
 * narrow (a legitimate address stops being clickable) nor too wide (an address
 * the message never carried becomes clickable — the direction that matters for
 * the data protection review).
 */

import { describe, expect, it } from "vitest";
import { urlsInText, urlsOf } from "../../src/agent/links.ts";

describe("URLs in the text of a delivered message", () => {
  it("finds an address in running text", () => {
    expect(urlsInText("The plan lives here: https://intranet.example/plan")).toEqual([
      "https://intranet.example/plan",
    ]);
  });

  it("finds http as well as https", () => {
    expect(urlsInText("alt: http://intranet.example/a")).toEqual(["http://intranet.example/a"]);
  });

  it("cuts the punctuation of the sentence off the address", () => {
    // The message ends the sentence after the address. Kept, the period would be
    // part of the address and the renderer's href would no longer match.
    expect(urlsInText("See https://intranet.example/plan.")).toEqual(["https://intranet.example/plan"]);
    expect(urlsInText("See https://intranet.example/plan, then further")).toEqual([
      "https://intranet.example/plan",
    ]);
  });

  it("cuts an enclosing bracket off, but keeps a bracket that belongs to the address", () => {
    expect(urlsInText("See (https://intranet.example/plan) there.")).toEqual(["https://intranet.example/plan"]);
    // A closing bracket that the address itself opened belongs to it.
    expect(urlsInText("https://en.wikipedia.org/wiki/Plan_(Begriff)")).toEqual([
      "https://en.wikipedia.org/wiki/Plan_(Begriff)",
    ]);
  });

  it("cuts the emphasis the chat's own text carries", () => {
    // Message text is raw Markdown: a bold address arrives as **…**. The
    // renderer's autolink trims the same characters, so keeping them here would
    // make a delivered address look different from its href.
    expect(urlsInText("**https://intranet.example/plan**")).toEqual(["https://intranet.example/plan"]);
    expect(urlsInText("_https://intranet.example/plan_")).toEqual(["https://intranet.example/plan"]);
    expect(urlsInText("~~https://intranet.example/plan~~")).toEqual(["https://intranet.example/plan"]);
  });

  it("finds several addresses, each once", () => {
    expect(urlsInText("https://a.example/1 and https://a.example/1 and https://b.example/2")).toEqual([
      "https://a.example/1",
      "https://b.example/2",
    ]);
  });

  it("takes no address without a scheme", () => {
    // "www.example.com" becomes "http://www.example.com" in the renderer; that
    // string does not stand in the message, so it may not be clickable.
    expect(urlsInText("www.example.com and example.com/path")).toEqual([]);
  });

  it("takes no other scheme", () => {
    expect(urlsInText("mailto:plan@example.com")).toEqual([]);
  });

  it("takes nothing from text without an address", () => {
    expect(urlsInText("The plan lies in the file store.")).toEqual([]);
  });

  it("normalises the address the way the renderer's href is normalised", () => {
    // rehype-harden rebuilds every href through new URL(), so a bare host gains a
    // path, a host is lower-cased and a non-ASCII path is percent-encoded. Without
    // the same normalisation here, the two sides never meet and a delivered
    // address silently stays text.
    expect(urlsInText("See https://intranet.example.")).toEqual(["https://intranet.example/"]);
    expect(urlsInText("See https://Intranet.Example/Plan.")).toEqual(["https://intranet.example/Plan"]);
    expect(urlsInText("See https://intranet.example/\u03c0.")).toEqual([
      "https://intranet.example/%CF%80",
    ]);
  });

  it("collects the addresses of all messages, textless ones included", () => {
    expect(
      urlsOf([{ text: "Plan: https://a.example/1" }, { text: "" }, { text: "Plan: https://a.example/1" }]),
    ).toEqual(["https://a.example/1"]);
  });

  it("stays linear on a hostile text", () => {
    // The extractor runs inside the answer stream, on text a chat participant
    // wrote. A strip loop that re-scans the whole address for every closing
    // bracket is quadratic and blocks the event loop: measured 12 ms at 1 000
    // brackets and 30 s at 50 000. The bound is generous on purpose — it
    // separates linear from quadratic, it does not measure machine speed.
    const hostile = `https://a.example/${")".repeat(50_000)}`;
    const started = performance.now();
    const found = urlsInText(hostile);
    const spent = performance.now() - started;
    // The brackets enclose nothing, so they are not part of the address.
    expect(found).toEqual(["https://a.example/"]);
    expect(spent, `the trim took ${Math.round(spent)} ms`).toBeLessThan(1000);
  });
});
