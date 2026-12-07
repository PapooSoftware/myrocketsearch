// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The name of the "administration" view on an administration page (ticket K-077).
 *
 * Not `view`: Rocket.Chat owns that key, its router removes it again when
 * loading a `/admin/…` address (measured 04.12.2026 — the address
 * therefore did not survive a reload). An own key and the hash remain;
 * `mrs=admin` is the name of the view on the page, `view=admin` means the same
 * view in the frame of the search.
 */
export const ADMIN_PAGE_VIEW_KEY = "mrs";
export const ADMIN_PAGE_VIEW_VALUE = "admin";

/**
 * Does the address name the view? Only the key, without path check — that is what
 * `showsAdminView` carries. An own function so that there is ONE answer to "does the address
 * carry the key": the writing and the withdrawal on closing ask
 * for it without knowing the path.
 */
export function addressNamesAdminView(search: string): boolean {
  try {
    return new URLSearchParams(search).get(ADMIN_PAGE_VIEW_KEY) === ADMIN_PAGE_VIEW_VALUE;
  } catch {
    return false;
  }
}

/**
 * Does the administration in the content area apply to this address (ticket K-080)?
 *
 * The view belongs to the page on which it was opened: it stands only as long as
 * the address names it and the path is the same. `openedOn === undefined` means
 * "not noted yet" — on reload and after a history jump the
 * intent comes from the address alone.
 *
 * The path carries the decision because Rocket.Chat 8.9 changes the area with
 * `pushState` and without `popstate` (measured 04.12.2026): a teardown that
 * hangs on the event alone does not happen, and the frame covers the new page.
 */
export function showsAdminView(pathname: string, search: string, openedOn: string | undefined): boolean {
  if (!/^\/admin(\/|$)/.test(pathname)) return false;
  if (openedOn !== undefined && openedOn !== pathname) return false;
  return addressNamesAdminView(search);
}
