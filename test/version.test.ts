// SPDX-License-Identifier: AGPL-3.0-only

/**
 * One version, one source (K-097): `package.json` carries the number, and every
 * place that reports it — service, metrics, command line — holds to it. The
 * checks therefore compare against that file, not against a literal: only so
 * does a second, hand-maintained value show up.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { VERSION, readVersion } from "../src/version.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function versionFromPackage(): string {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: unknown };
  if (typeof pkg.version !== "string") throw new Error("package.json names no version");
  return pkg.version;
}

/** Writes a package.json into a throwaway directory and hands its path to `run`. */
async function withPackage(version: unknown, run: (path: string) => void): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "mrs-version-"));
  try {
    const path = join(dir, "package.json");
    await writeFile(path, JSON.stringify({ name: "x", version }), "utf8");
    run(path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("version source (K-097)", () => {
  it("reads the version from package.json instead of a second store", () => {
    expect(readVersion()).toBe(versionFromPackage());
    expect(VERSION).toBe(versionFromPackage());
  });

  it("the version is a semantic version", () => {
    // 1.0.0 is the first release; a pre-release suffix stays legal.
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/);
  });

  it("accepts a pre-release, so a release candidate does not stop the service", async () => {
    // VERSION is read at import; a rejected pre-release would take every entry
    // point down, not merely lose one label.
    await withPackage("1.0.0-rc.1", (path) => {
      expect(readVersion(path)).toBe("1.0.0-rc.1");
    });
  });

  it("rejects a package.json without a semantic version", async () => {
    // A number like "0.9" or a missing field would otherwise end up in the
    // metrics label and the healthz body, where tools evaluate it.
    await withPackage("0.9", (path) => {
      expect(() => readVersion(path)).toThrow(/names no semantic version/);
    });
    await withPackage(0.9, (path) => {
      expect(() => readVersion(path)).toThrow(/names no semantic version/);
    });
  });

  it("names the real reason when package.json is missing", async () => {
    // Otherwise the container's health check waits while the log talks about a
    // version string instead of a missing file.
    expect(() => readVersion(join(root, "does-not-exist", "package.json"))).toThrow(/not readable/);
  });

  it("rcsearch --version names the same version as package.json", () => {
    for (const flag of ["--version", "-v"]) {
      const run = spawnSync(process.execPath, ["src/cli/rcsearch.ts", flag], { cwd: root, encoding: "utf8" });
      expect(run.status, `${flag} ended with ${String(run.status)}: ${run.stderr}`).toBe(0);
      expect(run.stdout.trim()).toBe(`rcsearch ${versionFromPackage()}`);
    }
  });
});
