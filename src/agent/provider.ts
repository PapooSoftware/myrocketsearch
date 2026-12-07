// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Provider connection for the agent search (plan section 8 and 9, task 7.1).
 *
 * The service speaks exactly one shape: chat completions in the OpenAI format
 * with `stream: true`. That makes OpenAI, Azure OpenAI, LiteLLM, vLLM, Ollama and
 * own gateways connectable without special code (global constraints).
 *
 * Two decisions shape this file:
 * 1. Text is delivered as an event as soon as it arrives. The agent loop decides
 *    what of it goes to the browser; here it is only read.
 * 2. Errors carry their reason (`kind`). A timeout is not an abort, an abort is
 *    not an outage — the route decides per case what it reports. Messages of the
 *    provider are shortened and cleaned of key and header values: a gateway that
 *    writes the key into its error message must not pass it on through it.
 */

export interface ProviderConnection {
  id: string;
  name: string;
  /** Base address in the OpenAI format, usually ending in `/v1`. */
  baseUrl: string;
  model: string;
  /** In the process only; never leaves the service. */
  apiKey?: string;
  extraHeaders?: Record<string, string>;
  timeoutMs?: number;
  maxTokens?: number;
  /**
   * Context window of the profile in tokens. The agent uses it to work out how
   * much history fits into the prompt (K-067).
   */
  contextWindow?: number;
  temperature?: number;
  /** "external": content leaves the own cluster (plan section 8). */
  external: boolean;
}

export type ChatRole = "system" | "user" | "assistant" | "tool";

export interface ToolCall {
  id: string;
  name: string;
  /** Raw JSON as the provider delivers it. Only checked at the tool. */
  arguments: string;
}

export interface ChatMessage {
  role: ChatRole;
  content?: string | null;
  toolCalls?: ToolCall[];
  toolCallId?: string;
}

export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export type ProviderEvent =
  | { type: "text"; text: string }
  | { type: "tool_call"; id: string; name: string; arguments: string }
  | { type: "done"; finishReason?: string; usage?: ProviderUsage };

/**
 * The provider's billing for one call (K-091). Both numbers are missing when it
 * does not deliver them; then they do not appear in a message either.
 */
export interface ProviderUsage {
  completionTokens?: number;
  reasoningTokens?: number;
}

export type ProviderErrorKind = "timeout" | "aborted" | "unreachable" | "status" | "provider" | "protocol";

export class ProviderError extends Error {
  readonly kind: ProviderErrorKind;
  readonly status?: number;

  constructor(kind: ProviderErrorKind, message: string, options: { status?: number; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ProviderError";
    this.kind = kind;
    if (options.status !== undefined) this.status = options.status;
  }
}

export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{
  status: number;
  ok?: boolean;
  headers?: { get(name: string): string | null };
  text(): Promise<string>;
  body?: unknown;
}>;

export interface ChatOptions {
  /** Abort from outside (the browser closed the page, for instance). */
  signal?: AbortSignal;
  /** Overrides the time limit of the profile for this call. */
  timeoutMs?: number;
  /**
   * Overrides the output limit of the profile for this call (K-091): the second
   * attempt of a run drives a larger `max_tokens`.
   */
  maxTokens?: number;
  fetchImpl?: FetchLike;
  /** Internal: the connection test measures the latency to the first byte. */
  onFirstByte?: () => void;
}

const DEFAULT_TIMEOUT_MS = 20_000;
/** Overall deadline of the connection test; a trickling gateway holds nobody up. */
const OVERALL_PROBE_MS = 25_000;
/** Shorter provider messages are rarely meaningful, longer ones are noise. */
const MAX_ERROR_EXCERPT = 300;
/** Upper bounds against a provider that runs the process full. */
const MAX_BUFFER = 1_000_000;
const MAX_EVENTS = 20_000;
/** One answer per round and one tool call each have their own budget. */
const MIN_ANSWER = 100_000;
const MAX_ANSWER_CAP = 2_000_000;
const MAX_ARGUMENTS = 32_000;

/** Character budget of an answer: generous against `maxTokens`, but bounded. */
function answerLimitFor(connection: ProviderConnection, maxTokens?: number): number {
  const byTokens = (maxTokens ?? connection.maxTokens ?? 0) * 8;
  return Math.min(MAX_ANSWER_CAP, Math.max(MIN_ANSWER, byTokens));
}

function endpoint(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
}

/** Removes key and header values from a message of the provider. */
function scrub(text: string, connection: ProviderConnection): string {
  let cleaned = text;
  const secrets = [connection.apiKey, ...Object.values(connection.extraHeaders ?? {})].filter(
    (value): value is string => typeof value === "string" && value.length >= 4,
  );
  for (const secret of secrets) cleaned = cleaned.split(secret).join("***");
  return cleaned.length > MAX_ERROR_EXCERPT ? `${cleaned.slice(0, MAX_ERROR_EXCERPT)}…` : cleaned;
}

function wireMessages(messages: ChatMessage[]): Array<Record<string, unknown>> {
  return messages.map((message) => {
    if (message.role === "assistant" && message.toolCalls !== undefined && message.toolCalls.length > 0) {
      return {
        role: "assistant",
        content: message.content ?? null,
        tool_calls: message.toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: call.arguments },
        })),
      };
    }
    if (message.role === "tool") {
      return { role: "tool", tool_call_id: message.toolCallId ?? "", content: message.content ?? "" };
    }
    return { role: message.role, content: message.content ?? "" };
  });
}

