// SPDX-License-Identifier: AGPL-3.0-only

import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fileBackupStore, resolveAdminAccess, resolveSetupConfig } from "../../src/setup/config.ts";
import type { SetupBackup } from "../../src/setup/apply.ts";
import type { Settings } from "../../src/config/settings.ts";

const settings = {
  rocketchat: { url: "http://rocketchat:3000" },
  server: { basePath: "/rc-search" },
} as unknown as Settings;

describe("resolveSetupConfig", () => {
  it("reads the four values from the environment and derives the loader address", () => {
    const config = resolveSetupConfig(
      {
        RCSEARCH_SETUP_URL: "http://127.0.0.1:8190",
        RCSEARCH_SETUP_ADMIN: "mrs-admin",
        RCSEARCH_SETUP_PASSWORD: "MRS-Testpasswort-2026!",
        RCSEARCH_DATA_DIR: ".yesmem/tmp/setup",
      },
      settings,
    );

    expect(config.url).toBe("http://127.0.0.1:8190");
    expect(config.admin).toBe("mrs-admin");
    expect(config.basePath).toBe("/rc-search");
    // Without an explicit statement the loader address points at the same host
    // as the instance: as a rule the proxy sits in front of both.
    expect(config.loaderUrl).toBe("http://127.0.0.1:8190/rc-search/static/loader.js");
    expect(config.backupPath.endsWith("setup-backup.json")).toBe(true);
  });

  it("takes the internal address of the instance when none of its own is set", () => {
    const config = resolveSetupConfig(
      { RCSEARCH_SETUP_ADMIN: "a", RCSEARCH_SETUP_PASSWORD: "b" },
      settings,
    );
    expect(config.url).toBe("http://rocketchat:3000");
    expect(config.loaderUrl).toBe("http://rocketchat:3000/rc-search/static/loader.js");
  });

  it("names the missing environment variable by name", () => {
    expect(() => resolveSetupConfig({ RCSEARCH_SETUP_PASSWORD: "b" }, settings)).toThrow(/RCSEARCH_SETUP_ADMIN/);
    expect(() => resolveSetupConfig({ RCSEARCH_SETUP_ADMIN: "a" }, settings)).toThrow(/RCSEARCH_SETUP_PASSWORD/);
  });

  it("writes through the database when a MongoDB administrator is named, and needs no Rocket.Chat account then", () => {
    const config = resolveSetupConfig(
      { RCSEARCH_SETUP_MONGO_URL: "mongodb://root:pw@rocketchat-db:27017/?authSource=admin", RCSEARCH_DATA_DIR: ".yesmem/tmp/setup" },
      settings,
    );

    expect(config.mongoUrl).toBe("mongodb://root:pw@rocketchat-db:27017/?authSource=admin");
    expect(config.admin).toBeUndefined();
    expect(config.password).toBeUndefined();
  });

  it("names both ways when neither is given", () => {
    expect(() => resolveSetupConfig({}, settings)).toThrow(/RCSEARCH_SETUP_MONGO_URL.*RCSEARCH_SETUP_ADMIN|RCSEARCH_SETUP_ADMIN.*RCSEARCH_SETUP_MONGO_URL/s);
  });
});

describe("fileBackupStore", () => {
  it("creates the backup readable for its owner only and never overwrites it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mrs-backup-"));
    try {
      const store = fileBackupStore(join(dir, "setup-backup.json"));
      const backup: SetupBackup = {
        version: 1,
        createdAt: "2026-12-03T10:00:00.000Z",
        url: "http://127.0.0.1:3000",
        settings: { Layout_Home_Body: { found: true, value: "<div>x</div>" } },
      };
      await store.write(backup);

      const { mode } = await stat(join(dir, "setup-backup.json"));
      expect(mode & 0o777, "permissions of the backup").toBe(0o600);
      expect(await store.read()).toEqual(backup);

      // A second run must not overwrite the origin; a failure is better here
      // than a silent loss.
      await expect(store.write(backup)).rejects.toThrow(/already exists/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reports a missing backup as null", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mrs-backup-"));
    try {
      expect(await fileBackupStore(join(dir, "missing.json")).read()).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("fileBackupStore with a broken file", () => {
  it("names the path and the way out instead of throwing a syntax error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mrs-backup-"));
    try {
      const path = join(dir, "setup-backup.json");
      await writeFile(path, '{"version":1,"url":"http://rc', { mode: 0o600 });
      await expect(fileBackupStore(path).read()).rejects.toThrow(/setup-backup\.json/);
      await expect(fileBackupStore(path).read()).rejects.toThrow(/by hand/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("resolveAdminAccess", () => {
  it("takes the personal access token from the environment", () => {
    const access = resolveAdminAccess(
      { RCSEARCH_SETUP_USER_ID: "u-admin", RCSEARCH_SETUP_TOKEN: "pat-1" },
      settings,
    );

    expect(access).toEqual({ url: "http://rocketchat:3000", userId: "u-admin", token: "pat-1" });
  });

  it("takes account and password when no token values are present", () => {
    const access = resolveAdminAccess(
      { RCSEARCH_SETUP_ADMIN: "mrs-admin", RCSEARCH_SETUP_PASSWORD: "pw", RCSEARCH_SETUP_URL: "http://127.0.0.1:8190/" },
      settings,
    );

    expect(access).toEqual({ url: "http://127.0.0.1:8190", admin: "mrs-admin", password: "pw" });
  });

  it("leaves empty values out instead of reporting them as access", () => {
    const access = resolveAdminAccess({ RCSEARCH_SETUP_ADMIN: "  ", RCSEARCH_SETUP_TOKEN: "" }, settings);

    expect(access).toEqual({ url: "http://rocketchat:3000" });
  });
});
