// SPDX-License-Identifier: AGPL-3.0-only

/**
 * How a person is called in the interface.
 *
 * Rocket.Chat has a setting for this: `UI_Use_Real_Name`. If it is on, the
 * display name (field `name`) comes before the username; if it is off, the
 * username appears. Without the setting, off applies — that is how Rocket.Chat
 * itself handles it.
 *
 * The decision is made at THIS place, not in every component. The sources put
 * the result into their `name` field; every display keeps reading
 * `name ?? username` and thus gets by without its own rule. The setting is read
 * at most once per minute (pattern: name resolution in src/search/query.ts): it
 * stands in the access path of every search.
 */

import type { Db } from "mongodb";

export const USE_REAL_NAME_SETTING = "UI_Use_Real_Name";
const SETTINGS_COLLECTION = "rocketchat_settings";
const DEFAULT_CACHE_SECONDS = 60;

export interface DisplayNames {
  /** Does Rocket.Chat show the display name? Without the setting: no. */
  useRealName(): Promise<boolean>;
}

/**
 * Default without wiring: the username.
 *
 * Deliberately the safe direction. If a source is built without a reader, the
 * error is visible (username where the display name should stand) instead of a
 * display name quietly appearing that the instance does not want to show at all.
 */
export const USERNAMES_ONLY: DisplayNames = { useRealName: async () => false };

/** Only for callers that fix the display name anyway (tests, tools). */
export const REAL_NAMES_ALWAYS: DisplayNames = { useRealName: async () => true };

/**
 * The name the interface shows for this person.
 *
 * With the setting switched on, the display name, and without an own name the
 * username; with the setting switched off always the username.
 */
export function personLabel(
  useRealName: boolean,
  name: string | undefined,
  username: string | undefined,
): string | undefined {
  const real = typeof name === "string" && name.length > 0 ? name : undefined;
  if (useRealName && real !== undefined) return real;
  return username;
}

export interface DisplayNamesOptions {
  /** How long a read value applies; 0 reads every time. */
  cacheSeconds?: number;
  /** Clock for the deadline; tests set it. */
  now?: () => number;
  /**
   * Reports a read error (per read attempt). Without a report, "not readable"
   * cannot be distinguished from "setting off" in operation.
   */
  report?: (message: string, error: unknown) => void;
}

/** The value of the `value` field as a switch; everything except true means off. */
function desired(doc: { value?: unknown } | null): boolean {
  const value = doc?.value;
  return value === true || value === "true";
}

/**
 * Upper bound of one read attempt.
 *
 * Without a reachable database the driver waits up to its own limit (default
 * 30 s). The search path otherwise gets by without MongoDB — the user context is
 * cached — and a display setting must not hold it up for half a minute. A
 * separate timeout lands in the `catch` below, which reports and sets the
 * fallback for the deadline.
 */
export const READ_TIMEOUT_MS = 2_000;

function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`setting not read after ${ms} ms`)), ms);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

export class MongoDisplayNames implements DisplayNames {
  readonly #db: Db;
  readonly #cacheSeconds: number;
  readonly #now: () => number;
  readonly #report: ((message: string, error: unknown) => void) | undefined;
  #known: boolean | undefined;
  #expires = 0;
  #reading: Promise<boolean> | undefined;

  constructor(db: Db, options: DisplayNamesOptions = {}) {
    this.#db = db;
    this.#cacheSeconds = Math.max(0, Math.trunc(options.cacheSeconds ?? DEFAULT_CACHE_SECONDS));
    this.#now = options.now ?? Date.now;
    this.#report = options.report;
  }

  async useRealName(): Promise<boolean> {
    if (this.#cacheSeconds > 0 && this.#known !== undefined && this.#expires > this.#now()) {
      return this.#known;
    }
    // Concurrent requests share one read: otherwise the first minute after the
    // start would trigger one query per request. Release is by identity, not in
    // the reader's `finally`: the first step (access to the collection) runs
    // before the first `await`, so its `finally` runs before the assignment
    // below — the entry would otherwise stay forever.
    const running = this.#reading ?? this.#read();
    this.#reading = running;
    const release = (): void => {
      if (this.#reading === running) this.#reading = undefined;
    };
    void running.then(release, release);
    return running;
  }

  async #read(): Promise<boolean> {
    try {
      const doc = await withDeadline(
        this.#db
          .collection<{ _id: string; value?: unknown }>(SETTINGS_COLLECTION)
          .findOne({ _id: USE_REAL_NAME_SETTING }, { projection: { value: 1 } }),
        READ_TIMEOUT_MS,
      );
      const value = desired(doc);
      this.#known = value;
      this.#expires = this.#now() + this.#cacheSeconds * 1_000;
      return value;
    } catch (error) {
      // A read error must not tip over the display: the last read value stays.
      // Without one, off applies, as without a setting.
      this.#report?.(`setting ${USE_REAL_NAME_SETTING} not readable`, error);
      // The fallback applies for the deadline like a read value. Otherwise every
      // request would carry a read attempt that waits up to the driver limit
      // (default 30 s) without a reachable database — the search path otherwise
      // gets by without MongoDB, because the user context is cached.
      this.#known = this.#known ?? false;
      this.#expires = this.#now() + this.#cacheSeconds * 1_000;
      return this.#known;
    }
  }
}
