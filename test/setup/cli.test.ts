// SPDX-License-Identifier: AGPL-3.0-only

import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

/**
 * The command line as a whole: what a person sees who calls `setup` without
 * values. The case ends before any network call — what is checked is the
 * message, not Rocket.Chat.
 */

const dataDir = await mkdtemp(join(tmpdir(), "mrs-setup-cli-"));

afterAll(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

function runCli(args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  return runCliIn(dataDir, args, env);
}

function runCliIn(dir: string, args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["src/cli/rcsearch.ts", ...args],
      { env: { PATH: process.env.PATH ?? "", RCSEARCH_DATA_DIR: dir, ...env }, cwd: process.cwd() },
      (error, stdout, stderr) => {
        resolve({ code: error === null ? 0 : (error.code as number) ?? 1, stdout, stderr });
      },
    );
  });
}

describe("rcsearch doctor", () => {
  it("delivers a report with all points and exit 1 without services", async () => {
    const result = await runCli(["doctor", "--json"], {
      // Addresses where nothing listens: the run fails fast and without network.
      RCSEARCH_MONGO_URL: "mongodb://127.0.0.1:1/?directConnection=true",
      RCSEARCH_OPENSEARCH_URL: "http://127.0.0.1:1",
      RCSEARCH_PORT: "1",
      RCSEARCH_SECRET_KEY: "x".repeat(64),
    });

    expect(result.code).toBe(1);
    const report = JSON.parse(result.stdout) as { ok: boolean; checks: Array<{ id: string; ok: boolean; hint: string }> };
    expect(report.ok).toBe(false);
    expect(report.checks).toHaveLength(13);
    // Every point names what to do when it is red.
    for (const entry of report.checks) {
      expect(entry.hint.length, `${entry.id} without a hint`).toBeGreaterThan(0);
    }
    expect(report.checks.find((entry) => entry.id === "mongo.readable")?.ok).toBe(false);
  }, 30_000);

  it("prints a hint in yellow in the text output (K-096)", async () => {
    // Without services the language of the index cannot be read — a hint, not
    // an error. The text output must make that visible without turning red.
    const result = await runCli(["doctor"], {
      RCSEARCH_MONGO_URL: "mongodb://127.0.0.1:1/?directConnection=true",
      RCSEARCH_OPENSEARCH_URL: "http://127.0.0.1:1",
      RCSEARCH_PORT: "1",
      RCSEARCH_SECRET_KEY: "x".repeat(64),
    });

    expect(result.stdout).toContain("yellow");
    expect(result.code).toBe(1);
  }, 30_000);
});

describe("rcsearch setup", () => {
  it("names the missing environment variable instead of guessing", async () => {
    const result = await runCli(["setup"], { RCSEARCH_SETUP_PASSWORD: "MRS-Testpasswort-2026!" });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("RCSEARCH_SETUP_ADMIN");
  });

  it("prints the password in no message at all", async () => {
    const secret = "MRS-Secret-2026!";
    const result = await runCli(["setup"], { RCSEARCH_SETUP_ADMIN: "mrs-admin", RCSEARCH_SETUP_PASSWORD: secret });

    // The run fails on the unreachable instance; the password must still not
    // appear in any line (logs are recorded along the way).
    expect(`${result.stdout}${result.stderr}`).not.toContain(secret);
  });
});

describe("rcsearch setup with a stored secret", () => {
  it("does not abort because the key for decryption is missing", async () => {
    // Finding of the security review: if a secret lies in the store and
    // RCSEARCH_SECRET_KEY is missing, loading the settings already failed
    // earlier — and with it the start of the service (depends_on).
    const dir = await mkdtemp(join(tmpdir(), "mrs-setup-secret-"));
    const { openSqliteStore } = await import("../../src/config/store.ts");
    const { saveSetting } = await import("../../src/config/settings.ts");
    const store = openSqliteStore(join(dir, "data.sqlite"), "settings");
    saveSetting(store, "opensearch.password", "secret", "x".repeat(48));
    store.close();

    try {
      const result = await runCliIn(dir, ["setup"], { RCSEARCH_SETUP_PASSWORD: "MRS-Testpasswort-2026!" });
      expect(result.stderr).toContain("RCSEARCH_SETUP_ADMIN");
      expect(result.stderr).not.toContain("RCSEARCH_SECRET_KEY");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("rcsearch init", () => {
  it("names the missing variable in a non-interactive run instead of guessing", async () => {
    // Without a Docker socket and without answers the run ends before any
    // network call: what is checked is the message, not an installation.
    const dir = await mkdtemp(join(tmpdir(), "mrs-init-cli-"));
    try {
      const result = await runCliIn(dir, ["init", "--non-interactive", "--dir", dir], {
        RCSEARCH_INIT_DOCKER_SOCKET: join(dir, "no-socket"),
      });

      expect(result.code).toBe(1);
      expect(result.stderr).toMatch(/MRS_INIT_RC_URL/);
      expect(result.stderr).toMatch(/non-interactive/);
      await expect(readFile(join(dir, ".env"), "utf8")).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("rcsearch with the old compose command", () => {
  it("ignores the prefix a compose file written before K-099 still carries", async () => {
    // The image now has an ENTRYPOINT. An existing installation that only
    // updates the image sends "node src/cli/rcsearch.ts stream"; without this
    // compatibility it ends with "unknown command node" and the service no
    // longer starts.
    const result = await runCliIn(dataDir, ["node", "src/cli/rcsearch.ts", "--version"], {});

    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/^rcsearch \d+\.\d+\.\d+/);
  });
});
