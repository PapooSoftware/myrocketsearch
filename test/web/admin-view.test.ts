// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Decision "show the administration in the content area or close it" (ticket K-080).
 *
 * The view belongs to the page on which it was opened. Measured on 04.12.2026,
 * Rocket.Chat 8.9 changes the area of the administration with `history.pushState`
 * and without `popstate`; until then the teardown hung on popstate alone and
 * therefore never ran. The check is a pure function here, so that the rule is
 * provable without a browser.
 */

import { describe, expect, it } from "vitest";
import { showsAdminView } from "../../web/loader/admin-view.ts";

describe("showsAdminView: the view belongs to the page on which it was opened", () => {
  it("shows the view that the address names on an administration page", () => {
    expect(showsAdminView("/admin/users", "?mrs=admin", undefined)).toBe(true);
    expect(showsAdminView("/admin/users", "?mrs=admin", "/admin/users")).toBe(true);
    expect(showsAdminView("/admin", "?mrs=admin", undefined)).toBe(true);
  });

  it("closes it as soon as the area changes — even if the address still names it", () => {
    // The case of the ticket: the change comes without popstate, and if the client
    // kept the search parameters, mrs=admin would stand on the new page.
    expect(showsAdminView("/admin/settings", "?mrs=admin", "/admin/users")).toBe(false);
    expect(showsAdminView("/admin/rooms", "?mrs=admin", "/admin/users")).toBe(false);
  });

  it("takes it along when the address no longer names it", () => {
    // Measured: the change to /admin/settings leaves no mrs trace.
    expect(showsAdminView("/admin/settings", "", "/admin/users")).toBe(false);
    expect(showsAdminView("/admin/users", "", undefined)).toBe(false);
    expect(showsAdminView("/admin/users", "?mrs=other", "/admin/users")).toBe(false);
  });

  it("does not show it outside the administration", () => {
    expect(showsAdminView("/home", "?mrs=admin", undefined)).toBe(false);
    expect(showsAdminView("/home", "?mrs=admin", "/admin/users")).toBe(false);
    expect(showsAdminView("/channel/general", "?mrs=admin", undefined)).toBe(false);
    expect(showsAdminView("/administrator", "?mrs=admin", undefined)).toBe(false);
  });
});
