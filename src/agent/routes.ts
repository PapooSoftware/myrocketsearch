// SPDX-License-Identifier: AGPL-3.0-only

/**
 * HTTP route of the agent search (plan task 7.2): output as server-sent events.
 *
 * This layer checks access (login, role, agent switched on, daily limit) and
 * translates the events of the loop into SSE frames. All the domain work lives in
 * src/agent/run.ts; there is no search logic and no prompt here.
 *
 * The events are named (`event: status`, `event: text`, …) so the UI can react
 * per type without guessing the body. An error after the first byte is no longer
 * an HTTP status but an `error` event: the connection is up already. Before the
 * stream HTTP still applies — 401, 403, 404, 409, 429.
 */

import { Readable } from "node:stream";
import type { FastifyInstance } from "fastify";
import type { AuthService, UserContext } from "../auth/user.ts";
import type { StateStore } from "../config/store.ts";
import { ERROR_CODES, HttpError } from "../http/errors.ts";
import type { ProviderStore } from "../admin/providers.ts";
import { promptLanguage, resolveLanguage } from "../client/language.ts";
import type { SearchClient, SearchConfig } from "../search/query.ts";
import { performSearch } from "../search/query.ts";
import { getContext, type MessageSource } from "../search/context.ts";
import type { RoomSource } from "../rooms/routes.ts";
import { DailyLimiter } from "./limits.ts";
import { chat as providerChat } from "./provider.ts";
import { runAgent, type AgentEvent, type ConversationTurn, type RunOptions } from "./run.ts";
import { AgentRun } from "./runs.ts";
import { createTools, type DeliveredMessage } from "./tools.ts";
import type { ThreadSource } from "./messages.ts";
import type { RoomTypeSource } from "./rooms.ts";
import type { SavedAgentContent, SavedScope } from "../saved/store.ts";
import type { PendingAgents } from "../saved/pending.ts";
import { parseScope } from "../saved/state.ts";
import type { DisplayNames } from "../users/names.ts";

/** The settings the agent needs per request — read fresh. */
export interface AgentRouteSettings {
  enabled: boolean;
  allowedRoles: string[];
  roomTypes: string[];
  maxSteps: number;
  maxMessages: number;
  /** agent.maxRunSeconds: total time of one run, bounded to 10 … 3600 s here. */
  maxRunSeconds: number;
  systemPrompt: string;
  requestsPerDay: number;
  defaultProvider?: string;
  warnExternal: boolean;
  /**
   * The installation's interface language; a person's account language wins
   * over it (K-030). It decides the answer language and the search words the
   * model is told to use (K-096).
   */
  uiLanguage: string;
}

export type RunAgent = (options: RunOptions) => AsyncIterable<AgentEvent>;

export interface AgentRoutesOptions {
  basePath: string;
  auth: AuthService;
  /** Fresh per request: a change in the administration takes effect at once. */
  settings: () => AgentRouteSettings;
  providers: ProviderStore;
  state: StateStore;
  search: SearchClient;
  alias: string;
  searchConfig: SearchConfig;
  messages: MessageSource;
  rooms: RoomSource;
  threads: ThreadSource;
  roomTypes: RoomTypeSource;
  now?: () => Date;
  /** Testable: replace the loop. */
  run?: RunAgent;
  /**
   * The slot the finished run waits in until the person clicks "Save search"
   * (2.0.0 point 1). Without it the history stays with the browser only.
   */
  pending?: PendingAgents;
  report?: (message: string, error: unknown) => void;
  /** How people are named (K-044); without it the display name. */
  names?: DisplayNames;
  /** Testable: how long a finished run stays resumable (default 3 minutes). */
  runGraceMs?: number;
  /** Testable: upper bound of buffered frames per run. */
  maxRunFrames?: number;
}

const MAX_QUESTION = 1_000;
/**
 * Upper bound of the request body of the agent route (K-067). The history of the
 * conversation may be large, because several long answers do not fit into the
 * 1 MB default, but not unlimited: 8 MB are around two million characters.
 * Applies only here, not to the service as a whole.
 */
