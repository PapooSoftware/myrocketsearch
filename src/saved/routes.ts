// SPDX-License-Identifier: AGPL-3.0-only

/**
 * HTTP routes of the saved searches.
 *
 * A thin layer like the search route: check the login, read the state, ask the
 * store. The rules (replace on identical scope, limit of 20, only own entries)
 * lie in src/saved/store.ts, the counting in src/saved/counts.ts.
 *
 * Access hangs on the login, not on a role: whoever may search may also save
 * their searches. A foreign entry is unfindable — the store filters over the
 * person, the route then answers 404 and does not reveal that it exists.
 */

import type { FastifyInstance } from "fastify";
import { createHash } from "node:crypto";
import type { AuthService, UserContext } from "../auth/user.ts";
import { ERROR_CODES, HttpError } from "../http/errors.ts";
import { perKeyLimiter } from "../http/limiter.ts";
import { countNewForSaved, MAX_COUNT_ENTRIES, type CountClient, type SavedCount } from "./counts.ts";
import type { PendingAgents } from "./pending.ts";
import {
  SAVED_LIMIT,
  agentExpiredAt,
  summaryOf,
  type SavedAgent,
  type SavedCitation,
  type SavedListItem,
  type SavedStore,
} from "./store.ts";
import type { MessageSource } from "../search/context.ts";
import { parseScope, scopeKey } from "./state.ts";

export interface SavedRoutesOptions {
  basePath: string;
  /** Accepts the own session token and that of Rocket.Chat. */
  auth: Pick<AuthService, "resolveUser">;
  store: SavedStore;
  /**
   * The slot the last agent run waits in (2.0.0 point 1). The click on
   * "Save search" moves it into the entry; without a slot the search alone is
   * stored.
   */
  pending?: PendingAgents;
  /**
   * The period after which an entry loses its agent history (2.0.0 point 2),
   * read per request so that a change in the administration needs no restart.
   * Missing or 0 keeps every history until the person deletes it.
   */
  agentRetentionDays?: () => number;
  /**
   * Where the cited messages are looked up when an entry is opened (2.0.0 point
   * 3). Without it nothing can be proven and the answer text stays withheld.
   */
  messages?: MessageSource;
  /**
   * Counter "what is new". Without it the list stands without numbers — that
   * way trial runs and the start without a search index stay valid.
   */
  counts?: { client: CountClient; alias: string };
  /** Testable: the clock of the cache — and of the retention period (2.0.0). */
  now?: () => number;
  report?: (message: string, error: unknown) => void;
}

/** An entry of the list, enriched by the counter. */
export interface SavedListedItem extends SavedListItem {
  /** Hits since `lastSeen`; missing when nothing was counted. */
  newCount?: number;
  /** The search has a fixed time window and cannot report anything new. */
  fixedPeriod?: boolean;
}

/**
 * The answer as the read path delivers it (2.0.0 point 3): the text is missing
 * when at least one source is gone, and `sourcesUnavailable` says why.
 */
export interface SavedAgentReply {
  question: string;
  answer?: string;
  citations: SavedCitation[];
  at: string;
  sourcesUnavailable?: true;
}

/**
 * Checks the sources of a stored answer against the index and the person's
 * current rights (2.0.0 point 3).
 *
 * A stored answer may repeat what a message said. If that message is gone, or if
 * the person may no longer read its room, the text is not delivered: the question
 * stays, the notice says that the sources are no longer available, and only the
 * sources that are still readable are listed. Which one vanished is not said —
 * that alone could tell the person something about a foreign room or a deleted
 * message.
 *
 * The check is the same as the search's: the message must exist (which also drops
 * the senders the person blocked, src/search/context.ts) and its room must lie in
 * `allowedRoomIds`. Nothing to check counts as not checked: without a message
 * store, and for an answer that names no source at all, the text stays where it
 * is. The run therefore only hands over answers that name a source.
 */
