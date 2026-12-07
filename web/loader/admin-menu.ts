// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The "MyRocketSearch" entry in Rocket.Chat's administration menu (ticket K-019).
 *
 * Rocket.Chat 8.9 knows no extension interface for the administration menu.
 * The loader therefore hangs the entry onto the existing sidebar as a DOM
 * observer (measured location: own/reports/admin-menu-report.md). It copies an
 * existing entry and swaps only target, caption and icon — so that
 * size, spacing, colour and theme changes are those of the client.
 *
 * This is user interface, not a permission: the service's administration routes
 * check the role themselves (src/admin/routes.ts).
 *
 * The click opens the administration in the content area of the administration
 * page (ticket K-077), with `mrs=admin` in the address. The target of the link
 * stays in place anyway — it carries the new tab and the shared link.
 */

import { searchGlyph } from "./glyph.ts";
import { ADMIN_ENTRY_LABEL_DE, ADMIN_VIEW_LABEL_DE } from "./labels.de.ts";

/** Class by which the loader recognises its entry. */
export const ADMIN_ENTRY_CLASS = "rc-search-admin-entry";
/**
 * The mark with which the client keeps the active entry of its bar
 * (measured 8.9: class `rcx-sidebar-item--selected` plus `aria-current="page"`).
 * The entry carries both as long as the administration stands in the content area
 * (ticket K-080) — like a real area whose page is currently open.
 */
export const ADMIN_ENTRY_ACTIVE_CLASS = "rcx-sidebar-item--selected";
/** Target of the entry: the administration view in the main area of the search page. */
export const ADMIN_ENTRY_HREF = "/home?view=admin";
/** Caption of the entry. */
const ENTRY_TEXT = "MyRocketSearch";
/**
 * This many links to `/admin/…` a parent must carry to count as an
 * administration list. Measured it is 21; the threshold keeps stray links
 * (for instance the skip-link to `/admin/info#main-content`) out.
 */
const MIN_ADMIN_ITEMS = 3;

/**
 * The list of administration areas: the parent with the most links
 * to `/admin/…`, inside a navigation. Chosen by the links instead of by
 * `aria-label="Administration"`, because the caption depends on the language
 * of the interface.
 */
export function adminMenuList(doc: Document): HTMLElement | undefined {
  const counts = new Map<HTMLElement, number>();
  for (const anchor of [...doc.querySelectorAll<HTMLAnchorElement>('a[href^="/admin/"]')]) {
    const parent = anchor.parentElement;
    if (parent === null) continue;
    counts.set(parent, (counts.get(parent) ?? 0) + 1);
  }
  let best: HTMLElement | undefined;
  let bestCount = MIN_ADMIN_ITEMS - 1;
  for (const [parent, count] of counts) {
    if (count <= bestCount) continue;
    if (parent.closest("nav") === null) continue;
    // The administration sidebar is page, not content: measured it lies
    // outside of `main` (parents: div, body, html). A list in the main area
    // is a table of contents, even if it links to `/admin/…`.
    if (parent.closest("main") !== null) continue;
    best = parent;
    bestCount = count;
  }
  return best;
}

/**
 * Name of the administration view in the content area of an administration page
 * (ticket K-077): the only name the screen reader hears on the frame. Without a
 * dialog role — the view is a page, not a dialog.
 */
export function adminViewLabel(doc: Document, language?: string): string {
  const lang = (language ?? doc.documentElement.lang ?? "").toLowerCase();
  return lang.startsWith("de") ? ADMIN_VIEW_LABEL_DE : "MyRocketSearch – administration";
}

/**
 * Hint on the entry in the language of the interface. What counts is the language
 * that the service names (ticket K-030); if it is missing, the document's applies.
 */
export function adminEntryLabel(doc: Document, language?: string): string {
  const lang = (language ?? doc.documentElement.lang ?? "").toLowerCase();
  return lang.startsWith("de") ? ADMIN_ENTRY_LABEL_DE : "MyRocketSearch – open administration";
}

/**
 * Places the entry at the end of the administration list — or returns the existing
 * one. Idempotent: after a redraw of the client the node is gone and
 * is replaced exactly once; a second one that a rebuild left behind is
 * removed.
 */
