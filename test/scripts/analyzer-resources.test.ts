// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The check run of the setup service (K-100): `--if-needed` decides whether the
 * word list has to be generated, without generating anything.
 *
 * What is checked is the script as a whole, not a helper function: the exit code
 * is the contract with the shell in deploy/compose.example.yml (0 nothing to do,
 * 11 generate). For that, a small copy of the script along with its one import
 * sits in a directory of its own — `opensearch/resources/de` is empty there, and
 * the working tree stays untouched.
 */

import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const base = join(root, ".yesmem", "tmp", "analyzer-resources-test");

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function prepare(): string {
  rmSync(base, { recursive: true, force: true });
  mkdirSync(join(base, "scripts"), { recursive: true });
  mkdirSync(join(base, "src", "index"), { recursive: true });
  cpSync(join(root, "scripts", "fetch-analyzer-resources.mjs"), join(base, "scripts", "fetch-analyzer-resources.mjs"));
  cpSync(join(root, "src", "index", "language.ts"), join(base, "src", "index", "language.ts"));
  return base;
}

function check(directory: string, language: string): number | null {
  const result = spawnSync(process.execPath, [join(directory, "scripts", "fetch-analyzer-resources.mjs"), "--if-needed"], {
    env: { ...process.env, RCSEARCH_INDEX_LANGUAGE: language },
    encoding: "utf8",
  });
  return result.status;
}

describe("analyzer-resources --if-needed (K-100)", () => {
  it("does nothing when the profile needs no word list", () => {
    const directory = prepare();
    expect(check(directory, "en")).toBe(0);
  });

  it("does nothing when the word list is already there", () => {
    const directory = prepare();
    mkdirSync(join(directory, "opensearch", "resources", "de"), { recursive: true });
    writeFileSync(join(directory, "opensearch", "resources", "de", "de_DE.words"), "haus\n");
    expect(check(directory, "de")).toBe(0);
  });

  it("demands the word list for de when it is missing", () => {
    const directory = prepare();
    expect(check(directory, "de")).toBe(11);
  });

  it("treats a language variant such as de-AT like the German profile", () => {
    const directory = prepare();
    expect(check(directory, "de-AT")).toBe(11);
  });
});
