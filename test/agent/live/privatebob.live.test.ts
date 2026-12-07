// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Live test against the test provider privateBob (card K-009).
 *
 * Separate from all other tests: it talks to a real gateway and depends on a
 * local file that is not in the repository. If the file is missing, the test
 * skips itself with a named reason — then the suite stays green without anyone
 * believing nothing was checked here.
 *
 * The key is only read from the file and never printed.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { chat, testProfile, type ChatMessage, type ProviderConnection, type ProviderEvent } from "../../../src/agent/provider.ts";

const envPath = process.env.MRS_LLM_ENV ?? join(process.cwd(), ".yesmem", "tmp", "llm", "privatebob.env");

function readEnv(): ProviderConnection | undefined {
  try {
    const values = new Map<string, string>();
    for (const line of readFileSync(envPath, "utf8").split("\n")) {
      const match = /^(MRS_LLM_[A-Z_]+)=(.*)$/.exec(line.trim());
      if (match?.[1] !== undefined && match[2] !== undefined) values.set(match[1], match[2]);
    }
    const baseUrl = values.get("MRS_LLM_BASE_URL");
    const model = values.get("MRS_LLM_MODEL");
    const apiKey = values.get("MRS_LLM_API_KEY");
    if (!baseUrl || !model || !apiKey) return undefined;
    return { id: "privatebob", name: "privateBob", baseUrl, model, apiKey, timeoutMs: 30_000, external: true };
  } catch {
    return undefined;
  }
}

const connection = readEnv();

if (connection === undefined) {
  console.warn(`SKIP: privateBob live test without local file (${envPath}); no key, no call.`);
}

describe.skipIf(connection === undefined)("privateBob through the gateway", () => {
  const profile = connection as ProviderConnection;

  it("the connection test proves reachability, tool capability and latency", async () => {
    const result = await testProfile(profile);
    // The output is the proof for the report; the key is not in it.
    console.log(
      `privateBob: ok=${result.ok} supportsTools=${result.supportsTools} latencyMs=${result.latencyMs} model=${result.model ?? "?"}` +
        (result.error ? ` error=${result.error}` : ""),
    );
    expect(result.ok).toBe(true);
    expect(result.supportsTools).toBe(true);
    expect(result.latencyMs).toBeGreaterThan(0);
    expect(result.error).toBeUndefined();
  }, 60_000);

  it("chat() calls a tool and then streams the answer", async () => {
    const tools = [
      {
        name: "search_messages",
        description: "Searches the messages of the user's own rooms.",
        parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
      },
    ];
    const messages: ChatMessage[] = [
      { role: "system", content: "Answer briefly and cite with [1]. " },
      { role: "user", content: "Search for invoice; use the tool." },
    ];

    const first: ProviderEvent[] = [];
    for await (const event of chat(profile, messages, tools, { timeoutMs: 30_000 })) first.push(event);
    const call = first.find((event) => event.type === "tool_call");
    expect(call).toBeDefined();
    if (call?.type !== "tool_call") throw new Error("no tool call");
    expect(call.name).toBe("search_messages");
    expect(() => JSON.parse(call.arguments) as unknown).not.toThrow();
    expect(first.at(-1)?.type).toBe("done");

    const withResult: ChatMessage[] = [
      ...messages,
      { role: "assistant", content: null, toolCalls: [{ id: call.id, name: call.name, arguments: call.arguments }] },
      {
        role: "tool",
        toolCallId: call.id,
        content: JSON.stringify({ messages: [{ n: 1, id: "m1", room: "accounting", text: "Invoice 4711 is paid." }] }),
      },
    ];
    const started = Date.now();
    let firstText: number | undefined;
    let text = "";
    for await (const event of chat(profile, withResult, tools, { timeoutMs: 30_000 })) {
      if (event.type === "text") {
        firstText = firstText ?? Date.now() - started;
        text += event.text;
      }
    }
    console.log(`privateBob: first text part after ${firstText ?? "?"} ms, ${text.length} characters`);
    expect(firstText).toBeDefined();
    expect(text.length).toBeGreaterThan(0);
  }, 60_000);
});
