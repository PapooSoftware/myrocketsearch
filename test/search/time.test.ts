// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Day boundaries in a time zone (K-042).
 *
 * The card delivers the expected values as a table: a day is the person's day,
 * not the day in UTC. Without a zone it stays UTC, and a zone that does not
 * exist is not an error message but the fallback to UTC.
 */

import { describe, expect, it } from "vitest";
import { dayEndExclusive, dayStart, resolveTimeZone } from "../../src/search/time.ts";

describe("dayStart (K-042)", () => {
  it("winter time Berlin: the day starts at 00:00 local time", () => {
    expect(dayStart("2026-12-03", "Europe/Berlin")).toBe("2026-12-02T23:00:00.000Z");
  });

  it("summer time Berlin: the day starts at 00:00 local time", () => {
    expect(dayStart("2026-07-03", "Europe/Berlin")).toBe("2026-07-02T22:00:00.000Z");
  });

  it("Tokyo lies nine hours ahead of UTC", () => {
    expect(dayStart("2026-12-03", "Asia/Tokyo")).toBe("2026-12-02T15:00:00.000Z");
  });

  it("New York lies five hours behind UTC", () => {
    expect(dayStart("2026-12-03", "America/New_York")).toBe("2026-12-03T05:00:00.000Z");
  });

  it("without a zone it stays UTC", () => {
    expect(dayStart("2026-12-03")).toBe("2026-12-03T00:00:00.000Z");
    expect(dayStart("2026-12-03", undefined)).toBe("2026-12-03T00:00:00.000Z");
  });

  it("an unknown zone falls back to UTC silently", () => {
    expect(dayStart("2026-12-03", "Mars/Olympus")).toBe("2026-12-03T00:00:00.000Z");
  });
});

describe("dayEndExclusive (K-042)", () => {
  it("the end is the start of the following day in the same zone", () => {
    expect(dayEndExclusive("2026-12-03", "Europe/Berlin")).toBe("2026-12-03T23:00:00.000Z");
  });

  it("despite summer time the named day stays fully inside", () => {
    expect(dayEndExclusive("2026-07-03", "Europe/Berlin")).toBe("2026-07-03T22:00:00.000Z");
  });

  it("the month change counts the right following day", () => {
    expect(dayEndExclusive("2026-12-31", "Europe/Berlin")).toBe("2026-12-31T23:00:00.000Z");
    expect(dayEndExclusive("2026-02-28")).toBe("2026-03-01T00:00:00.000Z");
  });

  it("in a leap year the 29 February is a day", () => {
    expect(dayEndExclusive("2028-02-28", "Europe/Berlin")).toBe("2028-02-28T23:00:00.000Z");
    expect(dayEndExclusive("2028-02-29", "Europe/Berlin")).toBe("2028-02-29T23:00:00.000Z");
  });

  it("an unknown zone falls back to UTC silently", () => {
    expect(dayEndExclusive("2026-12-03", "Mars/Olympus")).toBe("2026-12-04T00:00:00.000Z");
  });
});

describe("summer time edge case (K-042)", () => {
  it("the day of the change is 23 hours long in Berlin", () => {
    // 29.03.2026: at 02:00 local time the clock jumps to 03:00.
    const start = dayStart("2026-03-29", "Europe/Berlin");
    const end = dayEndExclusive("2026-03-29", "Europe/Berlin");
    expect(start).toBe("2026-03-28T23:00:00.000Z");
    expect(end).toBe("2026-03-29T22:00:00.000Z");
    expect((Date.parse(end) - Date.parse(start)) / 3_600_000).toBe(23);
  });

  it("the day of the set-back is 25 hours long in Berlin", () => {
    // 25.10.2026: at 03:00 local time the clock goes back to 02:00.
    const start = dayStart("2026-10-25", "Europe/Berlin");
    const end = dayEndExclusive("2026-10-25", "Europe/Berlin");
    expect(start).toBe("2026-10-24T22:00:00.000Z");
    expect(end).toBe("2026-10-25T23:00:00.000Z");
    expect((Date.parse(end) - Date.parse(start)) / 3_600_000).toBe(25);
  });
});