const AGENT_BODY_LIMIT = 8 * 1024 * 1024;
const AGENT_BODY_TOO_LARGE = "The conversation is too large: at most 8 MB per request.";
/** Maximum number of turns taken over from a history. */
const MAX_HISTORY_TURNS = 200;
/**
 * Upper bound of the stored answer text. The UI already caps at 200,000
 * characters; without a limit of its own, a degenerate run would write the same
 * amount into the store and every fetch of the list would carry it along.
 */
const MAX_SAVED_ANSWER = 200_000;

/**
 * The search scope the question belongs to. Optional: a caller without state (a
 * script, for instance) gets no stored history. An invalid state makes the route
 * refuse before the model runs — it is a client error, no reason to use up the
 * daily quota.
 */
function scopeOf(body: unknown): SavedScope | undefined {
  const state = (body as { state?: unknown }).state;
  return state === undefined ? undefined : parseScope(state);
}

/** Maximum number of hits that go along as context (K-031). */
const MAX_CONTEXT_HITS = 30;
/**
 * Bounds of agent.maxRunSeconds. Below 10 s a run cannot even finish one model
 * call; above an hour the one stream per person would hold the service for
 * nothing. A value outside is taken to the nearest bound, not refused: the
 * setting is a number >= 0 like every other one.
 */
const MIN_RUN_SECONDS = 10;
const MAX_RUN_SECONDS = 3_600;

function runMsOf(seconds: number): number {
  return Math.min(MAX_RUN_SECONDS, Math.max(MIN_RUN_SECONDS, seconds)) * 1_000;
}
/** Length a hit text is cut to — a snippet, not the full text. */
const MAX_CONTEXT_TEXT = 500;
/** Upper bound for identifiers and timestamps in the context. */
const MAX_CONTEXT_FIELD = 200;

/**
 * The context of the current search: the hits the person sees right now. The
 * page sends them along, which does not make them trustworthy — the run checks
 * every one against the store and the rooms of the person (verifiedContext,
 * allowedRoomIds). What has no shape of a hit here is skipped: a single broken
 * entry is no reason to refuse the question.
 */
function contextOf(body: unknown): DeliveredMessage[] | undefined {
  const value = (body as { context?: unknown }).context;
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new HttpError(400, "context must be a list of hits.", ERROR_CODES.invalidField);
  const list: DeliveredMessage[] = [];
  for (const entry of value) {
    // Check first, count second: 30 unusable entries must not hide valid ones
    // behind them.
    if (list.length >= MAX_CONTEXT_HITS) break;
    if (entry === null || typeof entry !== "object") continue;
    const hit = entry as { id?: unknown; rid?: unknown; author?: unknown; ts?: unknown; text?: unknown };
    if (typeof hit.id !== "string" || hit.id.length === 0 || hit.id.length > MAX_CONTEXT_FIELD) continue;
    if (typeof hit.rid !== "string" || hit.rid.length === 0 || hit.rid.length > MAX_CONTEXT_FIELD) continue;
    if (typeof hit.text !== "string" || hit.text.trim().length === 0) continue;
    const author =
      typeof hit.author === "string" && hit.author.length > 0 ? hit.author.slice(0, MAX_CONTEXT_FIELD) : undefined;
    const ts = typeof hit.ts === "string" && hit.ts.length > 0 ? hit.ts.slice(0, MAX_CONTEXT_FIELD) : undefined;
    list.push({
      id: hit.id,
      rid: hit.rid,
      ...(author !== undefined ? { author } : {}),
      ...(ts !== undefined ? { ts } : {}),
      text: hit.text.slice(0, MAX_CONTEXT_TEXT),
    });
  }
  return list.length > 0 ? list : undefined;
}

