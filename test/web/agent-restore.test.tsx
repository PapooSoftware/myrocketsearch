// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A saved transcript as a finished turn (ticket K-024).
 *
 * What is checked is the transition, not the presentation: question, answer text
 * and the citation numbers of the saved run become a turn without streaming. The
 * presentation itself hangs on streamdown, which only loads in the browser — that
 * is checked by own/e2e/saved-searches.spec.ts.
 */

import { describe, expect, it } from "vitest";
import { restoredTurn } from "../../web/app/agent/panel.tsx";
import type { SavedAgent } from "../../web/app/api.ts";

const saved: SavedAgent = {
  question: "How high was the invoice?",
  answer: "The invoice came to 120 Euro [1].",
  citations: [
    { n: 1, id: "mrs-message-1", author: "Test person", room: "mrs-channel" },
    { n: 2, id: "mrs-message-2", ts: "2026-11-30T10:00:00.000Z" },
  ],
  at: "2026-12-03T01:05:00.000Z",
};

describe("restoredTurn", () => {
  it("makes a finished turn out of the saved transcript", () => {
    const turn = restoredTurn(saved, 7);
    expect(turn.id).toBe(7);
    expect(turn.question).toBe("How high was the invoice?");
    expect(turn.answer).toBe("The invoice came to 120 Euro [1].");
    expect(turn.phase).toBe("done");
    expect(turn.restored).toBe(true);
    expect(turn.status).toBeUndefined();
    expect(turn.error).toBeUndefined();
  });

  it("starts without a clickable address (DSFA R5)", () => {
    // A saved answer carries no delivered messages, so nothing proves that a
    // link in it stood in the chat: the set stays empty and every link of a
    // reopened answer renders as text.
    expect(restoredTurn(saved, 2).links.size).toBe(0);
  });

  it("carries the sources as a mapping by number", () => {
    const turn = restoredTurn(saved, 1);
    expect([...turn.citations.keys()].sort()).toEqual([1, 2]);
    expect(turn.citations.get(1)).toEqual({ n: 1, id: "mrs-message-1", author: "Test person", room: "mrs-channel" });
    expect(turn.citations.get(2)?.ts).toBe("2026-11-30T10:00:00.000Z");
  });

  it("starts without text beginnings loaded later", () => {
    expect(restoredTurn(saved, 1).texts.size).toBe(0);
  });

  it("detaches itself from the stored data (no shared objects)", () => {
    const turn = restoredTurn(saved, 1);
    const citation = turn.citations.get(1);
    expect(citation).not.toBe(saved.citations[0]);
    citation!.author = "changed";
    expect(saved.citations[0]?.author).toBe("Test person");
  });

  // 2.0.0 point 3: the service withholds the text when a cited source is gone.
  const withheld: SavedAgent = {
    question: "How high was the invoice?",
    citations: [{ n: 1, id: "mrs-message-1", room: "mrs-channel" }],
    at: "2026-12-03T01:05:00.000Z",
    sourcesUnavailable: true,
  };

  it("makes a turn without text out of an answer whose sources are gone", () => {
    const turn = restoredTurn(withheld, 3);
    expect(turn.answer, "the text is not delivered").toBe("");
    expect(turn.sourcesGone).toBe(true);
    expect(turn.question).toBe("How high was the invoice?");
    expect(turn.phase).toBe("done");
  });

  it("does not mark a delivered answer as gone", () => {
    expect(restoredTurn(saved, 1).sourcesGone).toBeUndefined();
  });
});
