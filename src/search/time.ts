// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Day boundaries in the searcher's time zone.
 *
 * A day is the person's day, not the day in UTC. It is still computed in UTC:
 * the name of the zone (`Europe/Berlin`) comes from outside, the offset is
 * determined for the date that was asked for. A transmitted offset in minutes
 * would be wrong twice a year — that is why the name travels, not the number.
 *
 * Input from outside is no guarantee: a name `Intl` does not know falls silently
 * back to UTC. That is the same fallback as a call without a zone, so that old
 * callers and our own API stay stable.
 */

/**
 * Length of a zone name. The longest real name (`America/Argentina/…`) lies
 * below it; a longer string is no zone and does not have to run through `Intl`.
 */
const MAX_TIME_ZONE_LENGTH = 64;

/**
 * One formatter per zone. `Intl.DateTimeFormat` is expensive (measured in
 * review: around 0.1 ms per construction), and a search with a time range needs
 * several answers from the same zone. The key is a valid zone name; of those
 * there are finitely many.
 */
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const cached = formatters.get(timeZone);
  if (cached !== undefined) return cached;
  const created = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  // Fixed offsets ("+05:30") are valid too; the bound keeps the list small.
  if (formatters.size >= 200) formatters.clear();
  formatters.set(timeZone, created);
  return created;
}

/** The zone name if `Intl` knows it; otherwise `undefined` (then UTC applies). */
export function resolveTimeZone(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const name = value.trim();
  if (name.length === 0 || name.length > MAX_TIME_ZONE_LENGTH) return undefined;
  try {
    // The constructor throws a RangeError for a name the runtime does not know.
    // That is the check. What comes back is the spelling the runtime keeps:
    // `europe/berlin` and `Europe/Berlin` are the same zone and may not yield two
    // fingerprints for the same window.
    return formatterFor(name).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

/** The wall-clock time of the zone at an instant, split into fields. */
function wallClock(instant: number, timeZone: string): Record<string, string> {
  const field: Record<string, string> = {};
  for (const part of formatterFor(timeZone).formatToParts(new Date(instant))) field[part.type] = part.value;
  return field;
}

/**
 * Offset of the zone at the named instant in milliseconds (east positive).
 *
 * `Intl` delivers the wall-clock time of the zone; the difference to the UTC time
 * of the same instant is the offset. It hangs on the date, not on the session.
 */
function offsetMs(instant: number, timeZone: string): number {
  const field = wallClock(instant, timeZone);
  const wall = Date.UTC(
    Number(field.year),
    Number(field.month) - 1,
    Number(field.day),
    // `hour12: false` names midnight as "24" in some ICU builds.
    Number(field.hour) % 24,
    Number(field.minute),
    Number(field.second),
  );
  return wall - instant;
}

/** The local date of an instant (`YYYY-MM-DD`). */
function localDate(instant: number, timeZone: string): string {
  const field = wallClock(instant, timeZone);
  return `${field.year}-${field.month}-${field.day}`;
}

/**
 * The local date of an instant in the named zone (`YYYY-MM-DD`).
 *
 * For the relative date words in the search line (`today`, `yesterday`, the day
 * before): the line names only the word, the day has to be the person's day.
 * Without a known zone UTC applies, as everywhere in this module.
 */
export function localDateOf(instant: Date, timeZone?: string): string {
  const zone = resolveTimeZone(timeZone);
  if (zone === undefined) return instant.toISOString().slice(0, 10);
  return localDate(instant.getTime(), zone);
}

/**
 * Midnight of the named day in UTC.
 *
 * `Date.UTC` maps the years 0 to 99 onto 1900 to 1999; the calendar knows them.
 * Hence the detour through the setter.
 */
function utcMidnight(year: number, month: number, day: number): number {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date.getTime();
}

/**
 * The day after a date as `YYYY-MM-DD`; month and year rollover included.
 *
 * `undefined` for 9999-12-31: the next day is the year 10000 and has no
 * four-digit form. A `toISOString` on it would yield `+010000-01-01…`, whose
 * first part is no date any more — that would turn into a `RangeError` and a
 * valid input into a 500.
 */
function nextDay(date: string): string | undefined {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  const next = new Date(utcMidnight(year, month, day + 1));
  const nextYear = next.getUTCFullYear();
  if (nextYear > 9999) return undefined;
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${String(nextYear).padStart(4, "0")}-${pad(next.getUTCMonth() + 1)}-${pad(next.getUTCDate())}`;
}

/**
 * Start of the day (`00:00` local time) as a timestamp.
 *
 * Without a zone, with an unknown zone and for UTC it is the `T00:00:00.000Z` of
 * the named date.
 *
 * With a zone there are two candidates, because the offset at the assumed
 * instant and at the one computed from it can differ (the day of the DST
 * change). The day begins at the **earliest** moment whose local date it already
 * is. That covers both cases: the change at 02:00 or 03:00 (both candidates lie
 * within the day) and the change at 00:00, where there is no midnight (Havana,
 * Santiago) — then the earlier candidate still lies on the previous day and the
 * later one is the first moment of the day. If a zone skips a whole day (Samoa,
 * 2011-12-30), the day is empty: its start is the one of the day after.
 */
export function dayStart(date: string, timeZone?: string): string {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  const midnight = utcMidnight(year, month, day);
  const zone = resolveTimeZone(timeZone);
  // Below the year 1000 UTC applies: `formatToParts` names no reliable wall
  // clock there (two-digit years, and west of UTC the start of the day falls
  // into the previous year, which does not exist as year 0 in every count) —
  // the offset would be off by a year. Messages from that time are not in the
  // index; the day stays the named day.
  if (zone === undefined || year < 1000) return new Date(midnight).toISOString();
  const candidates = [
    midnight - offsetMs(midnight, zone),
    midnight - offsetMs(midnight - offsetMs(midnight, zone), zone),
  ].sort((a, b) => a - b);
  const onDay = candidates.find((instant) => localDate(instant, zone) === date);
  if (onDay !== undefined) return new Date(onDay).toISOString();
  const afterDay = candidates.find((instant) => localDate(instant, zone) > date);
  return new Date(afterDay ?? (candidates[candidates.length - 1] as number)).toISOString();
}

/**
 * Start of the next day (`00:00` local time): the exclusive end of the day.
 *
 * For the last day of the year 9999 there is no next day in four-digit form;
 * then the day ends at the last four-digit moment (`T23:59:59.999Z`). For zones
 * west of UTC that strictly speaking cuts off the last hours of the day — there
 * are no messages, and every alternative would be a timestamp with a five-digit
 * year that the index does not read as a date.
 */
export function dayEndExclusive(date: string, timeZone?: string): string {
  const next = nextDay(date);
  if (next === undefined) return `${date}T23:59:59.999Z`;
  return dayStart(next, timeZone);
}
