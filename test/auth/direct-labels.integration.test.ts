// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The direct-room labels against the real local test system (release 1.1.0,
 * point 9).
 *
 * Read-only: it checks what the real subscriptions of the two test accounts
 * carry. The point of the test is the per-viewer asymmetry — the same room has
 * a different name for each participant, and that is exactly why the name may
 * not come from the index.
 *
 * Without MongoDB or the manifest the test skips itself with a named reason.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MongoClient } from "mongodb";
import { afterAll, describe, expect, it } from "vitest";
import { MongoSubscriptionSource } from "../../src/auth/user.ts";
import { mongoUrl } from "../support/integration.ts";

const database = process.env.MRS_MONGO_DB ?? "rocketchat_test";

interface Manifest {
  dmRoom: { _id: string; msgs: number };
  accessRoom: { _id: string };
}

function loadManifest(): Manifest | undefined {
  try {
    return JSON.parse(readFileSync(join(process.cwd(), ".yesmem", "tmp", "testsystem-manifest.json"), "utf8")) as Manifest;
  } catch {
    return undefined;
  }
}

const manifest = loadManifest();
const mongo = new MongoClient(mongoUrl);

let ready = false;
try {
  await mongo.connect();
  await mongo.db(database).command({ ping: 1 });
  ready = manifest !== undefined;
} catch {
  ready = false;
}

afterAll(async () => {
  await mongo.close();
});

async function userIdOf(username: string): Promise<string | undefined> {
  const row = (await mongo
    .db(database)
    .collection("users")
    .findOne({ username }, { projection: { _id: 1 } })) as { _id?: unknown } | null;
  return typeof row?._id === "string" ? row._id : undefined;
}

describe.skipIf(!ready)("direct-room labels from the real subscriptions", () => {
  it("names the same room differently for each participant", async () => {
    const dm = manifest?.dmRoom;
    expect(dm).toBeDefined();
    const full = await userIdOf("mrs-test-viel");
    const limited = await userIdOf("mrs-test-wenig");
    expect(full).toBeDefined();
    expect(limited).toBeDefined();

    const source = new MongoSubscriptionSource(mongo.db(database));
    const fullLabels = await source.directLabelsFor(full as string);
    const limitedLabels = await source.directLabelsFor(limited as string);

    const forFull = fullLabels.get((dm as { _id: string })._id);
    const forLimited = limitedLabels.get((dm as { _id: string })._id);
    expect(forFull?.name).toBe("mrs-test-wenig");
    expect(forLimited?.name).toBe("mrs-test-viel");
    expect(forFull?.name).not.toBe(forLimited?.name);
    // The display names come along and are not empty.
    expect(forFull?.fname).toBeTruthy();
    expect(forLimited?.fname).toBeTruthy();
  });

  it("carries no label for a channel — only direct rooms are read", async () => {
    const access = manifest?.accessRoom;
    expect(access).toBeDefined();
    const full = await userIdOf("mrs-test-viel");
    const source = new MongoSubscriptionSource(mongo.db(database));
    const labels = await source.directLabelsFor(full as string);
    expect(labels.has((access as { _id: string })._id)).toBe(false);
  });
});
