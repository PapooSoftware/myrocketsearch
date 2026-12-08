// SPDX-License-Identifier: AGPL-3.0-only

import { readFile, stat } from "node:fs/promises";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { installationName, parseEnvFile, type DockerResource } from "../../src/setup/init.ts";
import type { DockerDiscovery } from "../../src/setup/init-docker.ts";
import type { ReaderProbe } from "../../src/setup/init-mongo.ts";
import { describeChanges, runInit, type InitDeps, type InitIo } from "../../src/setup/init-run.ts";
import type { SettingsStore } from "../../src/setup/settings-db.ts";
import type { SetupSetting } from "../../src/setup/apply.ts";

const discovery: DockerDiscovery = {
  network: "rocketchat_internal",
  serviceName: "rocketchat",
  adminUrl: "http://172.18.0.5:3000",
  internalUrl: "http://rocketchat:3000",
  mongo: { host: "mongo", port: 27017, database: "rocketchat", replicaSet: "rs0" },
  mongoReachHost: "172.18.0.4",
  container: "rocketchat-1",
  notes: ["found via socket"],
};

const working: ReaderProbe = {
  read: { ok: true, detail: "message read" },
  write: { denied: true, code: 13 },
  changeStream: { ok: true, detail: "opened" },
};

/** A terminal that answers from a list and records every question. */
function fakeIo(answers: string[] = []): InitIo & { written: string[]; asked: string[] } {
  const written: string[] = [];
  const asked: string[] = [];
  const queue = [...answers];
  return {
    written,
    asked,
    write(line: string) {
      written.push(line);
    },
    async ask(question: string) {
      asked.push(question);
      const next = queue.shift();
      if (next === undefined) throw new Error(`no answer for: ${question}`);
      return next;
    },
    async askSecret(question: string) {
      asked.push(question);
      const next = queue.shift();
      if (next === undefined) throw new Error(`no answer for: ${question}`);
      return next;
    },
  };
}

/** Rocket.Chat's settings in its database, with only what the test put there. */
class FakeSession implements SettingsStore {
  readonly values = new Map<string, unknown>();
  readonly writes: Array<{ id: string; value: unknown }> = [];
  closed = false;

  constructor(initial: Record<string, unknown> = {}) {
    // A real instance always carries a Site_Url; init derives the loader address
    // from it, so a fake without one is not a real instance.
    for (const [id, value] of Object.entries({ Site_Url: "http://127.0.0.1:13000", ...initial })) this.values.set(id, value);
  }

  async getSetting(id: string): Promise<SetupSetting> {
    return this.values.has(id) ? { found: true, value: this.values.get(id) } : { found: false };
  }