/**
 * Checks the hits sent along against the store: the identifier must exist, it
 * must belong to the room the client claims, and the person must be allowed to
 * read that room. Without this check a modified client could pair a foreign
 * identifier with a permitted room — the model would then quote a message it
 * never read, and the jump would point at a different one. Identifier, room, time
 * and person therefore come from the store, not from what the client says; only
 * the text stays the snippet the person has seen. Messages of blocked people drop
 * out as everywhere (findMessage). If the store is not reachable, the context
 * stays away; the question continues with its own search instead of failing.
 */
async function verifiedContext(
  hits: DeliveredMessage[],
  user: UserContext,
  messages: MessageSource,
  rooms: RoomSource,
): Promise<DeliveredMessage[]> {
  const blocked =
    user.blockedUserIds !== undefined && user.blockedUserIds.size > 0 ? [...user.blockedUserIds] : undefined;
  const checked = await Promise.all(
    hits.map(async (hit): Promise<DeliveredMessage | undefined> => {
      if (!user.allowedRoomIds.has(hit.rid)) return undefined;
      const found = await messages.findMessage(hit.id, blocked).catch(() => undefined);
      if (found === undefined || found.rid !== hit.rid) return undefined;
      const author = found.author.username ?? hit.author;
      return {
        id: found.id,
        rid: found.rid,
        ...(author !== undefined ? { author } : {}),
        ts: found.ts,
        text: hit.text,
      };
    }),
  );
  const verified = checked.filter((hit): hit is DeliveredMessage => hit !== undefined);
  if (verified.length === 0) return verified;
  // Room names from the room list of the service: they appear in the prompt and
  // in the source list, so they must not be a claim of the client.
  const names = await rooms
    .listByIds(user, [...new Set(verified.map((hit) => hit.rid))])
    .then((list) => new Map(list.map((room) => [room.id, room.name])))
    .catch(() => new Map<string, string>());
  return verified.map((hit) => {
    const name = names.get(hit.rid);
    return name !== undefined && name.length > 0 ? { ...hit, room: name } : hit;
  });
}

/**
 * The previous history of the conversation (K-067): question and answer text per
 * turn, oldest first. It comes from the client and is therefore plain text, no
 * identifier and no tool trace — what has no shape of a turn is skipped. The
 * newest 200 turns are taken over; what drops out there the run counts and
 * reports in the `done` event.
 */
function historyOf(body: unknown): { turns: ConversationTurn[]; dropped: number } | undefined {
  const value = (body as { history?: unknown }).history;
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new HttpError(400, "history must be a list of turns.", ERROR_CODES.invalidField);
  const turns: ConversationTurn[] = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== "object") continue;
    const round = entry as { question?: unknown; answer?: unknown };
    if (typeof round.question !== "string" || round.question.trim().length === 0) continue;
    if (typeof round.answer !== "string" || round.answer.trim().length === 0) continue;
    turns.push({
      // The same limit as for the new question; a longer question text is no
      // reason to discard the turn. The answer stays complete -- its limit is the
      // request body, cutting happens by budget.
      question: round.question.trim().slice(0, MAX_QUESTION),
      answer: round.answer,
    });
  }
  const dropped = Math.max(0, turns.length - MAX_HISTORY_TURNS);
  if (dropped > 0) turns.splice(0, dropped);
  return turns.length > 0 ? { turns, dropped } : undefined;
}

/**
 * How long a finished run stays resumable (2.0.0). Long enough for a laptop that
 * wakes up or a Wi-Fi switch, short enough that an answer nobody wants is gone
 * from memory.
 */
const RUN_GRACE_MS = 180_000;
/**
 * Upper bound of buffered frames of one run (2.0.0). An answer of several
 * thousand characters fits by a wide margin; if a run ever exceeds it, a resume
 * is refused instead of silently continuing with a hole in the text.
 */
const MAX_RUN_FRAMES = 4_000;