export function ensureAdminEntry(doc: Document, language?: string): HTMLAnchorElement | undefined {
  const list = adminMenuList(doc);
  // The entry belongs into the document exactly once: a rebuild of the client can
  // briefly draw a second list, and our copy must not
  // stay there.
  const found = [...doc.querySelectorAll<HTMLAnchorElement>(`.${ADMIN_ENTRY_CLASS}`)];
  for (const node of found) {
    if (list === undefined || node.parentElement !== list) node.remove();
  }
  if (list === undefined) return undefined;

  const [existing, ...duplicates] = found.filter((node) => node.parentElement === list);
  if (existing !== undefined) {
    for (const duplicate of duplicates) duplicate.remove();
    // The caption depends on the language of the interface, which can change
    // without a rebuild of the list.
    const label = adminEntryLabel(doc, language);
    existing.title = label;
    existing.setAttribute("aria-label", label);
    return existing;
  }

  const items = [...list.children].filter((node): node is HTMLAnchorElement => node.tagName === "A");
  const template = items[items.length - 1];
  if (template === undefined) return undefined;

  const entry = template.cloneNode(true) as HTMLAnchorElement;
  // Otherwise the clone would bring everything the client keeps on the neighbour:
  // identifiers (then twice in the document), measuring attributes, table position and
  // ARIA references. What the entry carries, the loader sets itself.
  for (const attribute of [...entry.attributes]) {
    if (attribute.name !== "class" && attribute.name !== "href") entry.removeAttribute(attribute.name);
  }
  entry.classList.add(ADMIN_ENTRY_CLASS);
  // The last area is the active one when the administration stands on it.
  entry.classList.remove("rcx-sidebar-item--selected");
  entry.setAttribute("href", ADMIN_ENTRY_HREF);
  const icon = entry.querySelector("i");
  if (icon !== null) {
    for (const name of [...icon.classList]) {
      if (name.startsWith("rcx-icon--name-")) icon.classList.remove(name);
    }
    // Rocket.Chat draws its icons via an icon font: the character
    // stands in the element, the class is ornament. A cloned neighbour would therefore
    // bring its character along (measured: U+E020, the icon of
    // "Settings"). Our own magnifier inherits colour and size of the bar.
    icon.replaceChildren(searchGlyph(doc));
  }
  const caption = entry.querySelector<HTMLElement>("div > div");
  if (caption !== null) caption.textContent = ENTRY_TEXT;
  else {
    // Unexpected nesting (measured 03.12.2026: one level shallower, the
    // caption in a span): without its own text the entry would carry the name
    // of the neighbour and lead elsewhere. Then it carries icon and text itself.
    entry.replaceChildren(searchGlyph(doc), doc.createTextNode(ENTRY_TEXT));
  }
  const label = adminEntryLabel(doc, language);
  entry.title = label;
  entry.setAttribute("aria-label", label);

  // To the end of the list, not behind the last anchor: what the client appends
  // below the list (footer, separator) stays below the entry.
  list.appendChild(entry);
  return entry;
}

/** Takes the entry out of the list again (teardown, logout, missing role). */
export function removeAdminEntries(doc: Document): void {
  doc.querySelectorAll(`.${ADMIN_ENTRY_CLASS}`).forEach((node) => node.remove());
}

/**
 * Marks the entry as the page that currently stands (ticket K-080) — and
 * takes the marking back on closing. Both the same mark as on the
 * client's active entry: `aria-current="page"` for the screen reader, the
 * class for the colour.
 *
 * Deliberate decision (cold review, 04.12.2026): as long as the view stands,
 * the client's entry for the page beneath it carries its mark TOO — there
 * are then two `aria-current="page"` in the same navigation. Taking the mark off the
 * foreign entry would mean changing foreign DOM and restoring it exactly on
 * closing; that is more risk than benefit, and both
 * statements are correct in their reference: the client names the page, the loader the
 * view on it. The ticket demands the mark explicitly ("should" 3).
 */
export function markAdminEntryActive(doc: Document, active: boolean): void {
  for (const node of doc.querySelectorAll<HTMLElement>(`.${ADMIN_ENTRY_CLASS}`)) {
    if (active) {
      node.classList.add(ADMIN_ENTRY_ACTIVE_CLASS);
      node.setAttribute("aria-current", "page");
      continue;
    }
    node.classList.remove(ADMIN_ENTRY_ACTIVE_CLASS);
    node.removeAttribute("aria-current");
  }
}
