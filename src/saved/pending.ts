// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The slot of the last agent run (2.0.0 point 1).
 *
 * The agent history reaches the store only through the click on "Save search".
 * Until then it lives here: in memory, per person, keyed by the search scope it
 * was asked in. The run fills the slot, the click takes it — one slot per person,
 * replaced by the next run, never written to disk, gone with the process.
 *
 * Why memory and not a client-sent history: the route already owns question,
 * answer and sources; sending them back would put up to 200,000 characters
 * through the browser and need a second validator for shapes the service
 * already knows. The click then carries one bit (`agent: true`), and no content
 * crosses the client boundary at all. What the slot delivers is not trusted
 * either: every open of an entry re-checks the cited messages
 * (src/saved/routes.ts).
 *
 * The scope key keeps a late click from attaching a question to a different
 * search: after a change of term or filters the slot finds no match and stays.
 */

import { scopeKey } from "./state.ts";
import type { SavedAgentContent, SavedScope } from "./store.ts";

/**
 * Upper bound of the slots kept. Only the newest run of a person is worth
 * anything, and an answer may be 200,000 characters: without a bound a service
 * with many people would grow with the number of questions asked and never
 * shrink.
 */
export const PENDING_LIMIT = 200;

/**
 * How long a run stays claimable. A slot is a bridge from the answer on screen to
 * the click that follows it; a run from hours ago belongs to a search the person
 * has long left, and attaching it would restart the retention period for text
 * nobody is looking at any more (2.0.0 point 2).
 */
export const PENDING_TTL_MS = 60 * 60 * 1000;

export interface PendingAgents {
  /** Replaces the person's slot: only the last run can be saved by a click. */
  put(userId: string, scope: SavedScope, agent: SavedAgentContent): void;
  /**
   * The slot of this person, provided it belongs to this scope and is not older
   * than the time limit; the slot is consumed either way, so a second click does
   * not attach the same answer twice.
   */
  take(userId: string, scope: SavedScope): SavedAgentContent | undefined;
}

export interface PendingAgentsOptions {
  /** Testable: how many persons keep a slot. */
  limit?: number;
  /** Testable: how long a slot stays claimable. */
  ttlMs?: number;
  /** Testable: the clock of the time limit. */
  now?: () => number;
}

interface Slot {
  scopeKey: string;
  agent: SavedAgentContent;
  /** When the run finished. */
  at: number;
}

/** A copy, so that the caller cannot reach into the slot. */
function copyOf(agent: SavedAgentContent): SavedAgentContent {
  return {
    question: agent.question,
    answer: agent.answer,
    citations: agent.citations.map((citation) => ({ ...citation })),
  };
}

export function memoryPendingAgents(options: PendingAgentsOptions = {}): PendingAgents {
  const limit = Math.max(1, options.limit ?? PENDING_LIMIT);
  const ttl = Math.max(0, options.ttlMs ?? PENDING_TTL_MS);
  const now = options.now ?? (() => Date.now());
  // Insertion order is the age: `put` deletes before it writes, so the first key
  // is always the oldest slot.
  const slots = new Map<string, Slot>();
  return {
    put(userId, scope, agent) {
      slots.delete(userId);
      if (slots.size >= limit) {
        const oldest = slots.keys().next().value;
        if (oldest !== undefined) slots.delete(oldest);
      }
      slots.set(userId, { scopeKey: scopeKey(scope), agent: copyOf(agent), at: now() });
    },

    take(userId, scope) {
      const slot = slots.get(userId);
      if (slot === undefined) return undefined;
      // Claimed either way: an expired slot is gone. A click for another search
      // leaves the slot alone — the person may still save that search.
      if (slot.scopeKey !== scopeKey(scope)) return undefined;
      slots.delete(userId);
      if (slot.at + ttl <= now()) return undefined;
      return copyOf(slot.agent);
    },
  };
}
