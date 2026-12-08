// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Bounded retry for transient OpenSearch failures.
 *
 * A full extract run over a large archive writes far more than a search node
 * with a small heap enjoys: the circuit breaker answers 429
 * (`circuit_breaking_exception`), and a run that treats that as fatal throws away
 * an hour of work. Here the run waits instead — doubling the pause up to a
 * minute, a bounded number of times — and only what stays broken is reported as
 * failed.
 *
 * Only the failures that are known to pass are retried: 429, 502, 503, 504 and
 * the connection errors of the client. A 400 or a 404 is a defect in the request,
 * and repeating it would only produce the same answer.
 */

/** Calls in total, including the first one: 1 s, 2 s, 4 s … 32 s of waiting. */
export const RETRY_ATTEMPTS = 7;
export const RETRY_BASE_DELAY_MS = 1_000;
/** Upper bound for the pause, reached only when a caller raises the attempts. */
export const RETRY_MAX_DELAY_MS = 60_000;

const TRANSIENT_STATUS = new Set([429, 502, 503, 504]);
const TRANSIENT_NAMES = new Set(["ConnectionError", "NoLivingConnectionsError", "TimeoutError"]);

/** HTTP status of a client error, from wherever the client puts it. */
function statusOf(error: unknown): number | undefined {
  const candidates: unknown[] = [
    (error as { meta?: { statusCode?: unknown } } | null)?.meta?.statusCode,
    (error as { statusCode?: unknown } | null)?.statusCode,
    (error as { body?: { status?: unknown } } | null)?.body?.status,
  ];
  for (const value of candidates) if (typeof value === "number") return value;
  return undefined;
}

export function isTransientOpenSearchError(error: unknown): boolean {
  const status = statusOf(error);
  if (status !== undefined) return TRANSIENT_STATUS.has(status);
  const name = (error as { name?: unknown } | null)?.name;
  return typeof name === "string" && TRANSIENT_NAMES.has(name);
}

/**
 * Short description of a failure for the log. Never the body of the answer: an
 * update error can echo the document, and that is file content.
 */
export function describeOpenSearchFailure(error: unknown): string {
  const status = statusOf(error);
  if (status !== undefined) return `status ${status}`;
  const name = (error as { name?: unknown } | null)?.name;
  return typeof name === "string" ? name : "an unknown error";
}

export interface RetryOptions {
  attempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Tests only: own waiting instead of real timers. */
  sleep?: (ms: number) => Promise<void>;
  /** Goes into the log: which answer came, how long the wait is. */
  report?: (message: string) => void;
}

/**
 * Runs `call`, and repeats it while it fails with a transient OpenSearch error.
 * The last error is thrown when the attempts are used up or the failure is not
 * transient.
 */
export async function withOpenSearchRetry<T>(call: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const attempts = options.attempts ?? RETRY_ATTEMPTS;
  const baseDelayMs = options.baseDelayMs ?? RETRY_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? RETRY_MAX_DELAY_MS;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let delay = baseDelayMs;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await call();
    } catch (error) {
      if (attempt >= attempts || !isTransientOpenSearchError(error)) throw error;
      options.report?.(
        `OpenSearch answered with ${describeOpenSearchFailure(error)}; waiting ${Math.round(delay / 1_000)} s ` +
          `(retry ${attempt} of ${attempts - 1})`,
      );
      await sleep(delay);
      delay = Math.min(delay * 2, maxDelayMs);
    }
  }
}
