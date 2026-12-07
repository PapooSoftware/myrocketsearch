// SPDX-License-Identifier: AGPL-3.0-only

import { afterAll, afterEach, describe, expect, it } from "vitest";
import { Client as OpenSearchClient } from "@opensearch-project/opensearch";
import { buildLockName, claimBuild, readBuildProgress, type BuildLease } from "../../src/index/build.ts";
import { dropIndices, openSearchClient, openSearchReady, uniqueName } from "../support/integration.ts";

const os = openSearchClient();
const ready = await openSearchReady(os);

const created: string[] = [];
const leases: BuildLease[] = [];

afterAll(async () => {
  for (const lease of leases) await lease.release().catch(() => undefined);
  if (ready) await dropIndices(os, created);
  await os.close();
});

afterEach(async () => {
  for (const lease of leases.splice(0)) await lease.release().catch(() => undefined);
});

/** The test's alias together with the lock index the run will create. */
function names(): { alias: string; lock: string } {
  const alias = uniqueName("rcsearch-it-build");
  const lock = buildLockName(alias);
  created.push(lock);
  return { alias, lock };
}

async function writeLockDoc(
  client: OpenSearchClient,
  lock: string,
  heartbeatAt: string,
): Promise<void> {
  await client.index({
    index: lock,
    id: "current",
    body: { owner: "test", stage: "backfill", index: "", indexed: 0, total: 0, startedAt: heartbeatAt, heartbeatAt },
    refresh: true,
  });
}

/** The raw lock document — regardless of whether it counts as alive. */
async function readLockDocument(client: OpenSearchClient, lock: string): Promise<unknown> {
  try {
    const response = await client.get({ index: lock, id: "current" });
    return response.body;
  } catch (error) {
    if ((error as { meta?: { statusCode?: number } }).meta?.statusCode === 404) return undefined;
    throw error;
  }
}

describe.skipIf(!ready)("Build lock and progress (K-100)", () => {
  it("a free lock can be taken over and a second claim is refused", async () => {
    const { alias } = names();
    const first = await claimBuild(os, alias);
    expect(first).not.toBeNull();
    expect(await readBuildProgress(os, alias)).toMatchObject({ stage: "backfill" });

    expect(await claimBuild(os, alias)).toBeNull();

    await first!.release();
    const third = await claimBuild(os, alias);
    expect(third).not.toBeNull();
    leases.push(third!);
  });

  it("progress and heartbeat land in the document", async () => {
    const { alias } = names();
    const lease = await claimBuild(os, alias);
    leases.push(lease!);

    await lease!.update({ index: "rcsearch-messages-v1", indexed: 120, total: 300 });

    expect(await readBuildProgress(os, alias)).toMatchObject({
      index: "rcsearch-messages-v1",
      indexed: 120,
      total: 300,
    });
  });

  it("a stale lock may be taken over", async () => {
    const { alias, lock } = names();
    const stale = new Date(Date.now() - 6 * 60_000).toISOString();
    await writeLockDoc(os, lock, stale);

    // Without a takeover a crashed run would be a permanent obstacle.
    const lease = await claimBuild(os, alias);
    expect(lease).not.toBeNull();
    leases.push(lease!);
    const progress = await readBuildProgress(os, alias);
    expect(progress).not.toBeNull();
    expect(Date.now() - Date.parse(progress!.heartbeatAt)).toBeLessThan(60_000);
  });

  it("a fresh lock of another run is not taken over", async () => {
    const { alias, lock } = names();
    await writeLockDoc(os, lock, new Date().toISOString());
    expect(await claimBuild(os, alias)).toBeNull();
  });

  it("releases the lock and the progress disappears", async () => {
    const { alias } = names();
    const lease = await claimBuild(os, alias);
    await lease!.release();
    expect(await readBuildProgress(os, alias)).toBeNull();
  });

  it("concurrent progress reports do not lose the lock", async () => {
    // Heartbeat (30 s) and progress (2 s) can write in the same instant. With a
    // shared version counter one of them fails and the owner would consider its
    // lock lost — a second process would take it over after five minutes while
    // this one keeps building.
    const { alias } = names();
    const lease = await claimBuild(os, alias);
    leases.push(lease!);

    await Promise.all([lease!.update({ indexed: 1 }), lease!.update({ indexed: 2 })]);
    await lease!.update({ indexed: 3 });

    expect(await readBuildProgress(os, alias)).toMatchObject({ indexed: 3 });
  });

  it("an expired run does not release the new owner's lock", async () => {
    const { alias, lock } = names();
    const slow = await claimBuild(os, alias);
    expect(slow).not.toBeNull();
    // The run was blocked for a long time; meanwhile its lock counts as
    // orphaned and another process takes it over.
    const stale = new Date(Date.now() - 6 * 60_000).toISOString();
    await writeLockDoc(os, lock, stale);
    const second = await claimBuild(os, alias);
    expect(second).not.toBeNull();
    leases.push(second!);

    // Now the slow run cleans up: that must not delete the other one's lock,
    // otherwise a third party would get it and build alongside.
    await slow!.release();
    expect(await readLockDocument(os, lock)).toBeDefined();
    await second!.release();
    expect(await readLockDocument(os, lock)).toBeUndefined();
  });

  it("the lock index carries no replicas (the cluster stays green)", async () => {
    // An automatically created index gets number_of_replicas 1; on a
    // single-node cluster a shard then stays unassigned forever and the
    // cluster is stuck on YELLOW.
    const { alias, lock } = names();
    const lease = await claimBuild(os, alias);
    leases.push(lease!);
    const settings = await os.indices.getSettings({ index: lock });
    const entry = Object.values(settings.body as Record<string, { settings?: { index?: { number_of_replicas?: string } } }>)[0];
    expect(entry?.settings?.index?.number_of_replicas).toBe("0");
  });

  it("an alias with forbidden characters yields no index names", () => {
    expect(() => buildLockName("rcsearch,foreign")).toThrow();
    expect(() => buildLockName("rcsearch-*")).toThrow();
  });
});
