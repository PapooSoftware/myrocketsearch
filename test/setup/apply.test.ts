// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import {
  ANCHOR_HTML,
  applySetup,
  loaderScript,
  restoreSetup,
  type BackupStore,
  type SetupBackup,
  type SetupClient,
  type SetupSetting,
} from "../../src/setup/apply.ts";

/** A Rocket.Chat that knows only the settings the test puts into it. */
class FakeRocketChat implements SetupClient {
  readonly values = new Map<string, unknown>();
  readonly writes: Array<{ id: string; value: unknown }> = [];
  /** Order of the events, so that "backup before write" is provable. */
  readonly events: string[] = [];

  constructor(initial: Record<string, unknown> = {}) {
    for (const [id, value] of Object.entries(initial)) this.values.set(id, value);
  }

  async getSetting(id: string): Promise<SetupSetting> {
    this.events.push(`read:${id}`);
    return this.values.has(id) ? { found: true, value: this.values.get(id) } : { found: false };
  }

  async setSetting(id: string, value: unknown): Promise<void> {
    this.events.push(`write:${id}`);
    this.values.set(id, value);
    this.writes.push({ id, value });
  }
}

class MemoryBackup implements BackupStore {
  backup: SetupBackup | null = null;
  writes = 0;
  /** Optional co-writer, so that the order "backup before write" is testable. */
  events?: string[];

  async read(): Promise<SetupBackup | null> {
    return this.backup;
  }

  async write(backup: SetupBackup): Promise<void> {
    this.writes += 1;
    this.events?.push("backup");
    this.backup = backup;
  }
}

const target = {
  anchorHtml: ANCHOR_HTML,
  loaderScript: loaderScript("/rc-search"),
  blockVisible: true,
};

function run(client: SetupClient, backup: BackupStore) {
  return { client, backup, target, url: "http://127.0.0.1:3000" };
}

const DELIVERY_STATE: Record<string, unknown> = {
  Layout_Home_Body: '<div id="rc-search-root"></div>',
  Layout_Home_Custom_Block_Visible: true,
  Custom_Script_Logged_In:
    "var s=document.createElement('script');s.src='/rc-search/static/loader.js';s.defer=true;document.head.appendChild(s);",
};

describe("applySetup", () => {
  it("sets exactly the three settings to the shipped defaults", async () => {
    const client = new FakeRocketChat({ Layout_Home_Body: "", Custom_Script_Logged_In: "" });
    await applySetup(run(client, new MemoryBackup()));

    expect(client.writes.map((entry) => entry.id).sort()).toEqual([
      "Custom_Script_Logged_In",
      "Layout_Home_Body",
      "Layout_Home_Custom_Block_Visible",
    ]);
    expect(client.values.get("Custom_Script_Logged_In")).toBe(DELIVERY_STATE.Custom_Script_Logged_In);
    expect(client.values.get("Layout_Home_Body")).toBe(DELIVERY_STATE.Layout_Home_Body);
    expect(client.values.get("Layout_Home_Custom_Block_Visible")).toBe(true);
  });

  it("backs up the values it found before it writes", async () => {
    const client = new FakeRocketChat({ Layout_Home_Body: "<div>old</div>", Layout_Home_Custom_Block_Visible: false });
    const backup = new MemoryBackup();
    backup.events = client.events;
    await applySetup(run(client, backup));

    // The backup happens before the first write call: otherwise the file would
    // already carry our own value and the way back would be worthless. The proof
    // is the order of the events, not the mere number of writes.
    const firstWrite = client.events.findIndex((entry) => entry.startsWith("write:"));
    const secured = client.events.indexOf("backup");
    expect(secured).toBeGreaterThan(-1);
    expect(firstWrite).toBeGreaterThan(-1);
    expect(secured).toBeLessThan(firstWrite);
    expect(backup.writes).toBe(1);

    expect(backup.backup?.settings.Layout_Home_Body).toEqual({ found: true, value: "<div>old</div>" });
    expect(backup.backup?.settings.Layout_Home_Custom_Block_Visible).toEqual({ found: true, value: false });
    // A setting that does not exist is noted as "not found".
    expect(backup.backup?.settings.Custom_Script_Logged_In).toEqual({ found: false });
    expect(backup.backup?.url).toBe("http://127.0.0.1:3000");
  });

  it("writes nothing on the second run and names the values unchanged", async () => {
    const client = new FakeRocketChat({ ...DELIVERY_STATE });
    const result = await applySetup(run(client, new MemoryBackup()));

    expect(client.writes).toEqual([]);
    expect(result.changed).toEqual([]);
    expect(result.unchanged.sort()).toEqual([
      "Custom_Script_Logged_In",
      "Layout_Home_Body",
      "Layout_Home_Custom_Block_Visible",
    ]);
  });

  it("keeps the backup of the first run", async () => {
    const backup = new MemoryBackup();
    backup.backup = {
      version: 1,
      createdAt: "2026-12-03T10:00:00.000Z",
      url: "http://127.0.0.1:3000",
      settings: { Layout_Home_Body: { found: true, value: "<div>origin</div>" } },
    };
    const client = new FakeRocketChat({ ...DELIVERY_STATE, Layout_Home_Body: "" });
    await applySetup(run(client, backup));

    // A second run must not overwrite the origin with its own intermediate
    // state, or restore would later produce the shipped defaults.
    expect(backup.writes).toBe(0);
    expect(backup.backup.settings.Layout_Home_Body).toEqual({ found: true, value: "<div>origin</div>" });
  });
});

