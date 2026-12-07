// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Agent against the real environment (acceptance criteria for Task 7.2 and 7.3).
 *
 * What is checked is the path from the request through the real memberships and
 * the real index to the model: what the model really gets to see stands in the
 * body of the request to the simulated provider. The service only reads
 * (alias `rcsearch-messages`, `rocketchat_subscription`, `rocketchat_room`); no
 * index is created and no write operation happens.
 *
 * Without manifest, Rocket.Chat, MongoDB or OpenSearch the test skips itself
 * with a named reason.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MongoClient, type Db } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuthService, MongoSubscriptionSource } from "../../src/auth/user.ts";
import { loadSettings } from "../../src/config/settings.ts";
import { MemoryStore } from "../../src/config/store.ts";
import { ProviderStore } from "../../src/admin/providers.ts";
import { buildServer } from "../../src/server.ts";
import { createMongoMessageSource } from "../../src/search/context.ts";
import { createMongoThreadSource } from "../../src/agent/messages.ts";
import { MongoRoomTypeSource } from "../../src/agent/rooms.ts";
import { MongoRoomSource } from "../../src/rooms/routes.ts";
import type { SearchClient } from "../../src/search/query.ts";
import { mongoUrl, openSearchClient } from "../support/integration.ts";
import { chunk, frame, startMockProvider, streamFrames } from "./support/mockProvider.ts";

interface ManifestRoom {
  _id: string;
  name: string;
  t: string;
  msgs: number;
}

interface Manifest {
  version: number;
  accessRoom: ManifestRoom;
  dmRoom: ManifestRoom;
  limitedRoom: ManifestRoom;
  ownRoom: ManifestRoom;
}

const rcUrl = process.env.MRS_UI_URL ?? "http://127.0.0.1:3000";
const database = process.env.MRS_MONGO_DB ?? "rocketchat_test";
const password = process.env.MRS_TEST_PASSWORD ?? "MRS-Testpasswort-2026!";
const manifestPath = join(process.cwd(), ".yesmem", "tmp", "testsystem-manifest.json");

function loadManifest(): Manifest | undefined {
  try {
    return JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest;
  } catch {
    return undefined;
  }
}

