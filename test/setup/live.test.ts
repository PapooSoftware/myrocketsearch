// SPDX-License-Identifier: AGPL-3.0-only

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import type { Settings } from "../../src/config/settings.ts";
import { databaseDoctorAccess, fetchServedScripts } from "../../src/setup/live.ts";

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

describe("fetchServedScripts", () => {
  /** A Rocket.Chat that serves a home page naming a bundle, and that bundle. */
  async function serve(options: { bundle: string; announced?: number; cut?: boolean }) {
    const server = createServer((request, response) => {
      if (request.url === "/home") {
        response.writeHead(200, { "Content-Type": "text/html" });
        response.end('<html><script src="/scripts_abc.js"></script></html>');
        return;
      }
      const announced = options.announced ?? Buffer.byteLength(options.bundle, "utf8");
      response.writeHead(200, { "Content-Type": "application/javascript", "Content-Length": String(announced) });
      response.end(options.bundle);
      // The production shape: Rocket.Chat announces more bytes than its UTF-8
      // body carries, and the connection ends after what it sent.
      if (options.cut === true) setTimeout(() => response.destroy(), 20);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const settings = { rocketchat: { url: `http://127.0.0.1:${port}` }, server: { basePath: "/rc-search" } } as unknown as Settings;
    return {
      settings,
      port,
      env: { RCSEARCH_SETUP_URL: `http://127.0.0.1:${port}` } as NodeJS.ProcessEnv,
      close: async () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  }

  it("reports the bytes that arrived and the length the server announced", async () => {
    // "fetch" fails with "terminated" on such a body and could not name the
    // difference; the check has to name it (production: 24 characters, 24 bytes).
    const running = await serve({ bundle: "var a = 1;\n// x", announced: 39, cut: true });
    try {
      const served = await fetchServedScripts(running.settings, running.env);

      expect(served.ok).toBe(true);
      if (!served.ok) return;
      expect(served.contentLength).toBe(39);
      expect(served.byteLength).toBe(15);
    } finally {
      await running.close();
    }
  });

  it("reports a bundle larger than the cap instead of buffering it", async () => {
    // The address comes from configuration, not from this process: a body of any
    // size must not be held in the service's memory by a check.
    const running = await serve({ bundle: "var a = 1;\n".repeat(120_000) });
    try {
      const served = await fetchServedScripts(running.settings, running.env);

      expect(served.ok).toBe(false);
      if (served.ok) return;
      expect(served.hint).toContain("larger");
    } finally {
      await running.close();
    }
  });

  it("does not follow a home page that redirects away from the instance", async () => {
    // The address of Rocket.Chat comes from configuration; a redirect must not
    // send the check to a foreign host, and an internal address that Rocket.Chat
    // redirects away from is worth naming.
    const elsewhere = await serve({ bundle: "var a = 1;" });
    const redirecting = createServer((request, response) => {
      if (request.url === "/home") {
        response.writeHead(302, { Location: `http://127.0.0.1:${elsewhere.port}/home` });
        response.end();
        return;
      }
      response.writeHead(404);
      response.end();
    });
    await new Promise<void>((resolve) => redirecting.listen(0, "127.0.0.1", resolve));
    const { port } = redirecting.address() as AddressInfo;
    const settings = { rocketchat: { url: `http://127.0.0.1:${port}` }, server: { basePath: "/rc-search" } } as unknown as Settings;
    try {
      const served = await fetchServedScripts(settings, { RCSEARCH_SETUP_URL: `http://127.0.0.1:${port}` } as NodeJS.ProcessEnv);

      expect(served.ok).toBe(false);
      if (served.ok) return;
      expect(served.hint).toContain("redirects");
    } finally {
      await new Promise<void>((resolve) => redirecting.close(() => resolve()));
      await elsewhere.close();
    }
  });

  it("does not fail when the body is longer than the announced length", async () => {
    // The measured 8.9.1 shape: Content-Length is the UTF-16 length of the field
    // content, the body is its UTF-8 bytes — the announced number is SMALLER.
    // Node cuts at it and complains about the rest; the check must still report
    // the numbers instead of "did not answer".
    const bundle = 'var a = "ää";'; // lang-de
    const running = await serve({ bundle, announced: bundle.length });
    try {
      const served = await fetchServedScripts(running.settings, running.env);

      expect(served.ok).toBe(true);
      if (!served.ok) return;
      expect(served.contentLength).toBe(bundle.length);
      expect(served.byteLength).toBe(bundle.length);
    } finally {
      await running.close();
    }
  });

  it("reports an announced length that matches the body", async () => {
    const running = await serve({ bundle: "var a = 1;" });
    try {
      const served = await fetchServedScripts(running.settings, running.env);

      expect(served.ok).toBe(true);
      if (!served.ok) return;
      expect(served.byteLength).toBe(10);
      expect(served.contentLength).toBe(10);
    } finally {
      await running.close();
    }
  });
});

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