describe("restoreSetup", () => {
  it("restores the backed-up values", async () => {
    const backup = new MemoryBackup();
    backup.backup = {
      version: 1,
      createdAt: "2026-12-03T10:00:00.000Z",
      url: "http://127.0.0.1:3000",
      settings: {
        Layout_Home_Body: { found: true, value: "<div>origin</div>" },
        Layout_Home_Custom_Block_Visible: { found: true, value: false },
        Custom_Script_Logged_In: { found: false },
      },
    };
    const client = new FakeRocketChat({ ...DELIVERY_STATE });

    const result = await restoreSetup({ client, backup });

    expect(client.values.get("Layout_Home_Body")).toBe("<div>origin</div>");
    expect(client.values.get("Layout_Home_Custom_Block_Visible")).toBe(false);
    expect(client.writes.map((entry) => entry.id)).not.toContain("Custom_Script_Logged_In");
    expect(result.restored.sort()).toEqual(["Layout_Home_Body", "Layout_Home_Custom_Block_Visible"]);
    expect(result.untouched).toEqual(["Custom_Script_Logged_In"]);
  });

  it("refuses a backup from another instance", async () => {
    // The backup names the instance it comes from. A way back onto another
    // instance would be a write with foreign values — exactly what setup is
    // meant to prevent.
    const backup = new MemoryBackup();
    backup.backup = {
      version: 1,
      createdAt: "2026-12-03T10:00:00.000Z",
      url: "http://127.0.0.1:3000",
      settings: { Layout_Home_Body: { found: true, value: "<div>origin</div>" } },
    };
    const client = new FakeRocketChat({ ...DELIVERY_STATE });

    await expect(restoreSetup({ client, backup, url: "http://other-host:3000" })).rejects.toThrow(/other-host/);
    expect(client.writes).toEqual([]);
  });

  it("restores only the three settings of the setup", async () => {
    // Whoever can write the backup file must not be able to set arbitrary
    // settings with the caller's admin session (for example Accounts_…).
    const backup = new MemoryBackup();
    backup.backup = {
      version: 1,
      createdAt: "2026-12-03T10:00:00.000Z",
      url: "http://127.0.0.1:3000",
      settings: {
        Layout_Home_Body: { found: true, value: "<div>origin</div>" },
        Accounts_RequirePasswordConfirmation: { found: true, value: false },
      },
    };
    const client = new FakeRocketChat({ ...DELIVERY_STATE });

    await expect(restoreSetup({ client, backup })).rejects.toThrow(/Accounts_RequirePasswordConfirmation/);
    expect(client.writes).toEqual([]);
  });

  it("refuses a value that is neither text nor a toggle", async () => {
    const backup = new MemoryBackup();
    backup.backup = {
      version: 1,
      createdAt: "2026-12-03T10:00:00.000Z",
      url: "http://127.0.0.1:3000",
      settings: { Layout_Home_Body: { found: true, value: { evil: true } } },
    };
    const client = new FakeRocketChat({ ...DELIVERY_STATE });

    await expect(restoreSetup({ client, backup })).rejects.toThrow(/Layout_Home_Body/);
    expect(client.writes).toEqual([]);
  });

  it("fails without a backup instead of guessing values", async () => {
    const client = new FakeRocketChat({ ...DELIVERY_STATE });
    await expect(restoreSetup({ client, backup: new MemoryBackup() })).rejects.toThrow(/setup-backup/);
    expect(client.writes).toEqual([]);
  });
});

describe("loaderScript", () => {
  it("names the base path of the service", () => {
    expect(loaderScript("/rc-search")).toContain("'/rc-search/static/loader.js'");
    expect(loaderScript("/search")).toContain("'/search/static/loader.js'");
  });
});

describe("applySetup with a backup from another instance", () => {
  it("does not write into a second instance and claims no backup", async () => {
    // Finding of the cold review: if a backup from instance A lay in the data
    // directory, the same command wrote against B — without a backup, and
    // restore then refused the way back for B.
    const backup = new MemoryBackup();
    backup.backup = {
      version: 1,
      createdAt: "2026-12-03T10:00:00.000Z",
      url: "http://127.0.0.1:3000",
      settings: { Layout_Home_Body: { found: true, value: "<div>a</div>" } },
    };
    const client = new FakeRocketChat({ ...DELIVERY_STATE, Layout_Home_Body: "" });

    await expect(
      applySetup({ client, backup, target, url: "http://other-host:3000" }),
    ).rejects.toThrow(/other-host/);
    expect(client.writes).toEqual([]);
  });
});
