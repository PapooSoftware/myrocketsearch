// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Events of the agent search: read the stream and translate it into events.
 *
 * The service answers as server-sent events (docs/agent-backend.md,
 * section 3). `EventSource` is out because the request is a POST with a body;
 * therefore `fetch` with a readable stream. Two tasks, both without DOM and
 * thus testable: assemble frames (`SseParser`) and read the stream
 * (`askAgent`).
 */

import type { AgentContextHit, SavedScope } from "../api.ts";

export interface AgentCitation {
  n: number;
  id: string;
  room?: string;
  ts?: string;
  author?: string;
}

/** One turn of the conversation as the interface sends it to the service (K-067). */
export interface ConversationTurn {
  question: string;
  answer: string;
}

export type AgentEvent =
  | { type: "status"; text: string }
  | { type: "text"; text: string }
  | ({ type: "citation" } & AgentCitation)
  | {
      type: "done";
      steps: number;
      delivered: number;
      citations: number[];
      context?: number;
      /** Estimated input size of the run in tokens (K-067). */
      inputTokens?: number;
      /** Turns that the profile's context window no longer yielded (K-067). */
      droppedTurns?: number;
      /**
       * True when the provider cut off the answer at the output limit
       * (K-091): the text arrived, but is not the end of the answer.
       */
      truncatedByLimit?: boolean;
    }
  | { type: "error"; code: string; message?: string };

const KNOWN = new Set(["status", "text", "citation", "done", "error"]);

/**
 * Upper limit for a started frame. The service writes small frames;
 * a stream without separator would otherwise let the buffer grow without bound
 * and make the search for the separator quadratically expensive.
 */
const MAX_BUFFER = 1_000_000;

