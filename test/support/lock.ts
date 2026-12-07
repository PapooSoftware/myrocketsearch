// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Lock for sections that change rows in the SHARED test database (K-079).
 *
 * Two test runs against the same database — at the same time from two worktrees —
 * otherwise reach into the same rows: `rocketchat_subscription` carries a unique
 * index on (rid, u._id), a second run cannot create the same membership, and the
 * first one takes it away from the second. The browser run secures itself with
 * `flock` (own/scripts/e2e-run.sh); here it is a file with `PID:mark`, because the
 * test run has no long-lived process that `flock` could wrap — the guarantees are
 * correspondingly narrower (see "Limits" below).
 *
 * The content of the file is `PID:mark`. Both together make two things possible
 * that a bare PID file cannot: the release clears only its OWN lock (an adopted
 * one stays), and a living owner does not lose its lock by mere age.
 */

import { randomBytes } from "node:crypto";
import { readFile, stat, unlink, writeFile } from "node:fs/promises";

/** How often a waiter looks whether the lock is free. */
const RETRY_MS = 100;

/**
 * A just-created lock file can be empty for a moment, because the PID is written
 * only afterwards. Until then it counts as "currently being created".
 */
const EMPTY_GRACE_MS = 2_000;

function content(pid: number, token: string): string {
  return `${pid}:${token}`;
}

/** PID from the lock content; `undefined` when the file is empty or unreadable. */
function ownerOf(raw: string): number | undefined {
  const [pidPart] = raw.split(":");
  const pid = Number(pidPart);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

/** Is the process holding the lock alive? */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means: the process is alive but belongs to another user.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function readLock(path: string): Promise<string> {
  return (await readFile(path, "utf8").catch(() => "")).trim();
}

/**
 * Takes the lock and returns the release. A lock whose owner no longer lives
 * counts as abandoned and is adopted — an aborted run must not block the next
 * one. A LIVING owner does not lose it by age: the lock file is no measurement,
 * and a halted process (sleep, debugger) would otherwise no longer hold it.
 *
 * Limits of the procedure, accepted deliberately: (1) Two waiters that want to
 * adopt the same abandoned lock in the same moment can both get through; the
 * window is one `await` wide and only hits the case of two runs finding a ten
 * minute old lock at the same time. (2) If a foreign process has inherited the
 * PID of an aborted run, its lock counts as alive and the waiters run into their
 * time limit.
 */
export async function acquireTestLock(
  path: string,
  options: { timeoutMs?: number } = {},
): Promise<() => Promise<void>> {
  const timeoutMs = options.timeoutMs ?? 2 * 60 * 1_000;
  const deadline = Date.now() + timeoutMs;
  const own = content(process.pid, randomBytes(4).toString("hex"));
  for (;;) {
    try {
      await writeFile(path, own, { flag: "wx", mode: 0o600 });
      // A concurrent adopter may have removed the abandoned lock between verdict
      // and creation and taken it itself. Read back: if the own mark is not
      // there, the lock is lost and the round starts over.
      if ((await readLock(path)) !== own) continue;
      return async () => {
        // Clear only the own lock: if it was adopted in the meantime, it belongs
        // to another run.
        if ((await readLock(path)) !== own) return;
        await unlink(path).catch(() => undefined);
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }

    const held = await readLock(path);
    const owner = ownerOf(held);
    const age = await stat(path).then((entry) => Date.now() - entry.mtimeMs).catch(() => 0);
    const abandoned = owner === undefined ? age > EMPTY_GRACE_MS : !alive(owner);
    if (abandoned) {
      // Between verdict and deletion another may have taken the name again;
      // then the lock belongs to it now.
      if ((await readLock(path)) === held) await unlink(path).catch(() => undefined);
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Lock ${path} stayed taken for ${Math.round(timeoutMs / 1_000)} s ` +
          `(${owner === undefined ? "content still empty" : `process ${owner} alive`}).`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
  }
}
