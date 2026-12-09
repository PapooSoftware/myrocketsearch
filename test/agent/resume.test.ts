// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A run that survives a lost connection (2.0.0).
 *
 * In production the answer broke with net::ERR_NETWORK_CHANGED as soon as the
 * network was gone for a moment. The run must not end there: it keeps running,
 * buffers its events, and a resume request continues the same run — no second
 * question to the model, no second daily request, no lost or doubled text.
 *
 * What is measured here is the route over a real socket: the run is scripted,
 * the connection is cut with AbortController (the browser's own path).
 */

import type { AddressInfo } from "node:net";
import Fastify, { type FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";
import { AuthService, type FetchLike } from "../../src/auth/user.ts";
import { MemoryStore } from "../../src/config/store.ts";
import { ProviderStore } from "../../src/admin/providers.ts";
import { registerAgentRoutes, type AgentRouteSettings } from "../../src/agent/routes.ts";
import type { AgentEvent, RunOptions } from "../../src/agent/run.ts";
import type { SearchClient } from "../../src/search/query.ts";

const fetchImpl: FetchLike = async (_url, init) => {
  const token = (init?.headers ?? {})["X-Auth-Token"];
  if (token === "user") {
    return { status: 200, json: async () => ({ success: true, _id: "u-user", username: "mira", roles: ["user"] }) };
  }
  if (token === "other") {
    return { status: 200, json: async () => ({ success: true, _id: "u-other", username: "bo", roles: ["user"] }) };
  }
  return { status: 401, json: async () => ({ success: false }) };
};

const settings: AgentRouteSettings = {
  enabled: true,
  allowedRoles: ["user"],
  roomTypes: ["c", "p"],
  maxSteps: 3,
  maxMessages: 20,
  maxRunSeconds: 90,
  systemPrompt: "Answer briefly.",
  requestsPerDay: 50,
  warnExternal: true,
  uiLanguage: "de",
};

/** One step of a scripted run: an event, or a wait until the test opens the gate. */
type Step = AgentEvent | { wait: Promise<void> };

interface Harness {
  app: FastifyInstance;
  url: string;
  state: MemoryStore;
  seen: RunOptions[];
  /** Aborted when the run's signal fires (the provider side of a stop). */
  aborted: boolean[];
}

async function build(
  options: { script: Step[]; graceMs?: number; maxRunFrames?: number } = { script: [] },
): Promise<Harness> {
  const state = new MemoryStore();
  const providers = new ProviderStore(state, { secretKey: "test-secret" });
  providers.save({ id: "privat", name: "P", baseUrl: "https://llm.invalid/v1", model: "m", apiKey: "sk" });
  providers.setDefault("privat");
  const app = Fastify();
  const seen: RunOptions[] = [];
  const aborted: boolean[] = [];
  registerAgentRoutes(app, {
    basePath: "/rc-search",
    auth: new AuthService({
      rcApiUrl: "http://rc.invalid",
      subscriptions: { roomsFor: async () => new Set(["channel"]) },
      cacheSeconds: 0,
      fetchImpl,
    }),
    settings: () => settings,
    providers,
    state,
    search: {} as SearchClient,
    alias: "rcsearch-messages",
    searchConfig: { pageSize: 25, recencyWeight: 0.2, recencyHalfLifeDays: 180 },
    messages: { findMessage: async () => undefined, neighbours: async () => ({ before: [], after: [] }) },
    rooms: { listFor: async () => [], listByIds: async () => [] },
    threads: { thread: async () => [] },
    roomTypes: { typesFor: async (rids: string[]) => new Map(rids.map((rid) => [rid, "c"])) },
    run: async function* (input: RunOptions) {
      seen.push(input);
      aborted.push(false);
      const index = aborted.length - 1;
      input.signal?.addEventListener("abort", () => {
        aborted[index] = true;
      });
      for (const step of options.script) {
        if ("type" in step) yield step;
        else await step.wait;
      }
    },
    ...(options.graceMs !== undefined ? { runGraceMs: options.graceMs } : {}),
    ...(options.maxRunFrames !== undefined ? { maxRunFrames: options.maxRunFrames } : {}),
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as AddressInfo;
  return { app, url: `http://127.0.0.1:${address.port}/rc-search`, state, seen, aborted };
}

function headers(who: "user" | "other" = "user"): Record<string, string> {
  return { "x-user-id": `u-${who}`, "x-auth-token": who, "content-type": "application/json" };
}

/** A stop carries no body, so it announces no content type. */
function stopHeaders(who: "user" | "other" = "user"): Record<string, string> {
  return { "x-user-id": `u-${who}`, "x-auth-token": who };
}

/** One frame of the stream as the client reads it. */
interface ReadFrame {
  seq: number | undefined;
  name: string;
  data: Record<string, unknown>;
}

/**
 * Reads frames from a response until `stop` says so, then lets go of the
 * connection without ending it for the server (reader.cancel).
 */
async function readFrames(response: Response, stop: (frames: ReadFrame[]) => boolean): Promise<ReadFrame[]> {
  const body = response.body;
  if (body === null) throw new Error("no body");
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const frames: ReadFrame[] = [];
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        const match = /\n\n/.exec(buffer);
        if (match === null) break;
        const block = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + 2);
        let seq: number | undefined;
        let name = "";
        const data: string[] = [];
        for (const line of block.split("\n")) {
          if (line.startsWith("id:")) seq = Number(line.slice(3).trim());
          else if (line.startsWith("event:")) name = line.slice(6).trim();
          else if (line.startsWith("data:")) data.push(line.slice(5).trim());
        }
        if (name === "") continue;
        frames.push({ seq, name, data: JSON.parse(data.join("\n")) as Record<string, unknown> });
      }
      if (stop(frames)) return frames;
    }
    return frames;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

function nonEmpty(frames: ReadFrame[]): boolean {
  return frames.length > 0;
}

describe("POST /api/agent: the run survives the connection", () => {
  it("names the run in a header, so a lost client can find it again", async () => {
    const harness = await build({ script: [{ type: "done", steps: 0, delivered: 0, citations: [] }] });
    const response = await fetch(`${harness.url}/api/agent`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ question: "Invoice?" }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-agent-run")).toMatch(/^[A-Za-z0-9_-]{16,}$/);
    await response.text();
    await harness.app.close();
  });

  it("a client that loses the connection does not abort the run at the provider", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const harness = await build({
      script: [
        { type: "status", text: "working" },
        { wait: gate },
        { type: "text", text: "The invoice is paid." },
        { type: "done", steps: 0, delivered: 0, citations: [] },
      ],
    });

    const controller = new AbortController();
    const response = await fetch(`${harness.url}/api/agent`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ question: "Invoice?" }),
      signal: controller.signal,
    });
    const runId = response.headers.get("x-agent-run");
    await readFrames(response, nonEmpty);
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(harness.aborted[0]).toBe(false);
    // The run is still alive: the person is not allowed to start a second one.
    const second = await fetch(`${harness.url}/api/agent`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ question: "Second?" }),
    });
    expect(second.status).toBe(429);
    await second.text();

    // The buffer kept everything the lost client no longer saw.
    release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const resume = await fetch(`${harness.url}/api/agent/runs/${runId}/events?after=0`, { headers: headers() });
    expect(resume.status).toBe(200);
    const frames = await readFrames(resume, (list) => list.some((frame) => frame.name === "done"));
    expect(frames.map((frame) => frame.name)).toEqual(["status", "text", "done"]);
    expect(frames[1]?.data.text).toBe("The invoice is paid.");
    await harness.app.close();
  });

  it("a resume delivers the missed and the live events in order, without doubling one", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const harness = await build({
      script: [
        { type: "text", text: "first " },
        { type: "text", text: "second " },
        { wait: gate },
        { type: "text", text: "third" },
        { type: "done", steps: 0, delivered: 0, citations: [] },
      ],
    });

    const controller = new AbortController();
    const response = await fetch(`${harness.url}/api/agent`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ question: "Invoice?" }),
      signal: controller.signal,
    });
    const runId = response.headers.get("x-agent-run");
    const seenFrames = await readFrames(response, (list) => list.length >= 2);
    expect(seenFrames.map((frame) => frame.data.text)).toEqual(["first ", "second "]);
    const lastSeq = seenFrames[seenFrames.length - 1]?.seq;
    expect(typeof lastSeq).toBe("number");
    controller.abort();

    // The live part arrives after the resume has already replayed the missed one.
    const resumed = fetch(`${harness.url}/api/agent/runs/${runId}/events?after=${String(lastSeq)}`, {
      headers: headers(),
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    const frames = await readFrames(await resumed, (list) => list.some((frame) => frame.name === "done"));
    expect(frames.map((frame) => frame.data.text ?? frame.name)).toEqual(["third", "done"]);
    // The sequence numbers continue without a gap and without a repeat.
    expect(frames[0]?.seq).toBe((lastSeq ?? 0) + 1);
    await harness.app.close();
  });

  it("only the owner may resume; a foreign person gets 404", async () => {
    const harness = await build({ script: [{ type: "done", steps: 0, delivered: 0, citations: [] }] });
    const response = await fetch(`${harness.url}/api/agent`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ question: "Invoice?" }),
    });
    const runId = response.headers.get("x-agent-run");
    await response.text();

    const foreign = await fetch(`${harness.url}/api/agent/runs/${runId}/events?after=0`, { headers: headers("other") });
    expect(foreign.status).toBe(404);
    const unknown = await fetch(`${harness.url}/api/agent/runs/does-not-exist${runId}/events?after=0`, {
      headers: headers(),
    });
    expect(unknown.status).toBe(404);
    await harness.app.close();
  });

  it("an explicit stop ends the run at the provider and frees the person", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const harness = await build({
      script: [{ type: "status", text: "working" }, { wait: gate }, { type: "text", text: "late" }],
    });
    const controller = new AbortController();
    const response = await fetch(`${harness.url}/api/agent`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ question: "Invoice?" }),
      signal: controller.signal,
    });
    const runId = response.headers.get("x-agent-run");
    await readFrames(response, nonEmpty);
    controller.abort();

    const stopped = await fetch(`${harness.url}/api/agent/runs/${runId}`, { method: "DELETE", headers: stopHeaders() });
    expect(stopped.status).toBe(200);
    release();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(harness.aborted[0]).toBe(true);

    const next = await fetch(`${harness.url}/api/agent`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ question: "Next?" }),
    });
    expect(next.status).toBe(200);
    await next.text();
    await harness.app.close();
  });

  it("a foreign person cannot stop the run", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const harness = await build({ script: [{ type: "status", text: "working" }, { wait: gate }] });
    const controller = new AbortController();
    const response = await fetch(`${harness.url}/api/agent`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ question: "Invoice?" }),
      signal: controller.signal,
    });
    const runId = response.headers.get("x-agent-run");
    await readFrames(response, nonEmpty);
    controller.abort();

    const stopped = await fetch(`${harness.url}/api/agent/runs/${runId}`, {
      method: "DELETE",
      headers: stopHeaders("other"),
    });
    expect(stopped.status).toBe(404);
    release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(harness.aborted[0]).toBe(false);
    await harness.app.close();
  });

  it("counts the daily limit once, however often the answer is resumed", async () => {
    const harness = await build({
      script: [
        { type: "text", text: "a" },
        { type: "text", text: "b" },
        { type: "done", steps: 0, delivered: 0, citations: [] },
      ],
    });
    const response = await fetch(`${harness.url}/api/agent`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ question: "Invoice?" }),
    });
    const runId = response.headers.get("x-agent-run");
    await readFrames(response, (list) => list.some((frame) => frame.name === "done"));

    for (let round = 0; round < 2; round += 1) {
      const resume = await fetch(`${harness.url}/api/agent/runs/${runId}/events?after=0`, { headers: headers() });
      await readFrames(resume, (list) => list.some((frame) => frame.name === "done"));
    }
    // One question, one entry in the counter for the day.
    const counted = harness.state.list().filter(([key]) => key.startsWith("agent.daily.20"));
    expect(counted).toHaveLength(1);
    expect(counted[0]?.[1]).toBe("1");
    await harness.app.close();
  });

  it("a finished run is still resumable inside the grace period", async () => {
    const harness = await build({
      graceMs: 60_000,
      script: [{ type: "text", text: "kept" }, { type: "done", steps: 0, delivered: 0, citations: [] }],
    });
    const response = await fetch(`${harness.url}/api/agent`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ question: "Invoice?" }),
    });
    const runId = response.headers.get("x-agent-run");
    await readFrames(response, (list) => list.some((frame) => frame.name === "done"));

    const resume = await fetch(`${harness.url}/api/agent/runs/${runId}/events?after=0`, { headers: headers() });
    expect(resume.status).toBe(200);
    expect(await resume.text()).toContain("kept");
    await harness.app.close();
  });

  it("after the grace period the run is gone with 410", async () => {
    const harness = await build({
      graceMs: 0,
      script: [{ type: "text", text: "gone" }, { type: "done", steps: 0, delivered: 0, citations: [] }],
    });
    const response = await fetch(`${harness.url}/api/agent`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ question: "Invoice?" }),
    });
    const runId = response.headers.get("x-agent-run");
    await readFrames(response, (list) => list.some((frame) => frame.name === "done"));

    await new Promise((resolve) => setTimeout(resolve, 20));
    const resume = await fetch(`${harness.url}/api/agent/runs/${runId}/events?after=0`, { headers: headers() });
    expect(resume.status).toBe(410);
    await harness.app.close();
  });

  it("a resume that asks for frames already dropped from the buffer is refused, not silently completed", async () => {
    const harness = await build({
      graceMs: 60_000,
      maxRunFrames: 3,
      script: [
        { type: "text", text: "1" },
        { type: "text", text: "2" },
        { type: "text", text: "3" },
        { type: "text", text: "4" },
        { type: "done", steps: 0, delivered: 0, citations: [] },
      ],
    });
    const response = await fetch(`${harness.url}/api/agent`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ question: "Invoice?" }),
    });
    const runId = response.headers.get("x-agent-run");
    await readFrames(response, (list) => list.some((frame) => frame.name === "done"));

    // Frames 1 and 2 already fell out of the three-frame window.
    const gap = await fetch(`${harness.url}/api/agent/runs/${runId}/events?after=0`, { headers: headers() });
    expect(gap.status).toBe(410);
    // The newest frames are still there.
    const fresh = await fetch(`${harness.url}/api/agent/runs/${runId}/events?after=2`, { headers: headers() });
    expect(fresh.status).toBe(200);
    const frames = await readFrames(fresh, (list) => list.some((frame) => frame.name === "done"));
    expect(frames.map((frame) => frame.data.text ?? frame.name)).toEqual(["3", "4", "done"]);
    await harness.app.close();
  });

  it("a new question drops the answers nobody asked for any more", async () => {
    const harness = await build({
      graceMs: 0,
      script: [{ type: "text", text: "gone" }, { type: "done", steps: 0, delivered: 0, citations: [] }],
    });
    const first = await fetch(`${harness.url}/api/agent`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ question: "Invoice?" }),
    });
    const runId = first.headers.get("x-agent-run");
    await readFrames(first, (list) => list.some((frame) => frame.name === "done"));
    await new Promise((resolve) => setTimeout(resolve, 20));

    // The next question is the moment the old run is let go of: without the
    // sweep the map would grow with every question ever asked.
    const next = await fetch(`${harness.url}/api/agent`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ question: "Next?" }),
    });
    await readFrames(next, (list) => list.some((frame) => frame.name === "done"));

    const stale = await fetch(`${harness.url}/api/agent/runs/${runId}/events?after=0`, { headers: headers() });
    expect(stale.status, "a swept run is gone, not merely expired").toBe(404);
    await harness.app.close();
  });

  it("keeps the finished run out of the way of a new question", async () => {
    const harness = await build({ script: [{ type: "done", steps: 0, delivered: 0, citations: [] }] });
    const response = await fetch(`${harness.url}/api/agent`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ question: "Invoice?" }),
    });
    await readFrames(response, (list) => list.some((frame) => frame.name === "done"));
    const next = await fetch(`${harness.url}/api/agent`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ question: "Next?" }),
    });
    expect(next.status).toBe(200);
    await next.text();
    await harness.app.close();
  });

  it("a reader that never saw a frame cannot continue: the run ends with it", async () => {
    // The run id travels in the response head, and the head only goes out with
    // the first frame. A connection that dies before that leaves a client that
    // cannot address the run: it must end there instead of burning provider time
    // and the person's quota.
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const harness = await build({
      script: [{ wait: gate }, { type: "text", text: "late" }, { type: "done", steps: 0, delivered: 0, citations: [] }],
    });
    const controller = new AbortController();
    // Deliberately not awaited: no frame is produced, so no head arrives.
    const pending = fetch(`${harness.url}/api/agent`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ question: "Invoice?" }),
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    controller.abort();
    await pending.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 150));
    release();

    expect(harness.aborted[0], "the run ends with the reader that never saw an id").toBe(true);
    const next = await fetch(`${harness.url}/api/agent`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ question: "Next?" }),
    });
    expect(next.status, "the person is free again").toBe(200);
    await next.text();
    await harness.app.close();
  });

  it("refuses a resume whose sequence number is beyond the run", async () => {
    const harness = await build({
      graceMs: 60_000,
      script: [{ type: "text", text: "a" }, { type: "done", steps: 0, delivered: 0, citations: [] }],
    });
    const response = await fetch(`${harness.url}/api/agent`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ question: "Invoice?" }),
    });
    const runId = response.headers.get("x-agent-run");
    await readFrames(response, (list) => list.some((frame) => frame.name === "done"));

    const ahead = await fetch(`${harness.url}/api/agent/runs/${runId}/events?after=99`, { headers: headers() });
    expect(ahead.status, "a hole no frame can fill").toBe(410);
    await harness.app.close();
  });

  it("does not hold more than four readers on one run", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const harness = await build({
      graceMs: 60_000,
      script: [{ type: "status", text: "working" }, { wait: gate }],
    });
    const controller = new AbortController();
    const first = await fetch(`${harness.url}/api/agent`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ question: "Invoice?" }),
      signal: controller.signal,
    });
    const runId = first.headers.get("x-agent-run");
    await readFrames(first, nonEmpty);
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 100));

    // Three resumes plus the one the POST holds (it releases when the socket
    // goes) fill the room; the next one is refused instead of holding a socket
    // for nothing.
    const readers = Array.from({ length: 4 }, () =>
      fetch(`${harness.url}/api/agent/runs/${runId}/events?after=0`, { headers: headers() }),
    );
    const opened = await Promise.all(readers);
    expect(opened.map((entry) => entry.status)).toEqual([200, 200, 200, 200]);
    const extra = await fetch(`${harness.url}/api/agent/runs/${runId}/events?after=0`, { headers: headers() });
    expect(extra.status, "no reader beyond the cap").toBe(429);
    release();
    await Promise.allSettled(opened.map((entry) => entry.text()));
    await harness.app.close();
  });
});
