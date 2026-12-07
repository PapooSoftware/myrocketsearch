// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German date word 'Gestern' for language de as data.

/**
 * Date on a hit (tickets K-093, K-094).
 *
 * The day header above the list names the day; a single row must however be
 * readable on its own — while scrolling, after loading more, in a quote. It
 * therefore names the day as soon as it is not today, and ALWAYS the year
 * (K-094: "20.10. 21:50" left open which year the hit came from).
 */

import { describe, expect, it } from "vitest";
import { formatStamp } from "../../web/app/state.ts";

const now = new Date(2026, 11, 4, 12, 0, 0); // Friday, 4 December 2026, 12:00

describe("formatStamp (K-093, K-094)", () => {
  it("names only the time for today", () => {
    expect(formatStamp("2026-12-04T11:54:00.000Z", "de", now)).toMatch(/^\d{2}:\d{2}$/);
  });

  it("names yesterday in the same year with a word", () => {
    expect(formatStamp("2026-12-03T11:54:00.000Z", "de", now)).toMatch(/^Gestern \d{2}:\d{2}$/);
    expect(formatStamp("2026-12-03T11:54:00.000Z", "en", now)).toMatch(/^Yesterday \d{2}:\d{2}$/);
  });

  it("names older days with day, month AND year (K-094)", () => {
    expect(formatStamp("2026-11-13T11:54:00.000Z", "de", now)).toMatch(/^13\.11\.2026 \d{2}:\d{2}$/);
    expect(formatStamp("2026-10-20T19:50:00.000Z", "de", now)).toMatch(/^20\.10\.2026 \d{2}:\d{2}$/);
    expect(formatStamp("2026-11-13T11:54:00.000Z", "en", now)).toMatch(/^13\/11\/2026 \d{2}:\d{2}$/);
  });

  it("names another year with the year", () => {
    expect(formatStamp("2025-11-13T11:54:00.000Z", "de", now)).toMatch(/^13\.11\.2025 \d{2}:\d{2}$/);
  });

  it("names yesterday across the turn of the year with the full date", () => {
    const firstOfJanuary = new Date(2026, 0, 1, 12, 0, 0);
    expect(formatStamp("2025-12-31T11:54:00.000Z", "de", firstOfJanuary)).toMatch(
      /^31\.12\.2025 \d{2}:\d{2}$/,
    );
  });

  it("stays empty for a missing or unreadable timestamp", () => {
    expect(formatStamp(undefined, "de", now)).toBe("");
    expect(formatStamp("no-date", "de", now)).toBe("");
  });
});