interface RequestBody {
  model: string;
  messages: Array<Record<string, unknown>>;
  stream: boolean;
  [key: string]: unknown;
}

/** Builds body and headers of a call; exported so tests can check it. */
export function requestBody(
  connection: ProviderConnection,
  messages: ChatMessage[],
  tools: ToolDef[],
  maxTokens?: number,
): RequestBody {
  const body: RequestBody = { model: connection.model, messages: wireMessages(messages), stream: true };
  if (tools.length > 0) {
    body.tools = tools.map((tool) => ({
      type: "function",
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    }));
    body.tool_choice = "auto";
  }
  const limit = maxTokens ?? connection.maxTokens;
  if (limit !== undefined) body.max_tokens = limit;
  if (connection.temperature !== undefined) body.temperature = connection.temperature;
  return body;
}

function requestHeaders(connection: ProviderConnection): Record<string, string> {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "text/event-stream" };
  if (connection.apiKey) headers.authorization = `Bearer ${connection.apiKey}`;
  return { ...headers, ...(connection.extraHeaders ?? {}) };
}

/**
 * Reads the event stream of a call. Every returned value is one already
 * assembled SSE event; frames that arrive in the middle of an event stay in the
 * buffer until they are complete.
 */
async function* readFrames(
  connection: ProviderConnection,
  body: RequestBody,
  options: ChatOptions,
): AsyncGenerator<Record<string, unknown>> {
  const timeoutMs = options.timeoutMs ?? connection.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const fetchImpl = (options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike));
  let timedOut = false;
  // The deadline is an idle timeout, not an overall budget: it is re-armed with
  // every incoming piece of data. Otherwise a healthy, slowly streaming provider
  // gets cut off in the middle of a sentence.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  };
  arm();
  const onAbort = (): void => controller.abort();
  if (options.signal?.aborted === true) controller.abort();
  else options.signal?.addEventListener("abort", onAbort, { once: true });

  const fail = (error: unknown): ProviderError => {
    if (error instanceof ProviderError) return error;
    if (timedOut) return new ProviderError("timeout", `The provider did not answer within ${timeoutMs} ms.`, { cause: error });
    if (options.signal?.aborted === true) return new ProviderError("aborted", "The request was aborted.", { cause: error });
    return new ProviderError("unreachable", "The provider is not reachable.", { cause: error });
  };

  try {
    let response: Awaited<ReturnType<FetchLike>>;
    try {
      response = await fetchImpl(endpoint(connection.baseUrl), {
        method: "POST",
        headers: requestHeaders(connection),
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      throw fail(error);
    }

    if (response.ok === false || response.status < 200 || response.status >= 300) {
      let excerpt = "";
      try {
        excerpt = scrub(await response.text(), connection);
      } catch {
        excerpt = "";
      }
      const detail = excerpt.length > 0 ? `: ${excerpt}` : ".";
      throw new ProviderError(
        "status",
        `The provider answers with status ${response.status}${detail}`,
        { status: response.status },
      );
    }

    if (!response.body) throw new ProviderError("protocol", "The provider delivered no event stream.");

    const decoder = new TextDecoder();
    let buffer = "";
    let announced = false;
    let events = 0;
    let done = false;
    for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
      arm();
      if (!announced) {
        announced = true;
        options.onFirstByte?.();
      }
      buffer += decoder.decode(chunk, { stream: true });
      // A gateway sending nonsense must not run the process full.
      if (buffer.length > MAX_BUFFER) {
        throw new ProviderError("protocol", "The provider delivered an oversized event stream.");
      }
      let boundary = buffer.search(/\r?\n\r?\n/);
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + (buffer.startsWith("\r\n\r\n", boundary) ? 4 : 2));
        const lines = block.split(/\r?\n/).filter((line) => line.startsWith("data:"));
        if (lines.length > 0) {
          const data = lines.map((line) => line.slice(5).trim()).join("\n").trim();
          if (data === "[DONE]") {
            done = true;
            break;
          }
          if (data.length > 0) {
            try {
              const parsed = JSON.parse(data) as Record<string, unknown>;
              events += 1;
              if (events > MAX_EVENTS) {
                throw new ProviderError("protocol", "The provider delivered more events than one run can take.");
              }
              // While the consumer works, the provider does not wait for us: the
              // deadline is re-armed only on the next read.
              if (timer !== undefined) clearTimeout(timer);
              yield parsed;
            } catch (error) {
              if (error instanceof ProviderError) throw error;
              // A single unreadable event is not an abort: the rest of the stream
              // can be complete and usable.
            }
          }
        }
        boundary = buffer.search(/\r?\n\r?\n/);
        if (done) break;
      }
      if (done) break;
    }
    if (events === 0) {
      throw new ProviderError("protocol", "The provider delivered no event stream.");
    }
  } catch (error) {
    throw fail(error);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

/** Upper bound for a reported token count; beyond it the number is nonsense. */
const MAX_REPORTED_TOKENS = 10_000_000;

function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_REPORTED_TOKENS
    ? Math.trunc(value)
    : undefined;
}

