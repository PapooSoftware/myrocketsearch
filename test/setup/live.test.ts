// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { databaseDoctorAccess } from "../../src/setup/live.ts";

/** A database that only answers what the test put in it. */
function fakeDb(settings: Record<string, unknown>, admins: Array<{ username: string; roles: string[] }>) {
  return {
    collection(name: string) {
      return {
        async findOne(query: { _id?: string }) {
          if (name !== "rocketchat_settings" || query._id === undefined) return null;
          return query._id in settings ? { _id: query._id, value: settings[query._id] } : null;
        },
        async countDocuments(query: { roles?: string; active?: boolean }) {
          if (name !== "users") return 0;
          return admins.filter((user) => user.roles.includes(query.roles ?? "")).length;
        },
      };
    },
  };
}

describe("databaseDoctorAccess", () => {
  it("reads Rocket.Chat's settings from its database", async () => {
    const access = databaseDoctorAccess(fakeDb({ Language: "de", Layout_Home_Custom_Block_Visible: true }, []));

    expect(await access.getSetting("Language")).toEqual({ found: true, value: "de" });
    expect(await access.getSetting("Layout_Home_Custom_Block_Visible")).toEqual({ found: true, value: true });
    expect(await access.getSetting("Missing_Setting")).toEqual({ found: false });
  });

  it("reads the administrator role from the users, not through an account of its own", async () => {
    const access = databaseDoctorAccess(fakeDb({}, [{ username: "root", roles: ["admin", "user"] }, { username: "x", roles: ["user"] }]));

    const me = await access.me();

    expect(me.ok).toBe(true);
    expect(me.username).toBe("read-only account");
    expect(me.roles).toEqual(["admin (1 account)"]);
  });

  it("reports an instance without an administrator as red", async () => {
    const me = await databaseDoctorAccess(fakeDb({}, [])).me();

    expect(me.ok).toBe(false);
    expect(me.error).toMatch(/no active account with the role admin/);
  });
});