describe("year boundaries (K-042, review finding)", () => {
  it("years below 1000 count in UTC: Intl names no reliable local time there", () => {
    // West of UTC the day start lies in the previous year; without an era the
    // formatToParts then reads "1 BC" as year 1 and the offset is off by a year
    // (measured: -003800-01-02T04:56:02.000Z). The day stays the day.
    expect(dayStart("0001-01-01", "America/New_York")).toBe("0001-01-01T00:00:00.000Z");
    expect(dayStart("0000-01-01", "Europe/Berlin")).toBe("0000-01-01T00:00:00.000Z");
  });

  it("the last day of the year 9999 ends without an exception", () => {
    // The following day is the year 10000 and has no four-digit form. It used to
    // throw a RangeError and with it a 500 on a valid input.
    expect(dayStart("9999-12-31")).toBe("9999-12-31T00:00:00.000Z");
    expect(dayEndExclusive("9999-12-31")).toBe("9999-12-31T23:59:59.999Z");
    expect(dayEndExclusive("9999-12-31", "Europe/Berlin")).toBe("9999-12-31T23:59:59.999Z");
  });

  it("early years do not shift to 1900", () => {
    // Date.UTC maps the years 0 to 99 onto 1900 to 1999; the calendar itself
    // knows them.
    expect(dayStart("0000-01-01")).toBe("0000-01-01T00:00:00.000Z");
    expect(dayStart("0050-12-31")).toBe("0050-12-31T00:00:00.000Z");
    expect(dayEndExclusive("0050-12-31")).toBe("0051-01-01T00:00:00.000Z");
  });
});

describe("clock change at midnight (K-042, review finding)", () => {
  it("Havana jumps from 00:00 to 01:00 on 08.03.2026: the day starts with the jump", () => {
    // 00:00 local time does not exist on this day. The day starts at the first
    // moment whose local date it already is (05:00Z = 01:00 local time) —
    // not two hours earlier, that would still be 07.03.
    expect(dayStart("2026-03-08", "America/Havana")).toBe("2026-03-08T05:00:00.000Z");
    expect(dayEndExclusive("2026-03-08", "America/Havana")).toBe("2026-03-09T04:00:00.000Z");
  });

  it("Santiago jumps from 00:00 to 01:00 on 06.09.2026", () => {
    expect(dayStart("2026-09-06", "America/Santiago")).toBe("2026-09-06T04:00:00.000Z");
  });

  it("a day the zone skips is an empty day", () => {
    // Samoa skipped 30.12.2011 (change across the date line): the day starts
    // where the next one starts.
    expect(dayStart("2011-12-30", "Pacific/Apia")).toBe("2011-12-30T10:00:00.000Z");
  });
});

describe("resolveTimeZone (K-042)", () => {
  it("a name that Intl knows comes back unchanged", () => {
    expect(resolveTimeZone("Europe/Berlin")).toBe("Europe/Berlin");
    expect(resolveTimeZone("  Asia/Tokyo ")).toBe("Asia/Tokyo");
  });

  it("empty, too long and unknown are no zone name", () => {
    expect(resolveTimeZone(undefined)).toBeUndefined();
    expect(resolveTimeZone("")).toBeUndefined();
    expect(resolveTimeZone("   ")).toBeUndefined();
    expect(resolveTimeZone("Mars/Olympus")).toBeUndefined();
    expect(resolveTimeZone("A".repeat(200))).toBeUndefined();
  });

  it("a number is no zone name", () => {
    expect(resolveTimeZone("60")).toBeUndefined();
    expect(resolveTimeZone("-120")).toBeUndefined();
  });

  it("UTC is a valid name and no fallback", () => {
    expect(resolveTimeZone("UTC")).toBe("UTC");
  });

  it("the name comes back in the spelling the runtime knows", () => {
    // Two spellings of the same zone would otherwise yield two fingerprints for
    // the same window: an open cursor would be rejected under the other spelling.
    expect(resolveTimeZone("europe/berlin")).toBe("Europe/Berlin");
    expect(resolveTimeZone("asia/TOKYO")).toBe("Asia/Tokyo");
  });
});