/**
 * Reads the billing of one frame (K-091). The provider is a foreign source: only
 * usable numbers get through, everything else drops out — the numbers end up in a
 * message to humans.
 */
function usageOf(value: unknown): ProviderUsage | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const record = value as { completion_tokens?: unknown; completion_tokens_details?: unknown };
  const completion = tokenCount(record.completion_tokens);
  const details = record.completion_tokens_details;
  const reasoning =
    details !== null && typeof details === "object"
      ? tokenCount((details as { reasoning_tokens?: unknown }).reasoning_tokens)
      : undefined;
  if (completion === undefined && reasoning === undefined) return undefined;
  return {
    ...(completion !== undefined ? { completionTokens: completion } : {}),
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
  };
}

interface AccumulatedCall {
  id: string;
  name: string;
  arguments: string;
}

/**
 * Calls the provider and delivers text pieces as they arrive, afterwards the
 * complete tool calls and a final event.
 */
export async function* chat(
  connection: ProviderConnection,
  messages: ChatMessage[],
  tools: ToolDef[],
  options: ChatOptions,
): AsyncIterable<ProviderEvent> {
  const calls = new Map<number, AccumulatedCall>();
  let finishReason: string | undefined;
  let usage: ProviderUsage | undefined;
  let answer = 0;
  const answerLimit = answerLimitFor(connection, options.maxTokens);

  for await (const payload of readFrames(connection, requestBody(connection, messages, tools, options.maxTokens), options)) {
    const failure = payload.error as { message?: unknown } | undefined;
    if (failure !== undefined) {
      const message = typeof failure.message === "string" ? scrub(failure.message, connection) : "The provider reports an error.";
      throw new ProviderError("provider", message);
    }
    // Some gateways send the billing as a frame of its own without choices,
    // others attach it to the last one. Both are read before the choices check
    // discards the frame (K-091). A later frame supplements the earlier one: it
    // may carry only part of the numbers.
    const reported = usageOf(payload.usage);
    if (reported !== undefined) usage = { ...usage, ...reported };
    const choices = payload.choices;
    if (!Array.isArray(choices) || choices.length === 0) {
      // Some gateways first send a line with `usage` or `model`.
      continue;
    }
    const choice = choices[0] as { delta?: Record<string, unknown>; finish_reason?: unknown };
    if (typeof choice.finish_reason === "string") finishReason = choice.finish_reason;
    const delta = choice.delta ?? {};
    if (typeof delta.content === "string" && delta.content.length > 0) {
      answer += delta.content.length;
      if (answer > answerLimit) {
        throw new ProviderError("protocol", "The provider delivered more text than one run can take.");
      }
      yield { type: "text", text: delta.content };
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const entry of delta.tool_calls as Array<Record<string, unknown>>) {
        const index = typeof entry.index === "number" ? entry.index : 0;
        const call = calls.get(index) ?? { id: "", name: "", arguments: "" };
        if (typeof entry.id === "string" && entry.id.length > 0) call.id = entry.id;
        const fn = entry.function as { name?: unknown; arguments?: unknown } | undefined;
        if (typeof fn?.name === "string" && fn.name.length > 0) {
          // Some gateways repeat the name in every chunk, others split it. Neither
          // may become "search_messagessearch_messages".
          if (call.name.length === 0) call.name = fn.name;
          else if (fn.name !== call.name) call.name = fn.name.startsWith(call.name) ? fn.name : call.name + fn.name;
        }
        if (typeof fn?.arguments === "string") {
          if (call.arguments.length + fn.arguments.length > MAX_ARGUMENTS) {
            throw new ProviderError("protocol", "The provider delivered oversized tool arguments.");
          }
          call.arguments += fn.arguments;
        }
        calls.set(index, call);
      }
    }
  }

  for (const [index, call] of [...calls.entries()].sort(([a], [b]) => a - b)) {
    if (call.name.length === 0) {
      throw new ProviderError("protocol", "The provider delivered a tool call without a name.");
    }
    yield {
      type: "tool_call",
      id: call.id.length > 0 ? call.id : `call_${index}`,
      name: call.name,
      arguments: call.arguments,
    };
  }
  yield {
    type: "done",
    ...(finishReason !== undefined ? { finishReason } : {}),
    ...(usage !== undefined ? { usage } : {}),
  };
}

