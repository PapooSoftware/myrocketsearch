// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The carrier of the search state: `history.state`, never the address.
 *
 * Until 1.1.1 the state stood in the address — of the Rocket.Chat page and of
 * the search frame alike. Every address is requested once and written into the
 * access log of every server on the way; measured on the production proxy the
 * log held each `GET /rc-search/api/search?q=…` in plain text. The consent
 * behind this service promises no content logs, so a search term must not be
 * part of any address (DSFA review, 2.0.0).
 *
 * `history.state` is the replacement: the browser keeps it per history entry,
 * it survives a reload and forward/back, and no request ever carries it.
 *
 * Caveat, measured 09.12.2026: on the Rocket.Chat page the client owns
 * `history.state` (`{path: "/home"}`) and rewrites it while booting, so a state
 * written at document start is gone a moment later. The loader therefore
 * re-asserts it (web/loader/index.ts, `ensureCarried` and the message handler);
 * never treat one write as proof that the entry still carries the state.
 *
 * This module is shared by the two bundles (web/app and web/loader): the key
 * and the list of content keys must not drift apart, or a reload would silently
 * lose the search.
 */

/** Property of `history.state` that carries the search state. */
export const STATE_KEY = "rcsSearch";

/**
 * The keys whose values carry content or people. None of them may stand in an
 * address: `q` is the search line, `rooms`/`authors` name channels and people,
 * the dates describe what someone looked for and when.
 */
export const CONTENT_KEYS = ["q", "rooms", "authors", "after", "before", "has", "threads", "sort"] as const;

/** The search state this history entry carries; `""` when it carries none. */
export function readCarried(history: History): string {
  const state = history.state as Record<string, unknown> | null;
  if (state === null || typeof state !== "object") return "";
  const carried = state[STATE_KEY];
  return typeof carried === "string" ? carried : "";
}

/**
 * Writes the search state into the current history entry (or a new one) and
 * leaves the address without content.
 *
 * `kept` names the keys that may still stand in the address — they describe the
 * view, not what is looked for: `view` (administration in the frame), `embed`
 * and `back` (the way of the frame).
 */
export function writeCarried(
  history: History,
  location: Location,
  search: string,
  push: boolean,
  kept: readonly string[] = [],
): void {
  const url = new URL(location.href);
  const params = new URLSearchParams(search);
  for (const key of CONTENT_KEYS) url.searchParams.delete(key);
  for (const key of kept) {
    const value = params.get(key);
    if (value !== null && value.length > 0) url.searchParams.set(key, value);
    else url.searchParams.delete(key);
  }
  const target = `${url.pathname}${url.search}${url.hash}`;
  const existing = history.state as Record<string, unknown> | null;
  const state = { ...(existing !== null && typeof existing === "object" ? existing : {}), [STATE_KEY]: search };
  if (push) history.pushState(state, "", target);
  else history.replaceState(state, "", target);
}

/**
 * The search state of an old link: the content keys of a query string.
 *
 * Bookmarks and chat messages carry `?q=…`. They keep working once — the
 * request that delivered them is logged anyway, that cannot be helped — and the
 * caller strips the keys from the address afterwards, so the next request of the
 * same page carries nothing.
 */
export function legacySearch(search: string): string {
  const params = new URLSearchParams(search);
  const kept = new URLSearchParams();
  for (const key of CONTENT_KEYS) {
    const value = params.get(key);
    if (value !== null && value.length > 0) kept.set(key, value);
  }
  return kept.toString();
}

/** Removes the content keys from an address; `view`, `embed` and `back` stay. */
export function stripContent(url: URL): void {
  for (const key of CONTENT_KEYS) url.searchParams.delete(key);
}

/**
 * Key in `sessionStorage` for a handoff across a document change inside one tab.
 *
 * The standalone display mode leaves the chat page for the search page; the
 * entry that the new document starts with carries no state, and the state must
 * not travel in the address. It is thus handed over here — tab-local, gone
 * after one read.
 */
export const HANDOFF_KEY = "rcsHandoffSearch";

/** Takes the handed-over state: read once, then removed. */
export function takeHandoff(storage: Storage): string {
  try {
    const value = storage.getItem(HANDOFF_KEY);
    if (value !== null) storage.removeItem(HANDOFF_KEY);
    return value ?? "";
  } catch {
    // A storage that refuses access leaves the search without state; the page
    // still opens.
    return "";
  }
}

/** Hands the state to the next document in this tab. */
export function giveHandoff(storage: Storage, search: string): void {
  try {
    if (search.length > 0) storage.setItem(HANDOFF_KEY, search);
    else storage.removeItem(HANDOFF_KEY);
  } catch {
    // Without storage the search page opens without a term.
  }
}
