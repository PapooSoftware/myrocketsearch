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

/** The reverse of the escaping, only to prove that the meaning survives. */
function unescapeUnicode(text: string): string {
  return text.replace(/\\u([0-9a-f]{4})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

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

describe("applySetup on an instance with its own content", () => {
  const OWN_SCRIPT = "function toggleDarkMode() { var s = 1; }\naddDarkModeToggle();";
  const OWN_BODY = "<p>Welcome to our chat</p>";

  it("keeps the operator's script unchanged and puts the loader in front", async () => {
    // Rocket.Chat wraps the whole field in one function (measured on 8.9.1:
    // window.addEventListener('Custom_Script_Logged_In', function() { <field> })).
    // A statement that throws in the operator's script therefore stops everything
    // after it — the loader too, and with it the whole magnifier.
    const client = new FakeRocketChat({ Custom_Script_Logged_In: OWN_SCRIPT, Layout_Home_Body: "" });
    await applySetup(run(client, new MemoryBackup()));

    const script = client.values.get("Custom_Script_Logged_In") as string;
    const loaderAt = script.indexOf(loaderScript("/rc-search"));
    expect(loaderAt, "the loader is in the field").toBeGreaterThan(-1);
    expect(script.indexOf(OWN_SCRIPT), "the operator's script follows it, unchanged").toBeGreaterThan(loaderAt);
    // Inside its own function, so that its `var s` cannot overwrite a variable of
    // the operator's script that shares the scope.
    expect(script).toContain(`(function(){${loaderScript("/rc-search")}})();`);
  });

  it("moves a loader that an earlier version appended to the end to the front", async () => {
    const appended = `${OWN_SCRIPT}\n(function(){${loaderScript("/rc-search")}})();`;
    const client = new FakeRocketChat({ Custom_Script_Logged_In: appended, Layout_Home_Body: "" });

    const result = await applySetup(run(client, new MemoryBackup()));

    expect(result.changed).toContain("Custom_Script_Logged_In");
    const script = client.values.get("Custom_Script_Logged_In") as string;
    expect(script.indexOf(loaderScript("/rc-search"))).toBeLessThan(script.indexOf(OWN_SCRIPT));
    expect(script.match(/\/static\/loader\.js/g), "exactly one loader, not two").toHaveLength(1);
  });

  it("writes nothing once the loader stands in front", async () => {
    const client = new FakeRocketChat({ Custom_Script_Logged_In: OWN_SCRIPT, Layout_Home_Body: "" });
    const backup = new MemoryBackup();
    await applySetup(run(client, backup));
    const writes = client.writes.length;

    const second = await applySetup(run(client, backup));

    expect(second.changed).toEqual([]);
    expect(client.writes.length).toBe(writes);
  });

  it("removes exactly the loader line again, wherever it stands", async () => {
    const client = new FakeRocketChat({ Custom_Script_Logged_In: OWN_SCRIPT, Layout_Home_Body: "" });
    const backup = new MemoryBackup();
    await applySetup(run(client, backup));

    await restoreSetup({ client, backup });

    expect(client.values.get("Custom_Script_Logged_In")).toBe(OWN_SCRIPT);
  });

  it("moves a loader in a field with Windows line endings", async () => {
    // A CRLF value pasted from a Windows editor: the loader line ends with \r, so
    // it is looked for with \r?$ — otherwise every run would add another loader.
    const appended = `// operator\r\n(function(){${loaderScript("/rc-search")}})();\r\nwindow.__own = 1;\r\n`;
    const client = new FakeRocketChat({ Custom_Script_Logged_In: appended, Layout_Home_Body: "" });
    await applySetup(run(client, new MemoryBackup()));

    const script = client.values.get("Custom_Script_Logged_In") as string;
    expect(script.match(/\/static\/loader\.js/g), "exactly one loader").toHaveLength(1);
    expect(script.indexOf("/static/loader.js")).toBeLessThan(script.indexOf("__own"));
  });

  it("keeps a directive prologue in front of the loader", async () => {
    // The field is one function body: `"use strict";` must stay the first
    // statement, or the operator's whole script silently runs non-strict.
    const own = `"use strict";\nfunction strictHelper() { return this; }`;
    const client = new FakeRocketChat({ Custom_Script_Logged_In: own, Layout_Home_Body: "" });
    await applySetup(run(client, new MemoryBackup()));

    const script = client.values.get("Custom_Script_Logged_In") as string;
    expect(script.startsWith('"use strict";')).toBe(true);
    expect(script.indexOf(loaderScript("/rc-search"))).toBeLessThan(script.indexOf("strictHelper"));
  });

  it("puts the loader in front of a comment that carries code on the same line", async () => {
    // `/* banner */code()` on one line: the line is a statement, not a prologue —
    // a throwing one would keep the loader from running.
    const own = `/*! (c) 2026 */!function(){throw new Error("boom")}();`;
    const client = new FakeRocketChat({ Custom_Script_Logged_In: own, Layout_Home_Body: "" });
    await applySetup(run(client, new MemoryBackup()));

    const script = client.values.get("Custom_Script_Logged_In") as string;
    expect(script.indexOf(loaderScript("/rc-search"))).toBeLessThan(script.indexOf("throw"));
  });

  it("keeps a block comment that closes on a later line in front", async () => {
    const own = `/*\n * own header\n */\n"use strict";\nvar a = 1;`;
    const client = new FakeRocketChat({ Custom_Script_Logged_In: own, Layout_Home_Body: "" });
    await applySetup(run(client, new MemoryBackup()));

    const script = client.values.get("Custom_Script_Logged_In") as string;
    expect(script.indexOf(loaderScript("/rc-search"))).toBeGreaterThan(script.indexOf("own header"));
    expect(script.indexOf(loaderScript("/rc-search"))).toBeLessThan(script.indexOf("var a"));
  });

  it("puts the loader in front of a block comment that never closes", async () => {
    // The field is a syntax error either way; the loader must not be buried in
    // the comment.
    const own = `/* never closed\nvar a = 1;`;
    const client = new FakeRocketChat({ Custom_Script_Logged_In: own, Layout_Home_Body: "" });
    await applySetup(run(client, new MemoryBackup()));

    const script = client.values.get("Custom_Script_Logged_In") as string;
    expect(script.indexOf(loaderScript("/rc-search"))).toBeLessThan(script.indexOf("never closed"));
  });

  it("keeps every directive of the prologue, not only 'use strict'", async () => {
    const own = `"use asm";\n"use strict";\nvar a = 1;`;
    const client = new FakeRocketChat({ Custom_Script_Logged_In: own, Layout_Home_Body: "" });
    await applySetup(run(client, new MemoryBackup()));

    const script = client.values.get("Custom_Script_Logged_In") as string;
    expect(script.indexOf('"use strict";')).toBeLessThan(script.indexOf(loaderScript("/rc-search")));
  });

  it("stays fixed with a byte order mark before the directive", async () => {
    const own = `\uFEFF"use strict";\nvar a = 1;`;
    const client = new FakeRocketChat({ Custom_Script_Logged_In: own, Layout_Home_Body: "" });
    const backup = new MemoryBackup();
    await applySetup(run(client, backup));
    const writes = client.writes.length;

    const second = await applySetup(run(client, backup));

    expect(second.changed).toEqual([]);
    expect(client.writes.length).toBe(writes);
  });

  it("keeps a directive prologue that stands behind a comment", async () => {
    // A comment above the directive does not end the prologue; the loader behind
    // it keeps the directive a directive.
    const own = `/* own header */\n// more\n"use strict";\nvar a = this;`;
    const client = new FakeRocketChat({ Custom_Script_Logged_In: own, Layout_Home_Body: "" });
    await applySetup(run(client, new MemoryBackup()));

    const script = client.values.get("Custom_Script_Logged_In") as string;
    expect(script).toContain('"use strict";');
    expect(script.indexOf('"use strict";')).toBeLessThan(script.indexOf(loaderScript("/rc-search")));
  });

  it("treats a directive with a trailing comment as a prologue", async () => {
    const own = `"use strict"; // keep this first\nvar a = 1;`;
    const client = new FakeRocketChat({ Custom_Script_Logged_In: own, Layout_Home_Body: "" });
    await applySetup(run(client, new MemoryBackup()));

    const script = client.values.get("Custom_Script_Logged_In") as string;
    expect(script.indexOf('"use strict";')).toBeLessThan(script.indexOf(loaderScript("/rc-search")));
  });

  it("stays fixed when the prologue continues over a blank line", async () => {
    const own = `"use strict";\n\n"use strict";\nvar a = 1;`;
    const client = new FakeRocketChat({ Custom_Script_Logged_In: own, Layout_Home_Body: "" });
    const backup = new MemoryBackup();
    await applySetup(run(client, backup));
    const writes = client.writes.length;

    const second = await applySetup(run(client, backup));

    expect(second.changed).toEqual([]);
    expect(client.writes.length).toBe(writes);
  });

  it("stays fixed with a directive prologue", async () => {
    const own = `"use strict";\nvar strictFlag = 1;`;
    const client = new FakeRocketChat({ Custom_Script_Logged_In: own, Layout_Home_Body: "" });
    const backup = new MemoryBackup();
    await applySetup(run(client, backup));
    const writes = client.writes.length;

    const second = await applySetup(run(client, backup));

    expect(second.changed).toEqual([]);
    expect(client.writes.length).toBe(writes);
  });

  it("removes only its own loader when a directive prologue stands in front", async () => {
    const own = `"use strict";\nvar strictFlag = 1;`;
    const client = new FakeRocketChat({ Custom_Script_Logged_In: own, Layout_Home_Body: "" });
    const backup = new MemoryBackup();
    await applySetup(run(client, backup));

    await restoreSetup({ client, backup });

    expect(client.values.get("Custom_Script_Logged_In")).toBe(own);
  });

  it("appends the anchor to an existing home body instead of replacing it", async () => {
    const client = new FakeRocketChat({ Layout_Home_Body: OWN_BODY, Custom_Script_Logged_In: "" });
    await applySetup(run(client, new MemoryBackup()));

    const body = client.values.get("Layout_Home_Body") as string;
    expect(body.startsWith(OWN_BODY)).toBe(true);
    expect(body).toContain(ANCHOR_HTML);
  });

  it("writes nothing on the second run over merged values", async () => {
    const client = new FakeRocketChat({ Custom_Script_Logged_In: OWN_SCRIPT, Layout_Home_Body: OWN_BODY });
    await applySetup(run(client, new MemoryBackup()));
    const writes = client.writes.length;

    const second = await applySetup(run(client, new MemoryBackup()));

    expect(client.writes.length).toBe(writes);
    expect(second.changed).toEqual([]);
  });

  it("replaces only its own loader when the base path changes", async () => {
    const client = new FakeRocketChat({ Custom_Script_Logged_In: OWN_SCRIPT, Layout_Home_Body: "" });
    await applySetup(run(client, new MemoryBackup()));
    await applySetup({ ...run(client, new MemoryBackup()), target: { ...target, loaderScript: loaderScript("/search") } });

    const script = client.values.get("Custom_Script_Logged_In") as string;
    expect(script).toContain(OWN_SCRIPT);
    expect(script).toContain("'/search/static/loader.js'");
    expect(script).not.toContain("'/rc-search/static/loader.js'");
  });

  it("treats an anchor the operator already placed as present", async () => {
    const placed = '<section><div id="rc-search-root" class="wide"></div></section>';
    const client = new FakeRocketChat({ ...DELIVERY_STATE, Layout_Home_Body: placed });
    await applySetup(run(client, new MemoryBackup()));

    expect(client.values.get("Layout_Home_Body")).toBe(placed);
  });
});

describe("restoreSetup", () => {
  it("removes only its own part and keeps what the operator wrote, even after the setup", async () => {
    const own = "addDarkModeToggle();";
    const client = new FakeRocketChat({ Custom_Script_Logged_In: own, Layout_Home_Body: "<p>Hi</p>" });
    const backup = new MemoryBackup();
    await applySetup(run(client, backup));
    // The operator edits the script after the setup: the way back must not undo
    // that by writing the old copy from the backup.
    const edited = (client.values.get("Custom_Script_Logged_In") as string).replace(own, `${own}\nhighlightThreads();`);
    client.values.set("Custom_Script_Logged_In", edited);

    await restoreSetup({ client, backup });

    expect(client.values.get("Custom_Script_Logged_In")).toBe(`${own}\nhighlightThreads();`);
    expect(client.values.get("Layout_Home_Body")).toBe("<p>Hi</p>");
  });

  it("removes a loader the setup wrote into a setting that did not exist", async () => {
    const backup = new MemoryBackup();
    const client = new FakeRocketChat({});
    await applySetup(run(client, backup));

    await restoreSetup({ client, backup });

    expect(client.values.get("Custom_Script_Logged_In")).toBe("");
    expect(client.values.get("Layout_Home_Body")).toBe("");
  });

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

    // Set up by a version that replaced the values: nothing of the operator is
    // left in the field, so the backed-up value is the way back.
    expect(client.values.get("Layout_Home_Body")).toBe("<div>origin</div>");
    expect(client.values.get("Layout_Home_Custom_Block_Visible")).toBe(false);
    // The script did not exist before; the loader the setup put there goes again.
    expect(client.values.get("Custom_Script_Logged_In")).toBe("");
    expect(result.restored.sort()).toEqual(["Custom_Script_Logged_In", "Layout_Home_Body", "Layout_Home_Custom_Block_Visible"]);
    expect(result.untouched).toEqual([]);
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

describe("applySetup: non-ASCII in the loader field", () => {
  const OWN = "// Kommentar für dich\nvar gruss = 'привет';"; // lang-de

  it("escapes every character outside ASCII in the field", async () => {
    // Rocket.Chat 8.9.1 announces Content-Length as content.length for
    // /scripts_<hash>.js (apps/meteor/server/lib/ui-master/inject.ts:48) — UTF-16
    // units, not bytes. Every character outside ASCII makes the response short by
    // its extra UTF-8 bytes, the browser drops the truncated bundle and no custom
    // script runs at all (production, 08.12.2026: 24 such characters, no magnifier).
    const client = new FakeRocketChat({ Custom_Script_Logged_In: OWN, Layout_Home_Body: "" });
    await applySetup(run(client, new MemoryBackup()));

    const script = client.values.get("Custom_Script_Logged_In") as string;
    expect(script).not.toMatch(/[^\x00-\x7f]/);
    expect(script).toContain("\\u00fc");
    expect(script).toContain("\\u043f");
  });

  it("keeps the text itself: escaping is only spelling", async () => {
    // Two-byte, three-byte and astral characters: the astral one becomes its
    // surrogate pair, and every escape means the same in a string or comment.
    const before = "äöü ß € 🔍 привет"; // lang-de
    const client = new FakeRocketChat({ Custom_Script_Logged_In: before, Layout_Home_Body: "" });
    await applySetup(run(client, new MemoryBackup()));

    const script = client.values.get("Custom_Script_Logged_In") as string;
    expect(unescapeUnicode(script)).toContain(before);
  });

  it("adds no escape sequence to an ASCII field", async () => {
    const ascii = "var a = 'x\\\\y';";
    const client = new FakeRocketChat({ Custom_Script_Logged_In: ascii, Layout_Home_Body: "" });
    await applySetup(run(client, new MemoryBackup()));

    const script = client.values.get("Custom_Script_Logged_In") as string;
    expect(script).toContain(ascii);
    expect(script).not.toContain("\\u");
  });

  it("keeps the meaning when a lone backslash stands before the character", async () => {
    // `"\ß"` is JavaScript's NonEscapeCharacter: the value is "ß", the backslash // lang-de
    // is dropped. Inserting the escape behind that backslash would make it
    // `"\\u00df"` — a literal backslash and the text "u00df".
    const line = 'var a = "\\ß";'; // lang-de
    const client = new FakeRocketChat({ Custom_Script_Logged_In: line, Layout_Home_Body: "" });
    await applySetup(run(client, new MemoryBackup()));

    const script = client.values.get("Custom_Script_Logged_In") as string;
    const escaped = script.split("\n").find((entry) => entry.includes("var a"));
    expect(escaped, "the line is still there").toBeDefined();
    // eslint-disable-next-line no-new-func
    expect(new Function(`${escaped as string}\nreturn a;`)()).toBe("ß"); // lang-de
  });

  it("keeps a backslash that is itself escaped", async () => {
    // `"\\ß"` carries a real backslash and then the character: both stay. // lang-de
    const line = 'var a = "\\\\ß";'; // lang-de
    const client = new FakeRocketChat({ Custom_Script_Logged_In: line, Layout_Home_Body: "" });
    await applySetup(run(client, new MemoryBackup()));

    const script = client.values.get("Custom_Script_Logged_In") as string;
    const escaped = script.split("\n").find((entry) => entry.includes("var a")) as string;
    // eslint-disable-next-line no-new-func
    expect(new Function(`${escaped}\nreturn a;`)()).toBe("\\ß"); // lang-de
  });

  it("writes nothing on the second run over an already escaped field", async () => {
    const client = new FakeRocketChat({ Custom_Script_Logged_In: OWN, Layout_Home_Body: "" });
    const backup = new MemoryBackup();
    await applySetup(run(client, backup));
    const writes = client.writes.length;

    const second = await applySetup(run(client, backup));

    expect(second.changed).toEqual([]);
    expect(client.writes.length).toBe(writes);
  });

  it("leaves the home body alone: it is HTML, not part of the script bundle", async () => {
    // The bundle carries Custom_Script_Logged_In, _Logged_Out and _On_Logout only
    // (measured on 8.9.1); escaping HTML would print "\\u00e4" instead of "ä". // lang-de
    const body = "<p>Willkommen bei uns – schön, dass du da bist</p>"; // lang-de
    const client = new FakeRocketChat({ Custom_Script_Logged_In: "", Layout_Home_Body: body });
    await applySetup(run(client, new MemoryBackup()));

    const written = client.values.get("Layout_Home_Body") as string;
    expect(written).toContain("Willkommen bei uns – schön"); // lang-de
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