async function checkedAgent(
  agent: SavedAgent,
  user: UserContext,
  messages: MessageSource | undefined,
  report?: (message: string, error: unknown) => void,
): Promise<SavedAgentReply> {
  const withheld = (citations: SavedCitation[]): SavedAgentReply => ({
    question: agent.question,
    citations,
    at: agent.at,
    sourcesUnavailable: true,
  });
  if (messages === undefined || agent.citations.length === 0) return withheld([]);

  const blocked = user.blockedUserIds !== undefined && user.blockedUserIds.size > 0 ? [...user.blockedUserIds] : undefined;
  // The same message may be cited under several numbers: look it up once.
  const queue = [...new Set(agent.citations.map((citation) => citation.id))];
  /** `true` readable, `false` gone or no longer readable. */
  const readable = new Map<string, boolean>();
  let failure: unknown;
  const worker = async (): Promise<void> => {
    for (;;) {
      const id = queue.shift();
      if (id === undefined) return;
      try {
        const found = await messages.findMessage(id, blocked);
        readable.set(id, found !== undefined && user.allowedRoomIds.has(found.rid));
      } catch (error) {
        // A failing store proves nothing for this id — but the operation has to
        // see the cause, otherwise an index outage looks like "source deleted".
        failure ??= error;
        readable.set(id, false);
      }
    }
  };
  // Bounded: one answer may name up to ~150 messages, and every open asks again.
  await Promise.all(Array.from({ length: Math.min(SOURCE_CHECK_CONCURRENCY, queue.length) }, worker));
  if (failure !== undefined) report?.("checking the sources of a saved answer failed", failure);
  if ([...readable.values()].every((state) => state)) return agent;
  return withheld(agent.citations.filter((citation) => readable.get(citation.id) === true));
}

/** The same limit as the search (src/search/routes.ts). */
/**
 * How many source lookups of one opened answer run at once (2.0.0 point 3). An
 * answer may name up to ~150 messages and every open asks again; the bound keeps
 * one click from firing them all into the store at the same instant.
 */
const SOURCE_CHECK_CONCURRENCY = 8;
const SAVED_RATE_MAX = 120;
const SAVED_RATE_WINDOW_MS = 60_000;
/** Length of an entry id; it comes from the store and is a UUID. */
const MAX_ID_LENGTH = 64;
/** How long a computed series of numbers is valid (card: one minute). */
const COUNT_CACHE_MS = 60_000;

function stateOf(body: unknown): ReturnType<typeof parseScope> {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "Expected { state: … }.", ERROR_CODES.invalidRequest);
  }
  const state = (body as { state?: unknown }).state;
  if (state === undefined) throw new HttpError(400, "state is required.", ERROR_CODES.invalidField);
  return parseScope(state);
}

/**
 * Does the click ask for the agent answer it is showing? A modified client can
 * send `true` without a run — there is then no slot and nothing happens, so the
 * flag decides nothing on its own.
 */
function agentWanted(body: unknown): boolean {
  const value = (body as { agent?: unknown }).agent;
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw new HttpError(400, "agent must be true or false.", ERROR_CODES.invalidField);
  return value;
}

function idOf(value: string): string {
  if (value.length === 0 || value.length > MAX_ID_LENGTH) {
    throw new HttpError(400, "The identifier of the entry is invalid.", ERROR_CODES.invalidField);
  }
  return value;
}

/**
 * The key of the computed numbers: the permissions belong in it, so that a
 * withdrawn permission applies immediately; `lastSeen` and the scope, so that
 * every change to the entry recomputes. The direct-room labels belong in it as
 * well: they now decide what `in:<name>` matches, and a renamed counterpart
 * changes the numbers without touching the room ids. Hashed like the
 * fingerprint of a search (`queryFingerprint`) — the room ids need not lie in
 * memory.
 */
function countSignature(user: UserContext, entries: SavedListItem[]): string {
  const rooms = [...user.allowedRoomIds].sort().join(",");
  const blocked = [...(user.blockedUserIds ?? [])].sort().join(",");
  const labels = [...(user.directRoomLabels ?? new Map())]
    .map(([rid, label]) => `${rid}=${label.name ?? ""}/${label.fname ?? ""}`)
    .sort()
    .join(",");
  const material = [
    rooms,
    blocked,
    labels,
    ...entries.map((entry) => `${entry.id}@${entry.lastSeen}#${scopeKey(entry)}`),
  ];
  return createHash("sha256").update(material.join("|")).digest("hex").slice(0, 32);
}