/** One SSE message: named event plus JSON body. */
function questionOf(body: unknown): string {
  if (body === null || typeof body !== "object") throw new HttpError(400, "Expected { question: string }.", ERROR_CODES.invalidRequest);
  const value = (body as { question?: unknown }).question;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new HttpError(400, "question is required.", ERROR_CODES.invalidField);
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_QUESTION) throw new HttpError(400, `question may have at most ${MAX_QUESTION} characters.`, ERROR_CODES.invalidField);
  return trimmed;
}

export function registerAgentRoutes(app: FastifyInstance, options: AgentRoutesOptions): void {
  const run = options.run ?? runAgent;
  /**
   * One request per person: otherwise 50 streams of 90 s each hold the service
   * up. The value is a marker per run, so that a late `close` does not release
   * the latch of a follow-up request of the same person that is already running.
   */
  const running = new Map<string, symbol>();
  /**
   * The runs that are alive or still inside their grace period (2.0.0). A run
   * outlives the connection that started it: the id in the `x-agent-run` header
   * is the only thing a lost client needs to continue.
   */
  const runs = new Map<string, AgentRun>();
  /**
   * The user checked before parsing, per request. That way the early login costs
   * no second resolution in the handler.
   */
  const resolved = new WeakMap<object, UserContext>();

  const permitted = (user: UserContext, settings: AgentRouteSettings): boolean =>
    settings.allowedRoles.some((role) => user.roles.includes(role));

  /**
   * Drops finished runs whose grace period is over. Without this sweep a run
   * would stay in memory until someone asks for it again — the map would grow
   * with every question ever asked.
   */
  const pruneRuns = (): void => {
    for (const [id, entry] of runs) {
      if (entry.expired) runs.delete(id);
    }
  };

  /**
   * The run to an id, if this person may see it. A foreign run answers like an
   * unknown one — the existence of another person's run is nothing to reveal.
   */
  const ownedRun = (id: string, userId: string): AgentRun => {
    const found = runs.get(id);
    if (found === undefined || found.userId !== userId) {
      throw new HttpError(404, "This run does not exist.", ERROR_CODES.notFound);
    }
    if (found.expired) {
      runs.delete(id);
      throw new HttpError(410, "This run is over and is no longer available.", ERROR_CODES.notFound);
    }
    return found;
  };

  app.get(`${options.basePath}/api/agent/config`, async (request) => {
    // No login, no information; without a role only "off", so that the UI does
    // not even offer the agent.
    const user = await options.auth.resolveUser(request.headers, request.ip);
    const settings = options.settings();
    if (!settings.enabled || !permitted(user, settings)) return { enabled: false };
    // An empty setting means: no profile is named. The field in the
    // administration can be cleared, and a stored empty value must not shadow
    // the profile that is set as default.
    const id = settings.defaultProvider || options.providers.defaultId();
    const profile = id !== undefined ? options.providers.get(id) : undefined;
    return {
      enabled: true,
      external: profile?.external === true,
      warnExternal: settings.warnExternal,
      ...(profile !== undefined ? { provider: { id: profile.id, name: profile.name, model: profile.model } } : {}),
    };
  });

  app.post(
    `${options.basePath}/api/agent`,
    {
      bodyLimit: AGENT_BODY_LIMIT,
      // Before the body is read: a history that is too large gets a message in
      // words instead of ending as a generic Fastify error, and an unknown caller
      // gets the 401 before the service buffers 8 MB. The login needs only
      // headers; the result applies to the request.
      preParsing: async (request, _reply, payload) => {
        // The login first: it needs only headers and keeps an unknown caller from
        // writing 8 MB into the service.
        resolved.set(request, await options.auth.resolveUser(request.headers, request.ip));
        const length = Number(request.headers["content-length"] ?? "0");
        if (Number.isFinite(length) && length > AGENT_BODY_LIMIT) throw new HttpError(413, AGENT_BODY_TOO_LARGE, ERROR_CODES.bodyTooLarge);
        return payload;
      },
    },
    async (request, reply) => {
      // Before any check: a rejected request must not keep finished runs in
      // memory for good (a disabled agent would otherwise sweep nothing at all).
      pruneRuns();
      const user = resolved.get(request) ?? (await options.auth.resolveUser(request.headers, request.ip));
      resolved.delete(request);
      const settings = options.settings();
      if (!settings.enabled) throw new HttpError(404, "The agent search is not switched on.", ERROR_CODES.agentDisabled);
      if (!permitted(user, settings)) throw new HttpError(403, "No permitted role for the agent.", ERROR_CODES.forbidden);
      // The language of the person, not that of the installation: it decides in
      // which language the answer is given and with which search words the model
      // works (K-030, K-096).
      const language = resolveLanguage(user.language, settings.uiLanguage);

      const question = questionOf(request.body);
      const scope = scopeOf(request.body);
      const context = contextOf(request.body);
      const history = historyOf(request.body);
      // An empty setting means: no profile is named (see the config route).
      const id = settings.defaultProvider || options.providers.defaultId();
      if (id === undefined) throw new HttpError(409, "No provider profile is configured.", ERROR_CODES.noProvider);
      const profile = options.providers.get(id);
      if (!profile) throw new HttpError(404, `Provider profile ${id} does not exist.`, ERROR_CODES.providerNotFound);
      // An incomplete profile throws 409 here (missing address or model) before
      // anything is written to.
      const connection = options.providers.connection(id);
      if (!connection) throw new HttpError(404, `Provider profile ${id} does not exist.`, ERROR_CODES.providerNotFound);

      // A new question is also the moment to let go of the answers nobody asked
      // for any more. A run ends up here only until the next question (or until
      // someone asks for its id) — the buffer is bounded per run, and a person
      // has at most one run at a time.
      // The request chooses no profile: the administration determines it.
      // Otherwise a modified client could send content to a profile marked as
      // external without the UI ever showing an external warning.
      if (running.has(user.userId)) {
        throw new HttpError(429, "An agent request is already running for this person.", ERROR_CODES.agentBusy);
      }
      const slot = Symbol("agent-run");
      running.set(user.userId, slot);
      const release = (): void => {
        if (running.get(user.userId) === slot) running.delete(user.userId);
      };

      const limiter = new DailyLimiter({
        state: options.state,
        perDay: settings.requestsPerDay,
        ...(options.now ? { now: () => options.now!().getTime() } : {}),
      });
      const limit = limiter.take(user.userId);
      if (!limit.allowed) {
        release();
        throw new HttpError(
          429,
          `The daily limit of ${settings.requestsPerDay} questions is reached; please try again tomorrow.`,
          ERROR_CODES.dailyLimitReached,
        );
      }

      // The run owns the work, not this connection (2.0.0): a lost network ends
      // the subscription, never the run. Only an explicit stop aborts it.
      const session = new AgentRun({
        userId: user.userId,
        graceMs: options.runGraceMs ?? RUN_GRACE_MS,
        maxFrames: options.maxRunFrames ?? MAX_RUN_FRAMES,
        ...(options.now ? { now: () => options.now!().getTime() } : {}),
      });
      runs.set(session.id, session);

      const tools = (scoped: UserContext) =>
        createTools({
          user: scoped,
          perform: (forUser, searchRequest) =>
            performSearch(
              {
                client: options.search,
                alias: options.alias,
                config: options.searchConfig,
                ...(options.report ? { report: options.report } : {}),
                ...(options.names !== undefined ? { names: options.names } : {}),
              },
              { user: forUser, request: searchRequest },
            ),
          context: (input) => getContext(options.messages, input),
          thread: (forUser, tmid, count) => options.threads.thread(forUser, tmid, count),
          rooms: (forUser, query, count) => options.rooms.listFor(forUser, query, count),
          maxMessages: settings.maxMessages,
          roomTypes: settings.roomTypes,
          language,
        });

      const verified =
        context !== undefined ? await verifiedContext(context, user, options.messages, options.rooms) : undefined;

      const events = run({
        question,
        user,
        settings: {
          maxSteps: settings.maxSteps,
          maxMessages: settings.maxMessages,
          systemPrompt: settings.systemPrompt,
          roomTypes: settings.roomTypes,
        },
        tools,
        roomTypes: options.roomTypes,
        chat: (chatMessages, toolDefs, chatOptions) => providerChat(connection, chatMessages, toolDefs, chatOptions),
        language: promptLanguage(language),
        signal: session.controller.signal,
        maxRunMs: runMsOf(settings.maxRunSeconds),
        // The model name appears in the message of an empty answer (K-063).
        model: connection.model,
        // The limits of the profile decide the room for the history (K-067): the
        // window sits on the profile, the output as well.
        ...(connection.contextWindow !== undefined ? { contextWindow: connection.contextWindow } : {}),
        ...(connection.maxTokens !== undefined ? { maxOutputTokens: connection.maxTokens } : {}),
        ...(history !== undefined ? { history: history.turns } : {}),
        ...(history !== undefined && history.dropped > 0 ? { historyDropped: history.dropped } : {}),
        ...(verified !== undefined && verified.length > 0 ? { context: verified } : {}),
        ...(options.now ? { now: options.now } : {}),
      });

      /**
       * Drives the run: reads the events of the loop into the buffer, offers the
       * finished answer to the save slot and ends the run — independent of any
       * connection. What the slot holds is the same the UI builds its turn from:
       * question, answer text and sources; the service has them complete even
       * when nobody is listening at that moment.
       */
      const pump = async (): Promise<void> => {
        let first = true;
        let terminal = false;
        /**
         * What the click on "Save search" would store: question, answer text and
         * sources. The same events the UI builds its turn from, collected here so
         * that the service has them complete even when the client closes the
         * connection. It waits in `pending` — written to the store only by the
         * click itself (2.0.0 point 1).
         */
        const history: SavedAgentContent = { question, answer: "", citations: [] };
        try {
          for await (const event of events) {
            if (event.type === "text" && history.answer.length < MAX_SAVED_ANSWER) {
              history.answer += event.text.slice(0, MAX_SAVED_ANSWER - history.answer.length);
            } else if (event.type === "citation") {
              const citation: SavedAgentContent["citations"][number] = { n: event.n, id: event.id };
              if (event.room !== undefined) citation.room = event.room;
              if (event.ts !== undefined) citation.ts = event.ts;
              if (event.author !== undefined) citation.author = event.author;
              history.citations.push(citation);
            } else if (event.type === "done" && options.pending !== undefined && scope !== undefined) {
              // An answer without a word is no history, and neither is one
              // without a source: the service could never check the text again
              // (2.0.0 point 3), so it must not become a stored answer.
              if (history.answer.trim().length > 0 && history.citations.length > 0) {
                options.pending.put(user.userId, scope, history);
              }
            }
            if (first) {
              first = false;
              // Direct conversations only: the run never reached the model, so it
              // costs no daily quota either.
              if (event.type === "error" && event.code === "no_rooms") limiter.refund(user.userId);
            }
            if (event.type === "done" || event.type === "error") terminal = true;
            session.append(event);
          }
        } catch (error) {
          options.report?.("Agent run failed", error);
          terminal = true;
          session.append({ type: "error", code: "internal", message: "The agent failed with an internal error." });
        } finally {
          // A stopped run says so, so that a resume does not end silently.
          if (session.controller.signal.aborted && !terminal) {
            session.append({ type: "error", code: "aborted", message: "The run was stopped." });
          }
          session.finish();
          release();
        }
      };
      void pump();

      // The reply is one reader among possibly several. A lost connection ends
      // this subscription; the run goes on and the buffer keeps the frames.
      const detach = new AbortController();
      let delivered = 0;
      const onReaderGone = (): void => {
        detach.abort();
        // Without a single frame and without a response head nothing of this run
        // ever reached the client — not even the id. Nobody can continue or stop
        // it then, so it ends with the connection, as it did before 2.0.0.
        if (delivered === 0 && !reply.raw.headersSent) session.stop();
      };
      reply.raw.on("close", onReaderGone);
      request.raw.on("aborted", onReaderGone);
      request.socket.on("close", onReaderGone);

      session.acquire();
      async function* own(): AsyncGenerator<string> {
        try {
          for await (const frame of session.framesFrom(0, detach.signal)) {
            delivered += 1;
            yield frame;
          }
        } finally {
          session.release();
        }
      }

      void reply
        .header("content-type", "text/event-stream; charset=utf-8")
        .header("cache-control", "no-cache, no-store, no-transform")
        .header("connection", "keep-alive")
        .header("x-accel-buffering", "no")
        .header("x-agent-run", session.id);
      return reply.send(Readable.from(own()));
    },
  );

  /**
   * Continues the run of an id (2.0.0): everything after the sequence number the
   * client has seen, then the live events. Owner only; a foreign run answers 404,
   * an expired one 410. Costs no daily request — it is the same run.
   */
  app.get(`${options.basePath}/api/agent/runs/:id/events`, async (request, reply) => {
    const user = await options.auth.resolveUser(request.headers, request.ip);
    const settings = options.settings();
    if (!settings.enabled) throw new HttpError(404, "The agent search is not switched on.", ERROR_CODES.agentDisabled);
    if (!permitted(user, settings)) throw new HttpError(403, "No permitted role for the agent.", ERROR_CODES.forbidden);
    const { id } = request.params as { id: string };
    const session = ownedRun(id, user.userId);
    const rawAfter = (request.query as { after?: unknown }).after;
    const after = typeof rawAfter === "string" && /^\d+$/.test(rawAfter) ? Number(rawAfter) : 0;
    if (after > session.lastSeq) {
      // A number no frame will ever carry: the stream would stay silent for the
      // whole run. Answered like a hole, so the client gives up instead.
      throw new HttpError(410, "This run has not produced that many frames.", ERROR_CODES.notFound);
    }
    if (session.hasGap(after)) {
      throw new HttpError(
        410,
        "The run produced more than the service kept; the answer cannot be continued from here.",
        ERROR_CODES.notFound,
      );
    }
    if (!session.acquire()) {
      throw new HttpError(429, "This run already has as many readers as the service allows.", ERROR_CODES.rateLimited);
    }

    const detach = new AbortController();
    const onReaderGone = (): void => detach.abort();
    reply.raw.on("close", onReaderGone);
    request.raw.on("aborted", onReaderGone);
    request.socket.on("close", onReaderGone);

    async function* resumed(): AsyncGenerator<string> {
      try {
        yield* session.framesFrom(after, detach.signal);
      } finally {
        session.release();
      }
    }

    void reply
      .header("content-type", "text/event-stream; charset=utf-8")
      .header("cache-control", "no-cache, no-store, no-transform")
      .header("connection", "keep-alive")
      .header("x-accel-buffering", "no");
    return reply.send(Readable.from(resumed()));
  });

  /**
   * Ends a run at the provider (2.0.0). This is the explicit stop: closing the
   * page or losing the network no longer ends a run, so the stop has to say so
   * itself. Owner only, like the resume.
   */
  app.delete(`${options.basePath}/api/agent/runs/:id`, async (request) => {
    const user = await options.auth.resolveUser(request.headers, request.ip);
    const settings = options.settings();
    if (!settings.enabled) throw new HttpError(404, "The agent search is not switched on.", ERROR_CODES.agentDisabled);
    if (!permitted(user, settings)) throw new HttpError(403, "No permitted role for the agent.", ERROR_CODES.forbidden);
    const { id } = request.params as { id: string };
    const session = ownedRun(id, user.userId);
    session.stop();
    return { stopped: true };
  });
}
