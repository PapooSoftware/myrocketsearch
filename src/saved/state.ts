// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The search state of a saved search: validation and key.
 *
 * The UI sends the same state that its address carries; the service validates
 * it with the same limits as the search endpoint (`src/search/routes.ts`). A
 * value the storage does not know is rejected instead of silently dropped —
 * otherwise the list would hold an entry that yields something different when
 * opened.
 *
 * The key leaves the sort order out: a change of order is the same search. Lists
 * are compared sorted, so that a different input path (facet before chip) hits
 * the same entry.
 */

import { ERROR_CODES, HttpError } from "../http/errors.ts";
import { requireDate } from "../search/query.ts";
import type { SavedScope } from "./store.ts";

/** As at the search endpoint: OpenSearch accepts nothing longer anyway. */
const MAX_QUERY_LENGTH = 512;
const MAX_FILTER_VALUES = 50;
const MAX_FILTER_VALUE_LENGTH = 200;

const THREAD_MODES = ["include", "exclude", "only"] as const;
const SORT_MODES = ["relevance", "newest", "oldest"] as const;

function textOf(value: unknown, name: string): string {
  if (value === undefined) return "";
  if (typeof value !== "string") throw new HttpError(400, `${name} must be a string.`, ERROR_CODES.invalidField);
  return value;
}

function listOf(value: unknown, name: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new HttpError(400, `${name} must be a list of strings.`, ERROR_CODES.invalidField);
  const items: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") throw new HttpError(400, `${name} must be a list of strings.`, ERROR_CODES.invalidField);
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    if (trimmed.length > MAX_FILTER_VALUE_LENGTH) {
      throw new HttpError(400, `An entry in ${name} may have at most ${MAX_FILTER_VALUE_LENGTH} characters.`, ERROR_CODES.invalidField);
    }
    if (!items.includes(trimmed)) items.push(trimmed);
    // The limit applies as soon as more than 50 values come together — as at the
    // search endpoint. If it stood after the loop, the check would be quadratic
    // in the number of body entries: a 1 MiB body would block the process for
    // seconds before the 400 arrives.
    if (items.length > MAX_FILTER_VALUES) {
      throw new HttpError(400, `${name} may contain at most ${MAX_FILTER_VALUES} entries.`, ERROR_CODES.invalidField);
    }
  }
  return items;
}

function oneOf<T extends string>(value: unknown, name: string, allowed: readonly T[], fallback: T): T {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw new HttpError(400, `${name} must be one of ${allowed.join(", ")}.`, ERROR_CODES.invalidField);
  }
  return value as T;
}

/** Reads the state from a body; throws 400 for values that yield no search. */
export function parseScope(input: unknown): SavedScope {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new HttpError(400, "Expected a state as an object.", ERROR_CODES.invalidRequest);
  }
  const body = input as Record<string, unknown>;
  const q = textOf(body.q, "q");
  if (q.length > MAX_QUERY_LENGTH) {
    throw new HttpError(400, `q may have at most ${MAX_QUERY_LENGTH} characters.`, ERROR_CODES.invalidField);
  }
  const authors = listOf(body.authors, "authors");
  const authorsFree = listOf(body.authorsFree, "authorsFree").filter((value) => authors.includes(value));
  const hasFile = body.hasFile ?? false;
  if (typeof hasFile !== "boolean") throw new HttpError(400, "hasFile must be true or false.", ERROR_CODES.invalidField);
  const after = textOf(body.after, "after");
  const before = textOf(body.before, "before");
  return {
    q,
    rooms: listOf(body.rooms, "rooms"),
    authors,
    authorsFree,
    after: after.length > 0 ? requireDate(after, "after") : "",
    before: before.length > 0 ? requireDate(before, "before") : "",
    hasFile,
    threads: oneOf(body.threads, "threads", THREAD_MODES, "include"),
    sort: oneOf(body.sort, "sort", SORT_MODES, "newest"),
  };
}

/**
 * The key of the search scope.
 *
 * Every part carries its length in front of it (`3:abc`). That makes the join
 * unambiguous even when a value contains the separator itself — a separator
 * solution would be forgeable (`rooms: ["a\u0001b"]` against
 * `rooms: ["a", "b"]` would yield the same key).
 *
 * Two items are deliberately missing: the sort order (a change of order is the
 * same search) and `authorsFree` (the free input changes only the display of the
 * chip, not the query to the index — `authors` already contains it there).
 */
export function scopeKey(scope: SavedScope): string {
  const part = (value: string): string => `${value.length}:${value}`;
  const list = (values: string[]): string => `${values.length}[${[...values].sort().map(part).join("")}`;
  return [
    part(scope.q),
    list(scope.rooms),
    list(scope.authors),
    part(scope.after),
    part(scope.before),
    part(scope.hasFile ? "file" : ""),
    part(scope.threads),
  ].join("");
}