export interface TestProfileResult {
  ok: boolean;
  supportsTools: boolean;
  latencyMs: number;
  model?: string;
  error?: string;
}

/** The probe tool call: deliberately trivial so that only the capability is measured. */
const PROBE_TOOL: ToolDef = {
  name: "mrs_probe",
  description: "Probe tool. Call it once with value \"1\".",
  parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
};

const PROBE_MESSAGES: ChatMessage[] = [
  { role: "system", content: "Answer only with a call of the tool mrs_probe and the value 1." },
  { role: "user", content: "Check the connection." },
];

function mentionsTools(text: string): boolean {
  return /tool|werkzeug|function|funktion/i.test(text); // lang-de
}

export interface TestProfileOptions extends ChatOptions {
  /** Overall time for the test; the idle timeout alone is not enough. */
  overallTimeoutMs?: number;
}

/**
 * Connection test (plan section 8): reachability, tool capability and latency to
 * the first byte. The result is honest — a model without tools is no error, an
 * unreachable provider is.
 *
 * The idle timeout is one limit; so that a gateway trickling only comment lines
 * does not hold the administrator up, there is an overall deadline as well.
 */
export async function testProfile(
  connection: ProviderConnection,
  options: TestProfileOptions = {},
): Promise<TestProfileResult> {
  const started = performance.now();
  let firstByteMs: number | undefined;
  const mark = (): void => {
    firstByteMs = firstByteMs ?? performance.now() - started;
  };

  const cap = Math.max(1_000, options.overallTimeoutMs ?? OVERALL_PROBE_MS);
  const deadline = new AbortController();
  let expired = false;
  const capTimer = setTimeout(() => {
    expired = true;
    deadline.abort();
  }, cap);
  const signal = options.signal === undefined
    ? deadline.signal
    : AbortSignal.any([options.signal, deadline.signal]);
  const chatOptions: ChatOptions = { ...options, signal };

  const attempt = async (tools: ToolDef[]): Promise<{ supportsTools: boolean }> => {
    let supportsTools = false;
    for await (const event of chat(connection, PROBE_MESSAGES, tools, {
      ...chatOptions,
      onFirstByte: mark,
    })) {
      // Every tool call proves the capability; whether the model hits the offered
      // name is a question of model fidelity, not of tool support.
      if (event.type === "tool_call") supportsTools = true;
    }
    return { supportsTools };
  };

  const answeredLate = (): TestProfileResult => ({
    ok: false,
    supportsTools: false,
    latencyMs: Math.round(performance.now() - started),
    model: connection.model,
    error: `The provider did not answer within ${cap} ms.`,
  });

  try {
    const result = await attempt([PROBE_TOOL]);
    return {
      ok: true,
      supportsTools: result.supportsTools,
      latencyMs: Math.round(firstByteMs ?? performance.now() - started),
      model: connection.model,
    };
  } catch (error) {
    if (expired) return answeredLate();
    // A provider that does not know the field `tools` answers with 400 and names
    // it in the message. Then the connection is fine, only the tools are missing
    // — and that is exactly what the test should say.
    if (error instanceof ProviderError && (error.status === 400 || error.status === 422) && mentionsTools(error.message)) {
      try {
        const fallback = await attempt([]);
        return {
          ok: true,
          supportsTools: fallback.supportsTools,
          latencyMs: Math.round(firstByteMs ?? performance.now() - started),
          model: connection.model,
        };
      } catch (second) {
        if (expired) return answeredLate();
        return {
          ok: false,
          supportsTools: false,
          latencyMs: Math.round(performance.now() - started),
          model: connection.model,
          error: second instanceof ProviderError ? second.message : "The provider is not reachable.",
        };
      }
    }
    return {
      ok: false,
      supportsTools: false,
      latencyMs: Math.round(performance.now() - started),
      model: connection.model,
      error: error instanceof ProviderError ? error.message : "The provider is not reachable.",
    };
  } finally {
    clearTimeout(capTimer);
  }
}