  async setSetting(id: string, value: unknown): Promise<void> {
    this.values.set(id, value);
    this.writes.push({ id, value });
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

function deps(overrides: Partial<InitDeps> & { dir: string }): InitDeps {
  const io = fakeIo(["admin", "mongo-pw"]);
  return {
    env: {},
    io,
    interactive: true,
    version: "0.9.0",
    // A fixed installation name: most tests are about something else, and an
    // asked name would shift the answers of the fake terminal.
    name: "mrs-test",
    discover: async () => discovery,
    verifyReader: async () => working,
    createReaderUser: async () => ({ created: true, line: "read-only account mrs_search created" }),
    replicaSetName: async () => "rs0",
    openSettings: async () => new FakeSession(),
    restartContainer: async () => undefined,
    waitForRocketChat: async () => undefined,
    // No Docker socket and nothing listening: the test states its own collisions
    // and ports, so the defaults must not invent any.
    inspectResources: async () => [],
    portFree: async () => true,
    now: () => new Date("2026-12-05T12:00:00.000Z"),
    ...overrides,
  };
}

async function withDir(work: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "mrs-init-"));
  try {
    await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("describeChanges", () => {
  it("prints a secret only as 'set', never as a value", () => {
    const lines = describeChanges([
      { key: "RCSEARCH_SECRET_KEY", to: "abc", from: undefined },
      { key: "MRS_VERSION", to: "0.9.0", from: undefined },
    ]);

    expect(lines[0]).toBe("wrote RCSEARCH_SECRET_KEY (secret, newly generated)");
    expect(lines[1]).toBe("wrote MRS_VERSION=0.9.0");
  });

  it("redacts the password inside a connection string", () => {
    // The summary ends up in the terminal and often in a report; the password of
    // the reader account stood there in plain text (finding from the fresh test).
    const lines = describeChanges([
      {
        key: "RCSEARCH_MONGO_URL",
        to: "mongodb://mrs_search:s3cret@mongo:27017/rocketchat?authSource=rocketchat",
        from: undefined,
      },
    ]);

    expect(lines[0]).toContain("//***@");
    expect(lines[0]).not.toContain("s3cret");
  });
});

describe("runInit, first run", () => {
  it("writes .env with every value the compose file requires", async () => {
    await withDir(async (dir) => {
      const result = await runInit(deps({ dir }));

      const text = await readFile(join(dir, ".env"), "utf8");
      const values = parseEnvFile(text);
      expect(result.changed.length).toBeGreaterThan(0);
      for (const key of [
        "RCSEARCH_RC_NETWORK",
        "RCSEARCH_MONGO_URL",
        "RCSEARCH_MONGO_DB",
        "RCSEARCH_RC_INTERNAL_URL",
        "RCSEARCH_SETUP_URL",
        "RCSEARCH_LOADER_URL",
        "RCSEARCH_SECRET_KEY",
        "OPENSEARCH_INITIAL_ADMIN_PASSWORD",
        "RCSEARCH_INDEX_LANGUAGE",
      ]) {
        expect(values.get(key), `${key} is missing in .env`).toBeTruthy();
      }
      // MRS_VERSION is deliberately not among them: the compose template carries
      // the release number as its default, and a run from a local image would
      // otherwise pin that image's version.
      expect(values.get("MRS_VERSION")).toBeUndefined();
      expect(values.get("RCSEARCH_RC_NETWORK")).toBe("rocketchat_internal");
      expect(values.get("RCSEARCH_MONGO_DB")).toBe("rocketchat");
      // K-107: an empty instance language needs no pinned value; the schema
      // default en applies, and a stored de is not masked on an upgrade.
      expect(values.get("RCSEARCH_UI_LANGUAGE")).toBeUndefined();
      expect(values.get("RCSEARCH_MONGO_URL")).toMatch(/^mongodb:\/\/mrs_search:[0-9a-f]+@mongo:27017\/rocketchat\?replicaSet=rs0&authSource=rocketchat$/);
      // The address the run writes to is not the one that ends up in .env.
      expect(values.get("RCSEARCH_SETUP_URL")).toBe("http://rocketchat:3000");
      // No Rocket.Chat credential at all: the self check reads the database.
      expect(values.get("RCSEARCH_SETUP_TOKEN")).toBeUndefined();
      expect(values.get("RCSEARCH_SETUP_PASSWORD")).toBeUndefined();
    });
  });

  it("keeps the file readable for its owner only", async () => {
    await withDir(async (dir) => {
      await runInit(deps({ dir }));

      const mode = (await stat(join(dir, ".env"))).mode & 0o777;
      expect(mode.toString(8)).toBe("600");
    });
  });

  it("writes the three Rocket.Chat entries and reports the reader verdict", async () => {
    await withDir(async (dir) => {
      const session = new FakeSession();
      const result = await runInit(deps({ dir, openSettings: async () => session }));

      expect(session.writes.map((write) => write.id)).toEqual([
        "Layout_Home_Body",
        "Layout_Home_Custom_Block_Visible",
        "Custom_Script_Logged_In",
      ]);
      expect(result.summary.join("\n")).toMatch(/write refused: ok \(code 13\)/);
    });
  });

  it("takes the loader address and the index language from Rocket.Chat", async () => {
    await withDir(async (dir) => {
      const session = new FakeSession({ Site_Url: "https://chat.example.org/", Language: "de" });
      const result = await runInit(deps({ dir, openSettings: async () => session }));

      const values = parseEnvFile(await readFile(join(dir, ".env"), "utf8"));
      expect(values.get("RCSEARCH_LOADER_URL")).toBe("https://chat.example.org/rc-search/static/loader.js");
      expect(values.get("RCSEARCH_INDEX_LANGUAGE")).toBe("de");
      expect(values.get("RCSEARCH_UI_LANGUAGE"), "a German instance proposes a German interface").toBe("de");
      expect(result.summary.join("\n")).toMatch(/word list/);
    });
  });

  it("sends the operator to status and doctor, not into a manual rebuild", async () => {
    // K-100 builds the first index in the indexer; naming `rebuild` as the next
    // step read as "nothing works until you run this" (K-108).
    await withDir(async (dir) => {
      const result = await runInit(deps({ dir }));
      const summary = result.summary.join("\n");

      expect(summary).toMatch(/next: docker compose up -d/);
      expect(summary).toMatch(/next: docker compose exec rc-search node src\/cli\/rcsearch\.ts status/);
      expect(summary).toMatch(/next: docker compose exec rc-search node src\/cli\/rcsearch\.ts doctor/);
      expect(summary).not.toMatch(/rcsearch\.ts rebuild/);
    });
  });
});

describe("runInit, second run", () => {
  it("moves a loader an earlier version appended to the end to the front", async () => {
    // 1.0.0-1.0.2 appended the loader behind the operator's script. Rocket.Chat
    // wraps the whole field in one function, so a throwing statement above the
    // loader kept the magnifier from ever starting (production, 08.12.2026).
    await withDir(async (dir) => {
      await runInit(deps({ dir }));
      const session = new FakeSession({
        Layout_Home_Body: '<p>Welcome</p>\n<div id="rc-search-root"></div>',
        Layout_Home_Custom_Block_Visible: true,
        Custom_Script_Logged_In:
          "addDarkModeToggle();\n(function(){var s=document.createElement('script');s.src='/rc-search/static/loader.js';s.defer=true;document.head.appendChild(s);})();",
      });

      await runInit(deps({ dir, openSettings: async () => session }));

      const written = session.writes.filter((entry) => entry.id === "Custom_Script_Logged_In");
      expect(written, "the field is written once").toHaveLength(1);
      const script = written[0]?.value as string;
      expect(script.indexOf("/rc-search/static/loader.js")).toBeLessThan(script.indexOf("addDarkModeToggle();"));
    });
  });

  it("counts a loader standing in front of the operator's script as in place", async () => {
    await withDir(async (dir) => {
      await runInit(deps({ dir }));
      const before = await readFile(join(dir, ".env"), "utf8");
      const session = new FakeSession({
        Layout_Home_Body: '<p>Welcome</p>\n<div id="rc-search-root"></div>',
        Layout_Home_Custom_Block_Visible: true,
        Custom_Script_Logged_In:
          "(function(){var s=document.createElement('script');s.src='/rc-search/static/loader.js';s.defer=true;document.head.appendChild(s);})();\naddDarkModeToggle();",
      });

      const result = await runInit(deps({ dir, io: fakeIo(), discover: undefined, openSettings: async () => session }));

      expect(session.writes).toEqual([]);
      expect(result.changed).toEqual([]);
      expect(await readFile(join(dir, ".env"), "utf8")).toBe(before);
      expect(result.summary.join("\n")).toMatch(/entries already in place/);
    });
  });

  it("changes nothing and asks nothing when the installation is complete", async () => {
    await withDir(async (dir) => {
      await runInit(deps({ dir }));
      const before = await readFile(join(dir, ".env"), "utf8");

      const io = fakeIo();
      const session = new FakeSession();
      const result = await runInit(
        deps({
          dir,
          io,
          interactive: true,
          // The second run reads the addresses from .env and needs no question.
          discover: undefined,
          openSettings: async () => {
            for (const [id, value] of [
              ["Layout_Home_Body", '<div id="rc-search-root"></div>'],
              ["Layout_Home_Custom_Block_Visible", true],
              [
                "Custom_Script_Logged_In",
                "var s=document.createElement('script');s.src='/rc-search/static/loader.js';s.defer=true;document.head.appendChild(s);",
              ],
            ] as Array<[string, unknown]>) {
              session.values.set(id, value);
            }
            return session;
          },
        }),
      );

      expect(result.changed).toEqual([]);
      expect(io.asked).toEqual([]);
      expect(await readFile(join(dir, ".env"), "utf8")).toBe(before);
      expect(session.writes).toEqual([]);
      expect(result.summary.at(-1)).toMatch(/nothing to change/i);
    });
  });

  it("keeps the generated secrets it wrote the first time", async () => {
    await withDir(async (dir) => {
      await runInit(deps({ dir }));
      const first = parseEnvFile(await readFile(join(dir, ".env"), "utf8"));

      await runInit(
        deps({
          dir,
          discover: undefined,
          io: fakeIo(),
          openSettings: async () => new FakeSession({
            Layout_Home_Body: '<div id="rc-search-root"></div>',
            Layout_Home_Custom_Block_Visible: true,
            Custom_Script_Logged_In:
              "var s=document.createElement('script');s.src='/rc-search/static/loader.js';s.defer=true;document.head.appendChild(s);",
          }),
        }),
      );
      const second = parseEnvFile(await readFile(join(dir, ".env"), "utf8"));

      expect(second.get("RCSEARCH_SECRET_KEY")).toBe(first.get("RCSEARCH_SECRET_KEY"));
      expect(second.get("OPENSEARCH_INITIAL_ADMIN_PASSWORD")).toBe(first.get("OPENSEARCH_INITIAL_ADMIN_PASSWORD"));
      expect(second.get("RCSEARCH_MONGO_URL")).toBe(first.get("RCSEARCH_MONGO_URL"));
    });
  });

  it("corrects a value the installation contradicts, and says so", async () => {
    await withDir(async (dir) => {
      await writeFile(join(dir, ".env"), "RCSEARCH_RC_NETWORK=old_net\nRCSEARCH_SECRET_KEY=keep-me\n", { mode: 0o600 });

      const result = await runInit(deps({ dir }));

      const values = parseEnvFile(await readFile(join(dir, ".env"), "utf8"));
      expect(values.get("RCSEARCH_RC_NETWORK")).toBe("rocketchat_internal");
      expect(values.get("RCSEARCH_SECRET_KEY")).toBe("keep-me");
      expect(result.changed.map((change) => change.key)).toContain("RCSEARCH_RC_NETWORK");
    });
  });

  it("leaves an empty interface-language line alone, so a stored de survives", async () => {
    await withDir(async (dir) => {
      // deploy/env.example ships the key with an empty value; a download of it
      // must not turn into a pin of en that masks a stored de.
      await writeFile(join(dir, ".env"), "RCSEARCH_UI_LANGUAGE=\n", { mode: 0o600 });

      const result = await runInit(deps({ dir }));

      const values = parseEnvFile(await readFile(join(dir, ".env"), "utf8"));
      expect(values.get("RCSEARCH_UI_LANGUAGE")).toBe("");
      expect(result.changed.map((change) => change.key)).not.toContain("RCSEARCH_UI_LANGUAGE");
    });
  });

  it("fills the empty line with de for a German instance", async () => {
    await withDir(async (dir) => {
      await writeFile(join(dir, ".env"), "RCSEARCH_UI_LANGUAGE=\n", { mode: 0o600 });
      const session = new FakeSession({ Site_Url: "https://chat.example.org/", Language: "de" });

      await runInit(deps({ dir, openSettings: async () => session }));

      const values = parseEnvFile(await readFile(join(dir, ".env"), "utf8"));
      expect(values.get("RCSEARCH_UI_LANGUAGE")).toBe("de");
    });
  });
});

describe("runInit, missing answers", () => {
  it("names the variable a non-interactive run is missing", async () => {
    await withDir(async (dir) => {
      await expect(
        runInit(deps({ dir, interactive: false, io: fakeIo(), env: {} })),
      ).rejects.toThrow(/MRS_INIT_MONGO_ADMIN_PASSWORD/);
    });
  });

  it("takes every answer from the environment in non-interactive mode", async () => {
    await withDir(async (dir) => {
      const result = await runInit(
        deps({
          dir,
          interactive: false,
          io: fakeIo(),
          env: {
            MRS_INIT_MONGO_ADMIN_USER: "admin",
            MRS_INIT_MONGO_ADMIN_PASSWORD: "mongo-pw",
          },
        }),
      );

      const values = parseEnvFile(await readFile(join(dir, ".env"), "utf8"));
      expect(result.changed.length).toBeGreaterThan(0);
      expect(values.get("RCSEARCH_MONGO_URL")).toMatch(/^mongodb:\/\/mrs_search:/);
    });
  });

  it("stops with the failing condition when the reader account does not fit", async () => {
    await withDir(async (dir) => {
      await expect(
        runInit(
          deps({
            dir,
            interactive: false,
            io: fakeIo(),
            verifyReader: async () => ({ ...working, write: { denied: false } }),
            env: {
              MRS_INIT_MONGO_ADMIN_USER: "admin",
              MRS_INIT_MONGO_ADMIN_PASSWORD: "mongo-pw",
            },
          }),
        ),
      ).rejects.toThrow(/write refused: FAILED/);
    });
  });
});

describe("runInit without a Docker socket", () => {
  it("asks for the addresses instead of guessing them", async () => {
    await withDir(async (dir) => {
      const io = fakeIo([
        "180.0.0.1:3000", // Rocket.Chat, reachable address
        "rocketchat_internal", // network
        "rocketchat", // database
        "rs0", // replica set
        "http://rocketchat:3000", // internal address
        "mongo:27017", // MongoDB as this run reaches it
        "admin",
        "mongo-pw",
      ]);

      const result = await runInit(deps({ dir, io, discover: undefined }));

      expect(io.asked.length).toBe(8);
      const values = parseEnvFile(await readFile(join(dir, ".env"), "utf8"));
      expect(values.get("RCSEARCH_RC_NETWORK")).toBe("rocketchat_internal");
      expect(values.get("RCSEARCH_RC_INTERNAL_URL")).toBe("http://rocketchat:3000");
      expect(result.changed.length).toBeGreaterThan(0);
    });
  });
});

describe("runInit against an .env copied from the example", () => {
  it("fills the empty values instead of calling them present", async () => {
    // deploy/env.example ships every key with an empty value; docs/install.md
    // tells operators to start .env from it. Comparing raw strings treated that
    // as "already set", generated nothing and reported "nothing to change" while
    // compose refused to start.
    await withDir(async (dir) => {
      await writeFile(
        join(dir, ".env"),
        "MRS_VERSION=0.9.0\nRCSEARCH_SECRET_KEY=\nOPENSEARCH_INITIAL_ADMIN_PASSWORD=\nRCSEARCH_SETUP_USER_ID=\nRCSEARCH_SETUP_TOKEN=\nRCSEARCH_LOADER_URL=\n",
        { mode: 0o600 },
      );

      const result = await runInit(deps({ dir }));

      const values = parseEnvFile(await readFile(join(dir, ".env"), "utf8"));
      expect(values.get("RCSEARCH_SECRET_KEY")).not.toBe("");
      expect(values.get("OPENSEARCH_INITIAL_ADMIN_PASSWORD")).not.toBe("");
      expect(values.get("RCSEARCH_LOADER_URL")).toBe("http://127.0.0.1:13000/rc-search/static/loader.js");
      expect(result.changed.length).toBeGreaterThan(0);
    });
  });

  it("removes the plaintext administrative password of the old model", async () => {
    await withDir(async (dir) => {
      await writeFile(
        join(dir, ".env"),
        "RCSEARCH_SETUP_ADMIN=mrs-admin\nRCSEARCH_SETUP_PASSWORD=cleartext-pw\n",
        { mode: 0o600 },
      );

      const result = await runInit(deps({ dir }));

      const text = await readFile(join(dir, ".env"), "utf8");
      expect(text).not.toContain("cleartext-pw");
      expect(text).not.toContain("RCSEARCH_SETUP_PASSWORD");
      expect(result.summary.join("\n")).toMatch(/removed RCSEARCH_SETUP_PASSWORD/);
    });
  });
});

describe("runInit and an existing read-only account", () => {
  it("lets a fresh run create the account but not take one over", async () => {
    await withDir(async (dir) => {
      const seen: Array<boolean | undefined> = [];
      await runInit(
        deps({
          dir,
          createReaderUser: async (options) => {
            seen.push(options.takeOver);
            return { created: true, line: "read-only account mrs_search created" };
          },
        }),
      );

      expect(seen).toEqual([false]);
    });
  });

  it("lets --overwrite take the account over", async () => {
    await withDir(async (dir) => {
      const seen: Array<boolean | undefined> = [];
      await runInit(
        deps({
          dir,
          overwrite: true,
          createReaderUser: async (options) => {
            seen.push(options.takeOver);
            return { created: false, line: "read-only account mrs_search already existed - password reset to the generated value" };
          },
        }),
      );

      expect(seen).toEqual([true]);
    });
  });

  it("lets the installation that holds the credential repair its own account", async () => {
    await withDir(async (dir) => {
      await runInit(deps({ dir }));
      const seen: Array<boolean | undefined> = [];
      let repaired = false;
      await runInit(
        deps({
          dir,
          io: fakeIo(["admin", "mongo-pw"]),
          // The stored account no longer fits, at every address this run reaches:
          // the run that holds it repairs it.
          verifyReader: async () => (repaired ? working : { ...working, read: { ok: false, detail: "Authentication failed." } }),
          createReaderUser: async (options) => {
            seen.push(options.takeOver);
            repaired = true;
            return { created: false, line: "read-only account mrs_search already existed - password reset to the generated value" };
          },
        }),
      );

      expect(seen).toEqual([true]);
    });
  });

  it("stops a fresh run when the account belongs to another installation, and writes nothing", async () => {
    await withDir(async (dir) => {
      await expect(
        runInit(
          deps({
            dir,
            createReaderUser: async () => {
              throw new Error("the read-only account mrs_search already exists on rocketchat; … --overwrite …");
            },
          }),
        ),
      ).rejects.toThrow(/already exists on rocketchat/);

      await expect(readFile(join(dir, ".env"), "utf8")).rejects.toThrow(/ENOENT/);
    });
  });
});

describe("runInit with a host it cannot resolve", () => {
  it("keeps the stored connection and says the check did not run", async () => {
    await withDir(async (dir) => {
      await runInit(deps({ dir }));
      const before = parseEnvFile(await readFile(join(dir, ".env"), "utf8")).get("RCSEARCH_MONGO_URL");
      let created = 0;
      const io = fakeIo();
      const result = await runInit(
        deps({
          dir,
          discover: undefined,
          io,
          // The name `mongo` does not resolve here; that is no fault of the account.
          verifyReader: async () => ({
            read: { ok: false, detail: "getaddrinfo EAI_AGAIN mongo" },
            write: { denied: false, detail: "getaddrinfo EAI_AGAIN mongo" },
            changeStream: { ok: false, detail: "getaddrinfo EAI_AGAIN mongo" },
          }),
          createReaderUser: async () => {
            created += 1;
            return { created: true, line: "should not happen" };
          },
          openSettings: async () => new FakeSession({
            Layout_Home_Body: '<div id="rc-search-root"></div>',
            Layout_Home_Custom_Block_Visible: true,
            Custom_Script_Logged_In:
              "var s=document.createElement('script');s.src='/rc-search/static/loader.js';s.defer=true;document.head.appendChild(s);",
          }),
        }),
      );

      const after = parseEnvFile(await readFile(join(dir, ".env"), "utf8")).get("RCSEARCH_MONGO_URL");
      expect(after).toBe(before);
      expect(created).toBe(0);
      // K-108: nothing was measured, so no verdict about the account — and no
      // question either: without the socket there is no address to retry through.
      expect(result.summary.join("\n")).toMatch(/read: not checked \(getaddrinfo EAI_AGAIN mongo\)/);
      expect(result.summary.join("\n")).not.toMatch(/FAILED/);
      expect(io.asked).not.toContain("MongoDB as this run reaches it (host:port)");
      // And the closing line may not turn "nothing was measured" into a verdict
      // about the installation.
      expect(result.summary.join("\n")).not.toMatch(/and the installation fits it/);
      // And it names the check that can settle the open question.
      expect(result.summary.join("\n")).toMatch(/was not checked[\s\S]*rcsearch\.ts doctor/);
    });
  });

  it("does not call a fresh account broken when its proof could not run", async () => {
    await withDir(async (dir) => {
      await expect(
        runInit(deps({ dir, verifyReader: async () => ({ unreachable: "getaddrinfo EAI_AGAIN mongo" }) })),
      ).rejects.toThrow(/could not be checked/);
    });
  });

  it("prints the address it tried without control characters and with a usable port", async () => {
    // MRS_INIT_MONGO_HOST is operator text that ends up in a terminal line and
    // often in a report; a stray escape sequence or a non-numeric port must not
    // travel through unchanged.
    await withDir(async (dir) => {
      await runInit(deps({ dir }));
      const result = await runInit(
        deps({
          dir,
          discover: undefined,
          io: fakeIo(),
          env: { MRS_INIT_MONGO_HOST: "172.18.0.4\u0007:abc" },
          verifyReader: async () => ({ unreachable: "getaddrinfo ENOTFOUND mongo" }),
          openSettings: async () => new FakeSession({
            Layout_Home_Body: '<div id="rc-search-root"></div>',
            Layout_Home_Custom_Block_Visible: true,
            Custom_Script_Logged_In:
              "var s=document.createElement('script');s.src='/rc-search/static/loader.js';s.defer=true;document.head.appendChild(s);",
          }),
        }),
      );

      const summary = result.summary.join("\n");
      expect(summary).toMatch(/cannot reach MongoDB at 172\.18\.0\.4:27017/);
      const addressLine = result.summary.find((entry) => entry.includes("cannot reach MongoDB")) ?? "";
      expect(addressLine).not.toMatch(/[\u0000-\u001f]/);
    });
  });

  it("verifies the stored connection through the address the socket named", async () => {
    // The fresh test's finding (K-108): the second run knows the container's
    // address (172.18.0.4) and still verified the stored name `mongo`, which only
    // resolves inside the installation's network — three FAILED lines, exit 0.
    await withDir(async (dir) => {
      await runInit(deps({ dir }));
      const before = parseEnvFile(await readFile(join(dir, ".env"), "utf8")).get("RCSEARCH_MONGO_URL");
      expect(before).toContain("@mongo:27017");
      let created = 0;
      const verified: string[] = [];
      const result = await runInit(
        deps({
          dir,
          verifyReader: async (url) => {
            verified.push(url);
            return url.includes("@172.18.0.4:27017")
              ? working
              : {
                  read: { ok: false, detail: "getaddrinfo EAI_AGAIN mongo" },
                  write: { denied: false, detail: "getaddrinfo EAI_AGAIN mongo" },
                  changeStream: { ok: false, detail: "getaddrinfo EAI_AGAIN mongo" },
                };
          },
          createReaderUser: async () => {
            created += 1;
            return { created: true, line: "should not happen" };
          },
          openSettings: async () => new FakeSession({
            Layout_Home_Body: '<div id="rc-search-root"></div>',
            Layout_Home_Custom_Block_Visible: true,
            Custom_Script_Logged_In:
              "var s=document.createElement('script');s.src='/rc-search/static/loader.js';s.defer=true;document.head.appendChild(s);",
          }),
        }),
      );

      const summary = result.summary.join("\n");
      expect(verified.length).toBe(2);
      expect(summary).toMatch(/read: ok \(message read\)/);
      expect(summary).toMatch(/verified through 172\.18\.0\.4:27017/);
      expect(summary).not.toMatch(/FAILED/);
      expect(created).toBe(0);
      // .env keeps the name the service containers use, which is also what the
      // second run had to leave alone.
      const after = parseEnvFile(await readFile(join(dir, ".env"), "utf8")).get("RCSEARCH_MONGO_URL");
      expect(after).toBe(before);
    });
  });

  it("prints the failing condition and stops when the account may write", async () => {
    await withDir(async (dir) => {
      await runInit(deps({ dir }));
      const io = fakeIo(["admin", "mongo-pw"]);
      let created = 0;
      await expect(
        runInit(
          deps({
            dir,
            io,
            // The check ran and found write access: a finding about the account,
            // not about the reach. It has to stay loud.
            verifyReader: async () => ({ ...working, write: { denied: false } }),
            createReaderUser: async () => {
              created += 1;
              throw new Error("the account mrs_search already exists on rocketchat with other roles (readWrite@rocketchat)");
            },
          }),
        ),
      ).rejects.toThrow(/other roles/);

      expect(io.written.join("\n")).toMatch(/write refused: FAILED \(the write was accepted/);
      expect(created).toBe(1);
    });
  });
});

describe("runInit, installation name and port (K-106)", () => {
  it("names the installation after the directory and writes the names it will use", async () => {
    await withDir(async (dir) => {
      const project = installationName(dir);

      // Non-interactive without MRS_INIT_NAME: the directory is the default.
      const result = await runInit(
        deps({
          dir,
          name: undefined,
          interactive: false,
          io: fakeIo(),
          env: {
            MRS_INIT_MONGO_ADMIN_USER: "admin",
            MRS_INIT_MONGO_ADMIN_PASSWORD: "mongo-pw",
          },
        }),
      );

      const env = parseEnvFile(await readFile(join(dir, ".env"), "utf8"));
      expect(env.get("COMPOSE_PROJECT_NAME")).toBe(project);
      expect(env.get("RCSEARCH_HOST_PORT")).toBe("8080");
      expect(env.get("RCSEARCH_OPENSEARCH_VOLUME")).toBe(`${project}_opensearch-data`);
      expect(env.get("RCSEARCH_SEARCH_VOLUME")).toBe(`${project}_search-data`);
      expect(env.get("RCSEARCH_SUBNET_DEFAULT")).toBe("10.99.0.0/24");
      expect(env.get("RCSEARCH_SUBNET_EXTRACT")).toBe("10.99.1.0/24");
      const summary = result.summary.join("\n");
      expect(summary).toMatch(new RegExp(`installation name: ${project}`));
      expect(summary).toMatch(/127\.0\.0\.1:8080/);
    });
  });

  it("asks for the name once and takes the answer", async () => {
    await withDir(async (dir) => {
      const io = fakeIo(["chat-archiv", "admin", "mongo-pw"]);

      const result = await runInit(deps({ dir, name: undefined, io }));

      expect(io.asked[0]).toMatch(/installation name/i);
      expect(parseEnvFile(await readFile(join(dir, ".env"), "utf8")).get("COMPOSE_PROJECT_NAME")).toBe("mrs-chat-archiv");
      // The names follow the answer, not the directory.
      expect(result.summary.join("\n")).toMatch(/chat-archiv/);
    });
  });

  it("refuses a name compose would not accept", async () => {
    await withDir(async (dir) => {
      await expect(runInit(deps({ dir, name: undefined, io: fakeIo(["With Space"]) }))).rejects.toThrow(
        /installation name/i,
      );
    });
  });

  it("writes nothing and names every foreign resource of the wanted names", async () => {
    // The finding that started K-106: a volume of the wanted name already belonged
    // to another compose project. Docker only warned and would have mounted it.
    await withDir(async (dir) => {
      const run = runInit(
        deps({
          dir,
          inspectResources: async () => [{ kind: "volume", name: "mrs-test_opensearch-data", project: "greenwash" }],
        }),
      );

      await expect(run).rejects.toThrow(/mrs-test_opensearch-data/);
      await expect(run).rejects.toThrow(/greenwash/);
      await expect(run).rejects.toThrow(/--overwrite/);
      await expect(readFile(join(dir, ".env"), "utf8")).rejects.toThrow();
    });
  });

  it("takes the names over with --overwrite and says what it adopts", async () => {
    await withDir(async (dir) => {
      const result = await runInit(
        deps({
          dir,
          overwrite: true,
          inspectResources: async () => [{ kind: "volume", name: "mrs-test_opensearch-data", project: "greenwash" }],
        }),
      );

      const summary = result.summary.join("\n");
      expect(summary).toMatch(/adopts volume mrs-test_opensearch-data/);
      expect(summary).toMatch(/greenwash/);
      expect(summary).toMatch(/writes into it/);
      expect(parseEnvFile(await readFile(join(dir, ".env"), "utf8")).get("COMPOSE_PROJECT_NAME")).toBe("mrs-test");
    });
  });

  it("refuses to adopt a container or network, because compose cannot take those over", async () => {
    // An "adopt" that leaves `docker compose up -d` failing would tell the
    // operator the problem was solved while the name is still taken.
    await withDir(async (dir) => {
      await expect(
        runInit(
          deps({
            dir,
            overwrite: true,
            inspectResources: async () => [
              { kind: "volume", name: "mrs-test_opensearch-data", project: "greenwash" },
              { kind: "container", name: "mrs-test-rc-search-1", project: "greenwash" },
            ],
          }),
        ),
      ).rejects.toThrow(/container or network of these names cannot be taken over/);
      await expect(readFile(join(dir, ".env"), "utf8")).rejects.toThrow();
    });
  });

  it("keeps a port that this installation's own container publishes", async () => {
    // A legacy installation's old container holds 8080 when the upgrade runs;
    // that is its own port, not "another program", and compose recreates the
    // container on the next `up -d`.
    await withDir(async (dir) => {
      await writeFile(join(dir, ".env"), "RCSEARCH_SECRET_KEY=keep-me\n", { mode: 0o600 });

      const result = await runInit(
        deps({
          dir,
          name: "myrocketsearch",
          portFree: async () => false,
          inspectResources: async () => [
            { kind: "volume", name: "mrs-opensearch-data", project: "myrocketsearch" },
            { kind: "container", name: "mrs-search", project: "myrocketsearch", ports: [8080] },
          ],
        }),
      );

      expect(parseEnvFile(await readFile(join(dir, ".env"), "utf8")).get("RCSEARCH_HOST_PORT")).toBe("8080");
      expect(result.summary.join("\n")).toMatch(/own container/);
      // The old container is now this installation's own: it is not foreign.
      expect(result.summary.join("\n")).not.toMatch(/mrs-search belongs to/);
    });
  });

  it("keeps one stored subnet and only picks the other", async () => {
    await withDir(async (dir) => {
      await writeFile(join(dir, ".env"), "RCSEARCH_SUBNET_DEFAULT=10.99.50.0/24\n", { mode: 0o600 });

      await runInit(deps({ dir }));

      const env = parseEnvFile(await readFile(join(dir, ".env"), "utf8"));
      expect(env.get("RCSEARCH_SUBNET_DEFAULT")).toBe("10.99.50.0/24");
      expect(env.get("RCSEARCH_SUBNET_EXTRACT")).toBe("10.99.0.0/24");
    });
  });

  it("adopts a pre-K-106 installation even when a name is passed", async () => {
    // The documented update command passes MRS_INIT_NAME. The old volumes, and
    // with them the index, belong to the old project name — a rename here would
    // start on an empty index.
    await withDir(async (dir) => {
      await writeFile(join(dir, ".env"), "RCSEARCH_SECRET_KEY=keep-me\n", { mode: 0o600 });

      const result = await runInit(
        deps({
          dir,
          name: "myrocketsearch",
          inspectResources: async () => [
            { kind: "volume", name: "mrs-opensearch-data", project: "myrocketsearch" },
            { kind: "volume", name: "mrs-search-data", project: "myrocketsearch" },
          ],
        }),
      );

      const env = parseEnvFile(await readFile(join(dir, ".env"), "utf8"));
      expect(env.get("COMPOSE_PROJECT_NAME")).toBe("myrocketsearch");
      expect(env.get("RCSEARCH_OPENSEARCH_VOLUME")).toBe("mrs-opensearch-data");
      expect(result.summary.join("\n")).toMatch(/installation name: myrocketsearch/);
    });
  });

  it("keeps the old volume names of a pre-K-106 installation even without a socket", async () => {
    // Without the socket the volumes cannot be checked. The .env is the evidence
    // that they are meant; inventing fresh names would mount two empty volumes.
    await withDir(async (dir) => {
      await writeFile(join(dir, ".env"), "RCSEARCH_SECRET_KEY=keep-me\n", { mode: 0o600 });

      const result = await runInit(deps({ dir, inspectResources: undefined }));

      const env = parseEnvFile(await readFile(join(dir, ".env"), "utf8"));
      expect(env.get("COMPOSE_PROJECT_NAME")).toBe("myrocketsearch");
      expect(env.get("RCSEARCH_OPENSEARCH_VOLUME")).toBe("mrs-opensearch-data");
      expect(env.get("RCSEARCH_SEARCH_VOLUME")).toBe("mrs-search-data");
      expect(result.summary.join("\n")).toMatch(/not verified: no Docker socket/);
      expect(result.summary.join("\n")).toMatch(/docker volume ls/);
    });
  });

  it("accepts resources of its own project on a later run", async () => {
    // Acceptance case "own project: no abort". Only a run with an existing .env
    // can own anything at all.
    await withDir(async (dir) => {
      await runInit(deps({ dir }));

      const result = await runInit(
        deps({
          dir,
          discover: undefined,
          io: fakeIo(),
          inspectResources: async () => [
            { kind: "volume", name: "mrs-test_opensearch-data", project: "mrs-test" },
            { kind: "network", name: "mrs-test_default", project: "mrs-test", subnets: ["10.99.0.0/24"] },
          ],
          openSettings: async () => new FakeSession({
            Layout_Home_Body: '<div id="rc-search-root"></div>',
            Layout_Home_Custom_Block_Visible: true,
            Custom_Script_Logged_In:
              "var s=document.createElement('script');s.src='/rc-search/static/loader.js';s.defer=true;document.head.appendChild(s);",
          }),
        }),
      );

      expect(result.summary.join("\n")).toMatch(/nothing to change/i);
    });
  });

  it("takes the next free port when 8080 is taken, and says which one", async () => {
    await withDir(async (dir) => {
      const result = await runInit(deps({ dir, portFree: async (port) => port !== 8080 }));

      expect(parseEnvFile(await readFile(join(dir, ".env"), "utf8")).get("RCSEARCH_HOST_PORT")).toBe("8081");
      expect(result.summary.join("\n")).toMatch(/127\.0\.0\.1:8081/);
    });
  });

  it("keeps a stored port, because a second run must not move a running service", async () => {
    await withDir(async (dir) => {
      await runInit(deps({ dir }));

      await runInit(
        deps({
          dir,
          discover: undefined,
          io: fakeIo(),
          // Nothing is free: probing again would have to fail, so a kept port
          // proves the run did not probe.
          portFree: async () => false,
          openSettings: async () => new FakeSession({
            Layout_Home_Body: '<div id="rc-search-root"></div>',
            Layout_Home_Custom_Block_Visible: true,
            Custom_Script_Logged_In:
              "var s=document.createElement('script');s.src='/rc-search/static/loader.js';s.defer=true;document.head.appendChild(s);",
          }),
        }),
      );

      expect(parseEnvFile(await readFile(join(dir, ".env"), "utf8")).get("RCSEARCH_HOST_PORT")).toBe("8080");
    });
  });

  it("keeps a stored volume name instead of recomputing it", async () => {
    // An operator who moved the volumes by hand must not be reset to the computed
    // name: that would start the installation on an empty data directory.
    await withDir(async (dir) => {
      await writeFile(join(dir, ".env"), "RCSEARCH_OPENSEARCH_VOLUME=os-data-old\n", { mode: 0o600 });

      const result = await runInit(deps({ dir }));

      const env = parseEnvFile(await readFile(join(dir, ".env"), "utf8"));
      expect(env.get("RCSEARCH_OPENSEARCH_VOLUME")).toBe("os-data-old");
      expect(env.get("RCSEARCH_SEARCH_VOLUME")).toBe("mrs-test_search-data");
      expect(result.summary.join("\n")).not.toMatch(/os-data-old/);
    });
  });

  it("pins the fixed volume names of an installation from before K-106", async () => {
    await withDir(async (dir) => {
      // An old .env (generated secrets, no COMPOSE_PROJECT_NAME) next to the
      // volumes the old compose file used: this is the same installation, and its
      // index must be mounted, not replaced by an empty one.
      await writeFile(
        join(dir, ".env"),
        "MRS_VERSION=0.9.0\nRCSEARCH_SECRET_KEY=keep-me\nRCSEARCH_RC_NETWORK=rocketchat_internal\n",
        { mode: 0o600 },
      );
      const resources: DockerResource[] = [
        { kind: "volume", name: "mrs-opensearch-data", project: "myrocketsearch" },
        { kind: "volume", name: "mrs-search-data", project: "myrocketsearch" },
        { kind: "container", name: "mrs-opensearch", project: "myrocketsearch" },
      ];

      const result = await runInit(deps({ dir, name: undefined, inspectResources: async () => resources }));

      const env = parseEnvFile(await readFile(join(dir, ".env"), "utf8"));
      expect(env.get("COMPOSE_PROJECT_NAME")).toBe("myrocketsearch");
      expect(env.get("RCSEARCH_OPENSEARCH_VOLUME")).toBe("mrs-opensearch-data");
      expect(env.get("RCSEARCH_SEARCH_VOLUME")).toBe("mrs-search-data");
      const summary = result.summary.join("\n");
      expect(summary).toMatch(/adopts the existing installation myrocketsearch/);
      expect(summary).toMatch(/mrs-opensearch-data/);
      // The old containers are this installation's own, but they hold the same
      // index volume: starting the new ones beside them would mount it twice.
      expect(summary).toMatch(/mrs-opensearch/);
      expect(summary).toMatch(/docker compose down/);
    });
  });

  it("does not treat a prefixed and an unprefixed name as two installations", async () => {
    await withDir(async (dir) => {
      await runInit(deps({ dir }));

      // `--name test` and the stored mrs-test are the same installation; the run
      // must not refuse (that would read as "a second installation with another
      // name") and must not rewrite the name either.
      const result = await runInit(
        deps({
          dir,
          name: "test",
          discover: undefined,
          io: fakeIo(),
          openSettings: async () => new FakeSession({
            Layout_Home_Body: '<div id="rc-search-root"></div>',
            Layout_Home_Custom_Block_Visible: true,
            Custom_Script_Logged_In:
              "var s=document.createElement('script');s.src='/rc-search/static/loader.js';s.defer=true;document.head.appendChild(s);",
          }),
        }),
      );

      expect(result.changed.map((change) => change.key)).not.toContain("COMPOSE_PROJECT_NAME");
      expect(parseEnvFile(await readFile(join(dir, ".env"), "utf8")).get("COMPOSE_PROJECT_NAME")).toBe("mrs-test");
    });
  });

  it("says which names to check when no socket lists them", async () => {
    await withDir(async (dir) => {
      const result = await runInit(deps({ dir, inspectResources: undefined }));

      expect(result.summary.join("\n")).toMatch(/not checked/);
      expect(result.summary.join("\n")).toMatch(/docker ps/);
    });
  });

  it("refuses to name the installation after the container's mount point", async () => {
    // Inside the container the installation directory is only a mount point
    // (/out). A name derived from that would be "out" for every installation on
    // the host, and the second one would collide with the first.
    await withDir(async (dir) => {
      await expect(
        runInit(
          deps({
            dir,
            name: undefined,
            nameFromDirectory: false,
            interactive: false,
            io: fakeIo(),
            env: {
              MRS_INIT_MONGO_ADMIN_USER: "admin",
              MRS_INIT_MONGO_ADMIN_PASSWORD: "mongo-pw",
            },
          }),
        ),
      ).rejects.toThrow(/MRS_INIT_NAME/);
      await expect(readFile(join(dir, ".env"), "utf8")).rejects.toThrow();
    });
  });

  it("takes the name from the environment when the directory is the mount point", async () => {
    await withDir(async (dir) => {
      const result = await runInit(
        deps({
          dir,
          name: undefined,
          nameFromDirectory: false,
          interactive: false,
          io: fakeIo(),
          env: {
            MRS_INIT_NAME: "chat-archiv",
            MRS_INIT_MONGO_ADMIN_USER: "admin",
            MRS_INIT_MONGO_ADMIN_PASSWORD: "mongo-pw",
          },
        }),
      );

      expect(result.summary.join("\n")).toMatch(/installation name: mrs-chat-archiv/);
      expect(parseEnvFile(await readFile(join(dir, ".env"), "utf8")).get("COMPOSE_PROJECT_NAME")).toBe("mrs-chat-archiv");
    });
  });
});

describe("runInit writes Rocket.Chat's entries through MongoDB", () => {
  const FITTING = {
    Layout_Home_Body: '<div id="rc-search-root"></div>',
    Layout_Home_Custom_Block_Visible: true,
    Custom_Script_Logged_In:
      "var s=document.createElement('script');s.src='/rc-search/static/loader.js';s.defer=true;document.head.appendChild(s);",
  };

  /** Records which connection each store was opened with. */
  function recording(store: FakeSession) {
    const opened: string[] = [];
    return {
      opened,
      openSettings: async (options: { url: string; database: string }) => {
        opened.push(options.url);
        return store;
      },
    };
  }

  it("writes through the MongoDB administrator, restarts Rocket.Chat and asks for no Rocket.Chat account", async () => {
    await withDir(async (dir) => {
      const store = new FakeSession();
      const { opened, openSettings } = recording(store);
      const restarted: string[] = [];
      const waited: string[] = [];
      const io = fakeIo(["admin", "mongo-pw"]);

      const result = await runInit(
        deps({
          dir,
          io,
          openSettings,
          restartContainer: async (container) => {
            restarted.push(container);
          },
          waitForRocketChat: async (url) => {
            waited.push(url);
          },
        }),
      );

      expect(store.writes.map((write) => write.id)).toEqual(["Layout_Home_Body", "Layout_Home_Custom_Block_Visible", "Custom_Script_Logged_In"]);
      // The entries are read through the read-only account and written through the
      // administrator — both at the address the socket named.
      expect(opened.some((url) => url.startsWith("mongodb://mrs_search:") && url.includes("@172.18.0.4:27017/"))).toBe(true);
      expect(opened.some((url) => url.startsWith("mongodb://admin:") && url.includes("@172.18.0.4:27017/"))).toBe(true);
      expect(restarted).toEqual(["rocketchat-1"]);
      expect(waited).toEqual(["http://172.18.0.5:3000"]);
      expect(io.asked.join("\n")).not.toMatch(/Rocket\.Chat account/);
      const values = parseEnvFile(await readFile(join(dir, ".env"), "utf8"));
      expect(values.get("RCSEARCH_SETUP_TOKEN")).toBeUndefined();
      expect(values.get("RCSEARCH_SETUP_USER_ID")).toBeUndefined();
      expect(result.summary.join("\n")).toMatch(/Rocket\.Chat restarted/);
    });
  });

  it("reads through the read-only account, asks nothing and restarts nothing when the entries are in place", async () => {
    await withDir(async (dir) => {
      await runInit(deps({ dir, openSettings: async () => new FakeSession(), restartContainer: async () => undefined, waitForRocketChat: async () => undefined }));
      const store = new FakeSession(FITTING);
      const { opened, openSettings } = recording(store);
      const restarted: string[] = [];
      const io = fakeIo();

      const result = await runInit(
        deps({ dir, io, openSettings, restartContainer: async (container) => void restarted.push(container), waitForRocketChat: async () => undefined }),
      );

      expect(io.asked).toEqual([]);
      expect(store.writes).toEqual([]);
      expect(restarted).toEqual([]);
      expect(opened.every((url) => url.startsWith("mongodb://mrs_search:"))).toBe(true);
      expect(result.summary.join("\n")).toMatch(/entries already in place/);
    });
  });

  it("asks for the MongoDB administrator only when an entry differs on a later run", async () => {
    await withDir(async (dir) => {
      await runInit(deps({ dir, openSettings: async () => new FakeSession(), restartContainer: async () => undefined, waitForRocketChat: async () => undefined }));
      const store = new FakeSession({ ...FITTING, Layout_Home_Custom_Block_Visible: false });
      const { opened, openSettings } = recording(store);
      const restarted: string[] = [];
      const io = fakeIo(["admin", "mongo-pw"]);

      await runInit(deps({ dir, io, openSettings, restartContainer: async (container) => void restarted.push(container), waitForRocketChat: async () => undefined }));

      expect(io.asked.join("\n")).toMatch(/MongoDB administrative account/);
      expect(store.writes.map((write) => write.id)).toEqual(["Layout_Home_Custom_Block_Visible"]);
      expect(opened.some((url) => url.startsWith("mongodb://admin:"))).toBe(true);
      expect(restarted).toEqual(["rocketchat-1"]);
    });
  });

  it("names the restart instead of doing it when no Docker socket is mounted", async () => {
    await withDir(async (dir) => {
      const store = new FakeSession();
      const result = await runInit(
        deps({
          dir,
          discover: undefined,
          io: fakeIo(["admin", "mongo-pw", "http://172.18.0.5:3000", "rocketchat_internal", "rocketchat", "rs0", "http://rocketchat:3000", "172.18.0.4:27017"]),
          openSettings: async () => store,
          waitForRocketChat: async () => undefined,
        }),
      );

      expect(store.writes.length).toBe(3);
      expect(result.summary.join("\n")).toMatch(/restart Rocket\.Chat now/);
    });
  });

  it("keeps the written entries and says so when the restart fails", async () => {
    await withDir(async (dir) => {
      const store = new FakeSession();
      const result = await runInit(
        deps({
          dir,
          io: fakeIo(["admin", "mongo-pw"]),
          openSettings: async () => store,
          restartContainer: async () => {
            throw new Error("permission denied on the Docker socket");
          },
          waitForRocketChat: async () => undefined,
        }),
      );

      expect(store.writes.length).toBe(3);
      expect(result.summary.join("\n")).toMatch(/restart of Rocket\.Chat failed \(permission denied on the Docker socket\).*restart Rocket\.Chat now/s);
      expect(parseEnvFile(await readFile(join(dir, ".env"), "utf8")).get("RCSEARCH_MONGO_URL")).toBeTruthy();
    });
  });
});

describe("runInit: RCSEARCH_TRUST_PROXY (P7)", () => {
  it("writes the address of the proxy container found in the network", async () => {
    // The production proxy is an Apache container in the Rocket.Chat network, so
    // the request does not arrive from the loopback address; 10.0.0.5 was set
    // by hand there.
    await withDir(async (dir) => {
      const result = await runInit(deps({ dir, discover: async () => ({ ...discovery, trustProxy: "10.0.0.5" }) }));

      const values = parseEnvFile(await readFile(join(dir, ".env"), "utf8"));
      expect(values.get("RCSEARCH_TRUST_PROXY")).toBe("10.0.0.5");
      expect(result.summary.join("\n"), "a discovered address is no assumption").not.toMatch(/is an assumption/);
    });
  });

  it("keeps loopback and names it as an assumption when no proxy container is seen", async () => {
    await withDir(async (dir) => {
      const result = await runInit(deps({ dir }));

      const values = parseEnvFile(await readFile(join(dir, ".env"), "utf8"));
      expect(values.get("RCSEARCH_TRUST_PROXY")).toBe("loopback");
      expect(result.summary.join("\n")).toMatch(/is an assumption/);
    });
  });

  it("does not call a field with raw non-ASCII in place", async () => {
    // The loader stands in front (this release's shape), but the operator later
    // typed an umlaut: the announced Content-Length is short again and the
    // bundle is cut. init must write the escape, not say "already in place".
    await withDir(async (dir) => {
      await runInit(deps({ dir }));
      const session = new FakeSession({
        Layout_Home_Body: '<div id="rc-search-root"></div>',
        Layout_Home_Custom_Block_Visible: true,
        Custom_Script_Logged_In:
          "(function(){var s=document.createElement('script');s.src='/rc-search/static/loader.js';s.defer=true;document.head.appendChild(s);})();\n// Kommentar für dich", // lang-de
      });

      await runInit(deps({ dir, openSettings: async () => session }));

      const written = session.writes.find((entry) => entry.id === "Custom_Script_Logged_In");
      expect(written, "the field is written").toBeDefined();
      expect(written?.value as string).toContain("\\u00fc");
    });
  });

  it("replaces the loopback it wrote itself with the discovered proxy address", async () => {
    // 1.0.2 wrote RCSEARCH_TRUST_PROXY=loopback; on the next run the socket sees
    // the proxy container. Keeping loopback would leave the documented upgrade
    // path with the wrong value forever.
    await withDir(async (dir) => {
      await runInit(deps({ dir }));

      await runInit(deps({ dir, discover: async () => ({ ...discovery, trustProxy: "10.0.0.5" }) }));

      const values = parseEnvFile(await readFile(join(dir, ".env"), "utf8"));
      expect(values.get("RCSEARCH_TRUST_PROXY")).toBe("10.0.0.5");
    });
  });

  it("does not overwrite an address the operator set by hand", async () => {
    // The operator may know the proxy better than the socket does (another
    // network, a host address): init only fills the gap.
    await withDir(async (dir) => {
      await writeFile(join(dir, ".env"), "RCSEARCH_TRUST_PROXY=10.1.2.3\n", "utf8");
      await runInit(deps({ dir, discover: async () => ({ ...discovery, trustProxy: "10.0.0.5" }) }));

      const values = parseEnvFile(await readFile(join(dir, ".env"), "utf8"));
      expect(values.get("RCSEARCH_TRUST_PROXY")).toBe("10.1.2.3");
    });
  });
});

describe("runInit: First_Channel_After_Login (P8)", () => {
  it("hints at the channel a fresh login lands in and leaves the setting alone", async () => {
    await withDir(async (dir) => {
      await runInit(deps({ dir }));
      const session = new FakeSession({
        Layout_Home_Body: '<div id="rc-search-root"></div>',
        Layout_Home_Custom_Block_Visible: true,
        Custom_Script_Logged_In:
          "var s=document.createElement('script');s.src='/rc-search/static/loader.js';s.defer=true;document.head.appendChild(s);",
        First_Channel_After_Login: "willkommen",
      });

      const result = await runInit(deps({ dir, io: fakeIo(), discover: undefined, openSettings: async () => session }));

      expect(result.summary.join("\n")).toContain("willkommen");
      expect(result.summary.join("\n")).toMatch(/start page/);
      expect(session.writes.some((write) => write.id === "First_Channel_After_Login")).toBe(false);
    });
  });

  it("says nothing when the setting is empty", async () => {
    await withDir(async (dir) => {
      const result = await runInit(deps({ dir }));
      expect(result.summary.join("\n")).not.toMatch(/First_Channel_After_Login/);
    });
  });
});
