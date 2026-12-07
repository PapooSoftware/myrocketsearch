// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The lock that separates two test runs against the same test database (K-079).
 *
 * What is checked is the behaviour that matters: a held lock keeps a second run
 * out, a release lets it in, the lock of an aborted run blocks nobody forever,
 * and an adopted lock is not cleared by the first owner.
 */

import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acquireTestLock } from "./lock.ts";

let directory: string | undefined;

async function lockPath(name = "test.lock"): Promise<string> {
  directory ??= await mkdtemp(join(tmpdir(), "mrs-lock-"));
  return join(directory, name);
}

/** A PID that no longer exists. */
const DEAD_PID = 999_999;

afterEach(async () => {
  if (directory !== undefined) await rm(directory, { recursive: true, force: true });
  directory = undefined;
});

describe("lock for the shared test database (K-079)", () => {
  it("releases what it took, so that a second run gets it", async () => {
    const path = await lockPath();
    const release = await acquireTestLock(path);
    await release();
    expect(existsSync(path)).toBe(false);
    const again = await acquireTestLock(path);
    await again();
  });

  it("keeps a second run out as long as the first lives", async () => {
    const path = await lockPath();
    const release = await acquireTestLock(path);
    await expect(acquireTestLock(path, { timeoutMs: 400 })).rejects.toThrow(/taken/);
    await release();
  });

  it("does not steal a freshly created lock whose owner has not written its PID yet", async () => {
    const path = await lockPath("empty.lock");
    // Between the exclusive creation and the writing of the PID the file is
    // empty. Whoever took that for "nobody" would take the lock from two runs at once.
    await writeFile(path, "");
    await expect(acquireTestLock(path, { timeoutMs: 300 })).rejects.toThrow(/taken/);
  });

  it("adopts the lock of an aborted run instead of inheriting it", async () => {
    const path = await lockPath("stale.lock");
    await writeFile(path, `${DEAD_PID}:gone`);
    const release = await acquireTestLock(path, { timeoutMs: 1_000 });
    expect(await readFile(path, "utf8")).toMatch(new RegExp(`^${process.pid}:`));
    await release();
    expect(existsSync(path)).toBe(false);
  });

  it("does not take the lock from a living owner by age", async () => {
    // A halted run (sleep, debugger) is not aborted; its file must not count as
    // free just because it looks old.
    const path = await lockPath("old.lock");
    await writeFile(path, `${process.pid}:foreign`);
    const longAgo = new Date(Date.now() - 60 * 60 * 1_000);
    await utimes(path, longAgo, longAgo);
    await expect(acquireTestLock(path, { timeoutMs: 400 })).rejects.toThrow(/process \d+ alive/);
  });

  it("does not clear an adopted lock", async () => {
    const path = await lockPath("taken.lock");
    const first = await acquireTestLock(path);
    // The run behind it dies, a second one adopts.
    await writeFile(path, `${DEAD_PID}:gone`);
    const second = await acquireTestLock(path, { timeoutMs: 1_000 });
    // The release of the first must not pull the lock out from under the second
    // — otherwise the section would stand open and unprotected.
    await first();
    expect(existsSync(path)).toBe(true);
    await second();
    expect(existsSync(path)).toBe(false);
  });
});