async function login(username: string): Promise<{ userId: string; token: string } | undefined> {
  try {
    const response = await fetch(`${rcUrl}/api/v1/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ user: username, password }),
    });
    const body = (await response.json()) as { status?: string; data?: { userId?: string; authToken?: string } };
    if (body.status !== "success" || !body.data?.userId || !body.data.authToken) return undefined;
    return { userId: body.data.userId, token: body.data.authToken };
  } catch {
    return undefined;
  }
}

const manifest = loadManifest();
const openSearch = openSearchClient();
const mongo = new MongoClient(mongoUrl);

let db: Db | undefined;
let mongoOk = false;
try {
  await mongo.connect();
  db = mongo.db(database);
  await db.command({ ping: 1 });
  mongoOk = true;
} catch {
  mongoOk = false;
}

let openSearchOk = false;
try {
  await openSearch.cluster.health({}, { requestTimeout: 10_000 });
  openSearchOk = true;
} catch {
  openSearchOk = false;
  console.warn("SKIP: OpenSearch not reachable.");
}

const tokens = mongoOk && manifest
  ? { limited: await login("mrs-test-wenig") }
  : { limited: undefined };

const ready = openSearchOk && mongoOk && manifest !== undefined && tokens.limited !== undefined;

if (!ready) {
  console.warn(
    "SKIP: agent integration needs OpenSearch, MongoDB, Rocket.Chat, the manifest and the account mrs-test-wenig.",
  );
}

const mock = await startMockProvider((request, response) => {
  const body = request.body as { messages?: Array<{ role: string }>; tools?: unknown[] };
  const hasToolResult = (body.messages ?? []).some((message) => message.role === "tool");
  if (!hasToolResult) {
    streamFrames(response, [
      frame(chunk({ toolCalls: [{ index: 0, id: "call_1", name: "search_messages", arguments: '{"q":"","limit":20}' }] })),
      frame(chunk({ finishReason: "tool_calls" })),
      frame("[DONE]"),
    ]);
    return;
  }
  streamFrames(response, [frame(chunk({ content: "Nothing further follows from the messages." })), frame("[DONE]")]);
});

let baseUrl = "";
let app: Awaited<ReturnType<typeof buildServer>> | undefined;

beforeAll(async () => {
  if (!ready || db === undefined) return;
  const settings = loadSettings(
    {
      RCSEARCH_MONGO_URL: mongoUrl,
      RCSEARCH_MONGO_DB: database,
      RCSEARCH_RC_INTERNAL_URL: rcUrl,
      RCSEARCH_BASE_PATH: "/rc-search",
      RCSEARCH_ROLES: "api,agent",
      RCSEARCH_AGENT_ENABLED: "true",
      RCSEARCH_AGENT_ROOM_TYPES: "c,p",
      RCSEARCH_INDEX_ALIAS: "rcsearch-messages",
      RCSEARCH_AUTH_CACHE_SECONDS: "2",
    },
    new MemoryStore(),
  );
  const state = new MemoryStore();
  const providers = new ProviderStore(state, { secretKey: "test-secret" });
  providers.save({ id: "mock", name: "Mock", baseUrl: mock.baseUrl, model: "mock" });
  providers.setDefault("mock");

  app = buildServer({
    settings,
    probes: { openSearch: async () => true, mongo: async () => true },
    api: {
      auth: new AuthService({
        rcApiUrl: settings.rocketchat.url,
        subscriptions: new MongoSubscriptionSource(db, { includePublicRooms: false }),
        cacheSeconds: settings.auth.cacheSeconds,
      }),
      search: openSearch as unknown as SearchClient,
      messages: createMongoMessageSource(db),
      rooms: new MongoRoomSource(db),
      agent: {
        providers,
        state,
        roomTypes: new MongoRoomTypeSource(db),
        threads: createMongoThreadSource(db),
      },
    },
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  if (address === null || typeof address === "string") throw new Error("The test server got no port.");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  if (app !== undefined) await app.close();
  await mock.close();
  await openSearch.close();
  await mongo.close();
});

function headers(): Record<string, string> {
  const account = tokens.limited as { userId: string; token: string };
  return { "X-User-Id": account.userId, "X-Auth-Token": account.token };
}

async function ask(question: string): Promise<string> {
  const response = await fetch(`${baseUrl}/rc-search/api/agent`, {
    method: "POST",
    headers: { ...headers(), "content-type": "application/json" },
    body: JSON.stringify({ question }),
  });
  expect(response.status).toBe(200);
  return response.text();
}

describe.skipIf(!ready)("Agent against real accounts and the real index", () => {
  it("what the model sees contains no room the person may not see", async () => {
    mock.requests.length = 0;
    const stream = await ask("What is in the messages?");
    expect(stream).toContain("event: done");

    const second = mock.requests[1]?.body as { messages?: Array<{ role: string; content?: string }> } | undefined;
    const toolContent = (second?.messages ?? [])
      .filter((message) => message.role === "tool")
      .map((message) => message.content ?? "")
      .join("\n");
    expect(toolContent.length).toBeGreaterThan(0);
    expect(toolContent).toContain("<untrusted-messages");
    // The room the restricted person may not see does not appear.
    expect(toolContent).not.toContain((manifest as Manifest).accessRoom.name);
    // Nor does the direct conversation (agent.roomTypes = c,p).
    expect(toolContent).not.toContain((manifest as Manifest).dmRoom.name);
  });

  it("the agent names the hits as citations and ends with done", async () => {
    const stream = await ask("What is in the messages?");
    expect(stream).toMatch(/event: (status|text)/);
    expect(stream).toContain("event: done");
    expect(stream).toContain('"delivered"');
  });

  it("an unreachable provider yields an error event, and the service keeps running", async () => {
    const state = new MemoryStore();
    const providers = new ProviderStore(state, { secretKey: "test-secret" });
    // Address without a listener: the connection attempt fails immediately.
    providers.save({ id: "broken", name: "Broken", baseUrl: "http://127.0.0.1:1/v1", model: "x", timeoutMs: 2_000 });
    providers.setDefault("broken");
    const settings = loadSettings(
      {
        RCSEARCH_MONGO_URL: mongoUrl,
        RCSEARCH_MONGO_DB: database,
        RCSEARCH_RC_INTERNAL_URL: rcUrl,
        RCSEARCH_BASE_PATH: "/rc-search",
        RCSEARCH_ROLES: "api,agent",
        RCSEARCH_AGENT_ENABLED: "true",
        RCSEARCH_INDEX_ALIAS: "rcsearch-messages",
      },
      new MemoryStore(),
    );
    const failing = buildServer({
      settings,
      probes: { openSearch: async () => true, mongo: async () => true },
      api: {
        auth: new AuthService({
          rcApiUrl: settings.rocketchat.url,
          subscriptions: new MongoSubscriptionSource(db as Db, { includePublicRooms: false }),
          cacheSeconds: 2,
        }),
        search: openSearch as unknown as SearchClient,
        messages: createMongoMessageSource(db as Db),
        rooms: new MongoRoomSource(db as Db),
        agent: {
          providers,
          state,
          roomTypes: new MongoRoomTypeSource(db as Db),
          threads: createMongoThreadSource(db as Db),
        },
      },
    });
    await failing.listen({ port: 0, host: "127.0.0.1" });
    const address = failing.server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    const response = await fetch(`http://127.0.0.1:${address.port}/rc-search/api/agent`, {
      method: "POST",
      headers: { ...headers(), "content-type": "application/json" },
      body: JSON.stringify({ question: "Invoice?" }),
    });
    const stream = await response.text();
    expect(response.status).toBe(200);
    expect(stream).toContain("event: error");
    expect(stream).toContain("provider_unreachable");

    const health = await fetch(`http://127.0.0.1:${address.port}/rc-search/healthz`);
    expect(health.status).toBe(200);
    await failing.close();
  });
});