/** One frame of the stream as the service writes it (also for tests). */
export function frameOf(event: AgentEvent): string {
  const { type, ...payload } = event;
  return `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * A finished frame becomes an event. Unknown names and frames without
 * body yield nothing; unusable JSON is reported as a protocol error,
 * so that the view does not silently stand still in the middle of the answer.
 */
export function parseFrame(block: string): AgentEvent | undefined {
  let name = "";
  const data: string[] = [];
  for (const line of block.split(/\r\n|\n|\r/)) {
    // Comment lines (": keep-alive") contribute nothing.
    if (line.length === 0 || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    const raw = colon === -1 ? "" : line.slice(colon + 1);
    const value = raw.startsWith(" ") ? raw.slice(1) : raw;
    if (field === "event") name = value.trim();
    else if (field === "data") data.push(value);
  }
  if (data.length === 0 || !KNOWN.has(name)) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(data.join("\n"));
  } catch {
    return { type: "error", code: "protocol", message: "The stream carries an unreadable line." };
  }
  const body = asRecord(parsed);
  if (body === undefined) return { type: "error", code: "protocol", message: "The stream carries an unreadable line." };

  switch (name) {
    case "status":
    case "text": {
      const text = optionalText(body.text);
      return text === undefined ? undefined : { type: name, text };
    }
    case "citation": {
      const n = typeof body.n === "number" && Number.isFinite(body.n) ? body.n : undefined;
      const id = typeof body.id === "string" && body.id.length > 0 ? body.id : undefined;
      if (n === undefined || id === undefined) return undefined;
      const citation: AgentEvent = { type: "citation", n, id };
      if (optionalText(body.room) !== undefined) citation.room = body.room as string;
      if (optionalText(body.ts) !== undefined) citation.ts = body.ts as string;
      if (optionalText(body.author) !== undefined) citation.author = body.author as string;
      return citation;
    }
    case "done": {
      const numbers = Array.isArray(body.citations)
        ? body.citations.filter((value): value is number => typeof value === "number" && Number.isFinite(value))
        : [];
      // The effective number of context hits; if it is missing, none stood in the prompt.
      const context =
        typeof body.context === "number" && Number.isFinite(body.context) ? body.context : undefined;
      // Input size and shortened turns (K-067); both are estimates
      // of the service, not mandatory fields.
      const inputTokens =
        typeof body.inputTokens === "number" && Number.isFinite(body.inputTokens) ? body.inputTokens : undefined;
      const droppedTurns =
        typeof body.droppedTurns === "number" && Number.isFinite(body.droppedTurns) ? body.droppedTurns : undefined;
      // Only `true` is the signal (K-091); a foreign stream can send any value.
      const truncatedByLimit = body.truncatedByLimit === true;
      return {
        type: "done",
        steps: typeof body.steps === "number" ? body.steps : 0,
        delivered: typeof body.delivered === "number" ? body.delivered : 0,
        citations: numbers,
        ...(context !== undefined ? { context } : {}),
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(droppedTurns !== undefined ? { droppedTurns } : {}),
        ...(truncatedByLimit ? { truncatedByLimit: true } : {}),
      };
    }
    default: {
      const code = optionalText(body.code) ?? "internal";
      const message = optionalText(body.message);
      return message === undefined ? { type: "error", code } : { type: "error", code, message };
    }
  }
}

/**
 * Assembles frames from arbitrarily cut pieces. A started
 * frame is held back, not guessed: otherwise half an event would stand in the middle of the
 * answer.
 */
export class SseParser {
  #buffer = "";
  /** Where the last search began: without this mark every piece searches from 0. */
  #scanFrom = 0;

  push(chunk: string): AgentEvent[] {
    this.#buffer += chunk;
    if (this.#buffer.length > MAX_BUFFER) {
      this.#buffer = "";
      this.#scanFrom = 0;
      return [{ type: "error", code: "protocol", message: "The stream delivers no complete lines." }];
    }
    const events: AgentEvent[] = [];
    for (;;) {
      // Search only from the last hit position: a separator cannot lie before
      // the already checked part, otherwise every request would be quadratic.
      const match = /\r\n\r\n|\n\n|\r\r/g;
      match.lastIndex = Math.max(0, this.#scanFrom - 3);
      const found = match.exec(this.#buffer);
      if (found === null) {
        this.#scanFrom = this.#buffer.length;
        break;
      }
      const block = this.#buffer.slice(0, found.index);
      this.#buffer = this.#buffer.slice(found.index + found[0].length);
      this.#scanFrom = 0;
      const event = parseFrame(block);
      if (event !== undefined) events.push(event);
    }
    return events;
  }

  /** At the end of a stream a remainder without conclusion stays: it is discarded. */
  end(): AgentEvent[] {
    this.#buffer = "";
    this.#scanFrom = 0;
    return [];
  }
}

/**
 * The code of an error before the stream (K-101a).
 *
 * The service sends a fixed code in the body; it is more precise than the status
 * (429 means "daily limit" or "a request is already running"). If it is missing,
 * the status decides as before.
 */
export function serviceErrorCode(code: string | undefined, status: number): string {
  switch (code) {
    case "unauthorized":
      return "auth";
    case "forbidden":
    case "admin_required":
      return "forbidden";
    case "agent_disabled":
    case "role_unavailable":
    case "service_unavailable":
      return "unavailable";
    case "no_provider":
    case "provider_not_found":
    case "provider_incomplete":
    case "secret_key_missing":
      return "no_provider";
    case "daily_limit_reached":
    case "rate_limited":
      return "limit";
    case "agent_busy":
      return "busy";
    case "body_too_large":
      return "too_large";
    case "internal_error":
      return "internal";
    default:
      return httpErrorCode(status);
  }
}

/** Errors before the stream are HTTP statuses; the event carries only the code. */
export function httpErrorCode(status: number): string {
  switch (status) {
    case 401:
      return "auth";
    case 403:
      return "forbidden";
    case 404:
      return "unavailable";
    case 409:
      return "no_provider";
    case 429:
      return "limit";
    case 413:
      // The conversation's history is larger than the request limit (K-067).
      return "too_large";
    default:
      return "internal";
  }
}

export interface AskOptions {
  /** Address of the endpoint, already with prefix (e.g. `/rc-search/api/agent`). */
  url: string;
  tokens: { userId?: string; token?: string };
  question: string;
  /**
   * The search state the question belongs to (K-024). The service appends the
   * history to the matching saved entry; without it nothing is
   * saved.
   */
  state?: SavedScope;
  /**
   * The hits the person currently sees (K-031). The service checks each of them
   * against their rooms and lays them before the model as context.
   */
  context?: AgentContextHit[];
  /**
   * The previous history of the open conversation (K-067), oldest turn first.
   * The service uses it as real messages, so that a follow-up question knows the
   * previous answers.
   */
  history?: ConversationTurn[];
  signal?: AbortSignal;
  onEvent: (event: AgentEvent) => void;
}

/**
 * Asks the question and reads the answer while it is being created. Every event
 * goes immediately to `onEvent`; the call ends with `done`, `error` or an
 * abort. An abort reports `aborted` — the view then shows no error,
 * because the person triggered it themselves.
 */
export async function askAgent(options: AskOptions): Promise<void> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (options.tokens.userId && options.tokens.token) {
    headers["X-User-Id"] = options.tokens.userId;
    headers["X-Auth-Token"] = options.tokens.token;
  }

  let response: Response;
  try {
    response = await fetch(options.url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        question: options.question,
        ...(options.state !== undefined ? { state: options.state } : {}),
        ...(options.context !== undefined && options.context.length > 0 ? { context: options.context } : {}),
        ...(options.history !== undefined && options.history.length > 0 ? { history: options.history } : {}),
      }),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch {
    options.onEvent(
      options.signal?.aborted === true
        ? { type: "error", code: "aborted" }
        : { type: "error", code: "network" },
    );
    return;
  }

  if (!response.ok) {
    // An error before the stream is a status, not an event. The body names
    // the reason in one sentence; it is written for humans.
    let message: string | undefined;
    let serviceCode: string | undefined;
    try {
      const body = asRecord(await response.json());
      message = body === undefined ? undefined : optionalText(body.message);
      serviceCode = body === undefined ? undefined : optionalText(body.code);
    } catch {
      message = undefined;
      serviceCode = undefined;
    }
    const code = serviceErrorCode(serviceCode, response.status);
    options.onEvent(message === undefined ? { type: "error", code } : { type: "error", code, message });
    return;
  }

  const body = response.body;
  if (body === null) {
    options.onEvent({ type: "error", code: "internal" });
    return;
  }

  const parser = new SseParser();
  const decoder = new TextDecoder();
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const event of parser.push(decoder.decode(value, { stream: true }))) {
        options.onEvent(event);
        // After the end or an error the service stops writing; reading
        // ends here, so that a hanging frame does not hold the view.
        if (event.type === "done" || event.type === "error") return;
      }
    }
    // The stream ends without `done`: that is an error of the service, not
    // a regular end.
    options.onEvent({ type: "error", code: "truncated" });
  } catch {
    options.onEvent(
      options.signal?.aborted === true ? { type: "error", code: "aborted" } : { type: "error", code: "network" },
    );
  } finally {
    reader.cancel().catch(() => undefined);
  }
}