export function registerSavedRoutes(app: FastifyInstance, options: SavedRoutesOptions): void {
  // Own counters per operation: a full read bucket must not lock out saving.
  // The key is the person, not the connection — otherwise one person locks out
  // everyone behind the same proxy.
  const allowRead = perKeyLimiter(SAVED_RATE_MAX, SAVED_RATE_WINDOW_MS);
  const allowWrite = perKeyLimiter(SAVED_RATE_MAX, SAVED_RATE_WINDOW_MS);
  /**
   * The last computed series of numbers per person. The key contains
   * `lastSeen` and the permissions; a change to either recomputes immediately.
   * That way a page build costs one multi-search per person and minute, not one
   * per request.
   *
   * A failed run is remembered the same way (`counts: undefined`): otherwise
   * every further page build would wait for the time limit again during an
   * index disturbance.
   */
  const countCache = new Map<
    string,
    { signature: string; at: number; counts: Map<string, SavedCount> | undefined }
  >();

  const remember = (userId: string, signature: string, at: number, counts: Map<string, SavedCount> | undefined): void => {
    if (countCache.size > 1_000) {
      // As with the name resolutions (src/auth/user.ts): drop the oldest entry,
      // not all — otherwise all waiting persons recompute at the same time.
      const oldest = countCache.keys().next().value;
      if (oldest !== undefined) countCache.delete(oldest);
    }
    countCache.set(userId, { signature, at, counts });
  };

  /**
   * The numbers for the list. An outage of the index does not take the list
   * with it: the block then stands without a dot, instead of losing the saved
   * searches.
   */
  const withCounts = async (user: UserContext, entries: SavedListItem[]): Promise<SavedListedItem[]> => {
    const counting = options.counts;
    if (counting === undefined || entries.length === 0) return entries;
    const counted = entries.slice(0, MAX_COUNT_ENTRIES);
    const signature = countSignature(user, counted);
    const now = options.now?.() ?? Date.now();
    const cached = countCache.get(user.userId);
    let counts: Map<string, SavedCount>;
    if (cached !== undefined && cached.signature === signature && cached.at + COUNT_CACHE_MS > now) {
      if (cached.counts === undefined) return entries;
      counts = cached.counts;
    } else {
      try {
        counts = await countNewForSaved(
          {
            client: counting.client,
            alias: counting.alias,
            now: () => new Date(now),
          },
          user,
          counted.map((entry) => ({ id: entry.id, scope: entry, lastSeen: entry.lastSeen })),
        );
      } catch (error) {
        options.report?.("counting new hits failed", error);
        remember(user.userId, signature, now, undefined);
        return entries;
      }
      remember(user.userId, signature, now, counts);
    }
    return entries.map((entry): SavedListedItem => {
      const value = counts.get(entry.id);
      if (value === undefined) return entry;
      return { ...entry, newCount: value.count, ...(value.fixedPeriod ? { fixedPeriod: true } : {}) };
    });
  };

  /**
   * The entry as the read path delivers it: without a history past its period
   * (2.0.0 point 2). What the person then sees is the search; the history is
   * gone, question included.
   */
  const visible = <T extends { agent?: unknown }>(entry: T, days: number, now: Date): T => {
    if (entry.agent === undefined || days <= 0) return entry;
    // The list carries only question and time; the check reads `at` alone.
    if (!agentExpiredAt(entry.agent as { at: string }, days, now)) return entry;
    const copy = { ...entry };
    delete copy.agent;
    return copy;
  };

  const retention = (): number => Math.max(0, options.agentRetentionDays?.() ?? 0);

  app.get(`${options.basePath}/api/saved`, async (request, reply) => {
    const user = await options.auth.resolveUser(request.headers, request.ip);
    if (!allowRead(user.userId)) throw new HttpError(429, "Too many saved search requests; please wait a moment.", ERROR_CODES.rateLimited);
    // Person-related: no cache, not even heuristically in the browser.
    reply.header("cache-control", "no-store");
    const days = retention();
    const now = new Date(options.now?.() ?? Date.now());
    const entries = options.store.list(user.userId, SAVED_LIMIT).map((entry) => visible(entry, days, now));
    return { entries: await withCounts(user, entries) };
  });

  app.get(`${options.basePath}/api/saved/:id`, async (request, reply) => {
    const user = await options.auth.resolveUser(request.headers, request.ip);
    if (!allowRead(user.userId)) throw new HttpError(429, "Too many saved search requests; please wait a moment.", ERROR_CODES.rateLimited);
    const { id } = request.params as { id: string };
    const entry = options.store.get(user.userId, idOf(id));
    if (entry === undefined) throw new HttpError(404, "The entry does not exist.", ERROR_CODES.savedSearchNotFound);
    // Only here stands the response text; the list does not carry it along.
    reply.header("cache-control", "no-store");
    const shown = visible(entry, retention(), new Date(options.now?.() ?? Date.now()));
    if (shown.agent === undefined) return { entry: shown };
    // The sources decide whether the text is still deliverable (2.0.0 point 3).
    return { entry: { ...shown, agent: await checkedAgent(shown.agent, user, options.messages, options.report) } };
  });

  app.post(`${options.basePath}/api/saved`, async (request, reply) => {
    const user = await options.auth.resolveUser(request.headers, request.ip);
    if (!allowWrite(user.userId)) throw new HttpError(429, "Too many saves; please wait a moment.", ERROR_CODES.rateLimited);
    reply.header("cache-control", "no-store");
    const scope = stateOf(request.body);
    // The click names what it has on screen; content never travels with it
    // (2.0.0 point 1). A slot of another scope finds no match and stays.
    const wanted = agentWanted(request.body);
    const content = wanted ? options.pending?.take(user.userId, scope) : undefined;
    if (content === undefined) return { entry: summaryOf(options.store.save(user.userId, scope)) };
    // The click starts the retention period, not the run.
    const at = new Date(options.now?.() ?? Date.now()).toISOString();
    try {
      return { entry: summaryOf(options.store.attachAgent(user.userId, scope, { ...content, at })) };
    } catch (error) {
      // The store could not write (lock, disk). Give the run back instead of
      // losing it: the person sees the failure and a retry can still save it.
      options.pending?.put(user.userId, scope, content);
      throw error;
    }
  });

  // "All seen": the click on the entry sets the timestamp and the number
  // disappears. `updatedAt` stays, so that the list is not sorted anew.
  app.post(`${options.basePath}/api/saved/:id/seen`, async (request, reply) => {
    const user = await options.auth.resolveUser(request.headers, request.ip);
    if (!allowWrite(user.userId)) throw new HttpError(429, "Too many changes; please wait a moment.", ERROR_CODES.rateLimited);
    const { id } = request.params as { id: string };
    const entry = options.store.markSeen(user.userId, idOf(id));
    if (entry === undefined) throw new HttpError(404, "The entry does not exist.", ERROR_CODES.savedSearchNotFound);
    countCache.delete(user.userId);
    reply.header("cache-control", "no-store");
    return { entry: summaryOf(entry) };
  });

  app.delete(`${options.basePath}/api/saved`, async (request, reply) => {
    const user = await options.auth.resolveUser(request.headers, request.ip);
    if (!allowWrite(user.userId)) throw new HttpError(429, "Too many changes; please wait a moment.", ERROR_CODES.rateLimited);
    reply.header("cache-control", "no-store");
    return { removed: options.store.clear(user.userId) };
  });

  app.delete(`${options.basePath}/api/saved/:id`, async (request) => {
    const user = await options.auth.resolveUser(request.headers, request.ip);
    if (!allowWrite(user.userId)) throw new HttpError(429, "Too many changes; please wait a moment.", ERROR_CODES.rateLimited);
    const { id } = request.params as { id: string };
    if (!options.store.remove(user.userId, idOf(id))) {
      throw new HttpError(404, "The entry does not exist.", ERROR_CODES.savedSearchNotFound);
    }
    return { deleted: true };
  });

  app.delete(`${options.basePath}/api/saved/:id/agent`, async (request) => {
    const user = await options.auth.resolveUser(request.headers, request.ip);
    if (!allowWrite(user.userId)) throw new HttpError(429, "Too many changes; please wait a moment.", ERROR_CODES.rateLimited);
    const { id } = request.params as { id: string };
    if (!options.store.clearAgent(user.userId, idOf(id))) {
      throw new HttpError(404, "The entry does not exist.", ERROR_CODES.savedSearchNotFound);
    }
    return { cleared: true };
  });
}
