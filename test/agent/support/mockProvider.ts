// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Simulated OpenAI-compatible server for the agent tests (Plan Task 7.1).
 *
 * Runs on 127.0.0.1 on a free port and speaks the same shape as a real
 * provider: `POST /v1/chat/completions` with `stream: true` answers with
 * server-sent events. The tests read what the service actually sent
 * (headers, body) instead of assuming it.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export interface MockRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}

export type MockHandler = (request: MockRequest, response: ServerResponse) => void | Promise<void>;

export interface MockProvider {
  /** Address with `/v1`, as a real profile carries it. */
  baseUrl: string;
  requests: MockRequest[];
  close(): Promise<void>;
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const parts: Buffer[] = [];
  for await (const chunk of request) parts.push(chunk as Buffer);
  if (parts.length === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    return undefined;
  }
}

export async function startMockProvider(handler: MockHandler): Promise<MockProvider> {
  const requests: MockRequest[] = [];
  const server: Server = createServer((request, response) => {
    void (async () => {
      const body = await readBody(request);
      const entry: MockRequest = {
        method: request.method ?? "",
        url: request.url ?? "",
        headers: request.headers,
        body,
      };
      requests.push(entry);
      try {
        await handler(entry, response);
      } catch (error) {
        response.statusCode = 500;
        response.end(String(error));
      }
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The mock got no port.");
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

/** Opens an SSE response stream. */
export function openStream(response: ServerResponse): void {
  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
  });
}

/** An SSE event in the shape a provider sends. */
export function frame(payload: unknown | "[DONE]"): string {
  return `data: ${typeof payload === "string" ? payload : JSON.stringify(payload)}\n\n`;
}

export interface StreamChunk {
  content?: string;
  toolCalls?: Array<{ index?: number; id?: string; name?: string; arguments?: string }>;
  finishReason?: string;
}

/** A chunk in chat-completions shape. */
export function chunk(part: StreamChunk): Record<string, unknown> {
  const delta: Record<string, unknown> = {};
  if (part.content !== undefined) delta.content = part.content;
  if (part.toolCalls !== undefined) {
    delta.tool_calls = part.toolCalls.map((call) => ({
      index: call.index ?? 0,
      ...(call.id !== undefined ? { id: call.id } : {}),
      ...(call.name !== undefined || call.arguments !== undefined
        ? { function: { ...(call.name !== undefined ? { name: call.name } : {}), ...(call.arguments !== undefined ? { arguments: call.arguments } : {}) } }
        : {}),
    }));
  }
  return {
    id: "chatcmpl-mock",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta, ...(part.finishReason !== undefined ? { finish_reason: part.finishReason } : {}) }],
  };
}

/** Answers a request with the given frames, spread over `pieces` writes. */
export function streamFrames(response: ServerResponse, frames: string[], pieces = 1): void {
  openStream(response);
  const size = Math.max(1, Math.ceil(frames.length / pieces));
  for (let index = 0; index < frames.length; index += size) {
    response.write(frames.slice(index, index + size).join(""));
  }
  response.end();
}
