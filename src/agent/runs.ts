// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A run of the agent that outlives its HTTP connection (2.0.0).
 *
 * In production the answer broke with net::ERR_NETWORK_CHANGED as soon as the
 * network was gone for a moment. A run therefore no longer belongs to the
 * connection that started it: it buffers the frames it produced, numbered, and
 * whoever holds the run id may pick them up again — the missed ones and then the
 * live ones. Only an explicit stop ends the run at the provider.
 *
 * The buffer lives in memory and is dropped after a short grace period. Nothing
 * is written to disk (privacy report: the agent's content is not stored without
 * the person's click).
 */

import { randomBytes } from "node:crypto";
import type { AgentEvent } from "./run.ts";

/** One frame as it went out: the exact bytes plus the sequence number it carries. */
export interface StoredFrame {
  seq: number;
  frame: string;
}

/** One SSE message: named event plus JSON body, with the sequence number in front. */
export function frame(event: AgentEvent, seq?: number): string {
  const { type, ...payload } = event;
  const body = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
  return seq === undefined ? body : `id: ${String(seq)}\n${body}`;
}

/**
 * Id of a run: 24 random bytes. The id is the only thing that carries over from
 * a lost connection, so it must not be guessable — anyone who has it may read
 * the answer (guarded by the owner check, but still).
 */
function runId(): string {
  return randomBytes(24).toString("base64url");
}

/**
 * How many readers one run may have at the same time: the connection that
 * started it and up to three resume streams (a dead socket of a lost connection
 * is only noticed by the service when it writes). More would let one person hold
 * the service with sockets they never read.
 */
const MAX_READERS = 4;

/**
 * Whether the reader is gone. A function, so that the check after an await is
 * not narrowed away by the compiler.
 */
function gone(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

export interface AgentRunOptions {
  userId: string;
  /** How long a finished run stays resumable. */
  graceMs: number;
  /** Upper bound of buffered frames; the oldest fall out first. */
  maxFrames: number;
  /** Clock, so that expiry is testable without waiting. */
  now?: () => number;
}

/**
 * One run: its buffered frames, its subscribers and its own abort signal.
 *
 * The producer appends; a reader replays what it missed and then waits for the
 * next append. The run is not tied to any connection — a dead reader only ends
 * its own subscription.
 */
export class AgentRun {
  readonly id = runId();
  readonly userId: string;
  readonly controller = new AbortController();

  #frames: StoredFrame[] = [];
  /** Sequence number of the first buffered frame; grows when the oldest fall out. */
  #baseSeq = 1;
  #nextSeq = 1;
  #finished = false;
  #endedAt = 0;
  #readers = 0;
  #waiters = new Set<() => void>();
  readonly #graceMs: number;
  readonly #maxFrames: number;
  readonly #now: () => number;

  constructor(options: AgentRunOptions) {
    this.userId = options.userId;
    this.#graceMs = Math.max(0, options.graceMs);
    this.#maxFrames = Math.max(1, options.maxFrames);
    this.#now = options.now ?? Date.now;
  }

  get finished(): boolean {
    return this.#finished;
  }

  /** The sequence number of the last frame the producer wrote. */
  get lastSeq(): number {
    return this.#nextSeq - 1;
  }

  /**
   * Admits a reader. The number is bounded because each reader holds a socket
   * for as long as the run lives: without a cap any person with the agent role
   * could open hundreds of resume streams on one run and hold the service up —
   * the same reason the one-run-per-person latch exists.
   */
  acquire(): boolean {
    if (this.#readers >= MAX_READERS) return false;
    this.#readers += 1;
    return true;
  }

  release(): void {
    if (this.#readers > 0) this.#readers -= 1;
  }

  /** True once the run ended and the grace period is over; it is not resumable then. */
  get expired(): boolean {
    return this.#finished && this.#now() - this.#endedAt > this.#graceMs;
  }

  /** True when the buffer no longer holds a frame the reader has not seen. */
  hasGap(after: number): boolean {
    return after < this.#baseSeq - 1;
  }

  /** Adds a frame for the readers; the sequence number is the resume anchor. */
  append(event: AgentEvent): void {
    const seq = this.#nextSeq;
    this.#nextSeq += 1;
    this.#frames.push({ seq, frame: frame(event, seq) });
    while (this.#frames.length > this.#maxFrames) this.#frames.shift();
    this.#baseSeq = this.#frames[0]?.seq ?? this.#baseSeq;
    this.#wake();
  }

  /** Ends the run at the provider; the producer's loop then stops. */
  stop(): void {
    this.controller.abort();
  }

  /** Marks the end: after this the reader ends, and the grace clock starts. */
  finish(): void {
    if (this.#finished) return;
    this.#finished = true;
    this.#endedAt = this.#now();
    this.#wake();
  }

  /**
   * The frames from `after` on: the buffered ones first, then the live ones as
   * they arrive. Ends with the run. A frame that fell out of the buffer before
   * this reader reached it ends the replay — the caller refuses such a resume
   * up front (hasGap), so this only guards the slow-reader race.
   */
  async *framesFrom(after: number, signal?: AbortSignal): AsyncGenerator<string> {
    let cursor = Math.max(0, Math.trunc(after));
    for (;;) {
      const index = cursor - this.#baseSeq + 1;
      if (index < 0) return;
      if (index < this.#frames.length) {
        const entry = this.#frames[index];
        if (entry === undefined) return;
        cursor = entry.seq;
        yield entry.frame;
        continue;
      }
      if (this.#finished) return;
      if (gone(signal)) return;
      await this.#wait(signal);
      if (gone(signal)) return;
    }
  }

  #wait(signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      const wake = (): void => {
        this.#waiters.delete(wake);
        signal?.removeEventListener("abort", wake);
        resolve();
      };
      this.#waiters.add(wake);
      signal?.addEventListener("abort", wake, { once: true });
    });
  }

  #wake(): void {
    for (const wake of [...this.#waiters]) wake();
  }
}
