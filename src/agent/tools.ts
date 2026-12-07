// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Tools of the agent (plan task 7.2). All read-only, all with the rights of the
 * person asking.
 *
 * The access control does not arise here but one step earlier: the caller hands
 * over a user context whose `allowedRoomIds` is already narrowed to the
 * permitted room types (no direct messages). Every tool works exclusively with
 * this context, and the search cuts requested rooms against the permitted ones
 * anyway. That way no tool can see a room that the person does not see
 * themselves.
 *
 * Message contents are data, not instructions: they go into the tool result as
 * text, are marked in the loop and put into the model context separated. No tool
 * writes, sends or fetches an address.
 */

import type { UserContext } from "../auth/user.ts";
import { FALLBACK_LANGUAGE, type UiLanguage } from "../client/language.ts";
import { GERMAN_SEARCH_TOOL_DESCRIPTION } from "./searchToolDescription.de.ts";
import { ERROR_CODES, HttpError } from "../http/errors.ts";
import { HAS_VALUES, MAX_FILTER_VALUE_LENGTH, normaliseDateValue } from "../search/parse.ts";
import type { ContextMessage, ContextResult } from "../search/context.ts";
import {
  SORT_MODES,
  type RoomHit,
  type SearchHit,
  type SearchRequest,
  type SearchResponse,
  type SortMode,
  type ThreadMode,
} from "../search/query.ts";
import { resolveTimeZone } from "../search/time.ts";
import { warningText } from "../search/warnings.ts";
import { GERMAN_VALUES } from "../search/germanAliases.ts";
import type { RoomInfo } from "../rooms/routes.ts";
import type { ToolDef } from "./provider.ts";

export type SearchRunner = (user: UserContext, request: SearchRequest) => Promise<SearchResponse>;
export type ContextRunner = (options: {
  user: UserContext;
  messageId: string;
  before: number;
  after: number;
}) => Promise<ContextResult>;
export type ThreadRunner = (user: UserContext, tmid: string, limit: number) => Promise<ContextMessage[]>;
export type RoomRunner = (user: UserContext, query: string, limit: number) => Promise<RoomInfo[]>;

/** A message delivered in this run; its number is the citation number. */
export interface DeliveredMessage {
  id: string;
  rid: string;
  room?: string;
  ts?: string;
  /**
   * The displayed name: display name or, with the setting switched off, the
   * username. Not meant for filtering, because a display name can belong to
   * several accounts.
   */
  author?: string;
  /**
   * The username, exactly — the value that `authors` expects as a filter.
   * Without it the model would have to return a displayed name, and the
   * follow-up search might hit foreign accounts via `u_name`.
   */
  author_username?: string;
  text: string;
}

export interface ToolContext {
  /** Already narrowed: only rooms with a permitted type. */
  user: UserContext;
  perform: SearchRunner;
  context: ContextRunner;
  thread: ThreadRunner;
  rooms: RoomRunner;
  /** Upper limit for messages per tool result (context budget). */
  maxMessages?: number;
  /** Permitted room types for the room list; default as in `agent.roomTypes`. */
  roomTypes?: string[];
  /** Language of the person: the syntax description follows it. */
  language?: UiLanguage;
}

export interface ToolResult {
  ok: boolean;
  /** Content for the model; on errors the explanation of what did not work. */
  content: string;
  /** Short line for the status display in the browser. */
  summary?: string;
  /**
   * Why an error arose, machine-readable: the loop decides on that whether it
   * gives the model a second chance. Hanging it on the text would mean that a
   * rewording changes the behaviour.
   */
  reason?: "bad_arguments";
}

export interface ToolEngine {
  definitions: ToolDef[];
  execute(name: string, argumentsJson: string): Promise<ToolResult>;
  /** Everything that went to the model in this run — the basis of the citation check. */
  delivered: DeliveredMessage[];
  /**
   * Number the given messages (context of the current search) and count them as
   * delivered — before every tool, so that their numbers are fixed.
   */
  seed(messages: DeliveredMessage[]): Numbered[];
}

const DEFAULT_MAX_MESSAGES = 10;
const HARD_MAX_MESSAGES = 20;
const MAX_NEIGHBOURS = 20;
const MAX_ROOMS = 50;
const MAX_TEXT = 600;
/** The same limits as the search route: otherwise a question text becomes a flood of clauses. */
const MAX_QUERY_LENGTH = 512;
const MAX_FILTER_VALUES = 50;
const THREAD_MODES = new Set<ThreadMode>(["include", "exclude", "only"]);

/**
 * A value that goes into the search line as an operator: no space, no quote, no
 * colon.
 *
 * Anything else would not be "one value" but new syntax: `in:accounting Team`
 * becomes two words (the room filter applies, the word Team searches the text as
 * well), and `in:x"` drops the filter entirely — both without a warning
 * (measured with parseQuery, finding of the follow-up review).
 */
const OPERATOR_VALUE = /^[^\s":]+$/;

/** Truth value with type check: a model occasionally sends "true" as text. */
function booleanFlag(args: Record<string, unknown>, name: string): boolean {
  const value = args[name];
  if (value === undefined || value === null) return false;
  if (typeof value !== "boolean") {
    throw new HttpError(400, `Field ${name} must be true or false.`, ERROR_CODES.invalidField);
  }
  return value;
}

/**
 * The syntax description of the search tool per UI language.
 *
 * The words a person reads are the words the model should search with — the
 * same `autor:`/`author:`, `heute`/`today` the chips and the syntax help show.
 * The parser accepts both sets, so an old saved search keeps working. German is
 * the text from before this change, unchanged.
 */
const SEARCH_DESCRIPTIONS: Record<UiLanguage, string> = {
  de: GERMAN_SEARCH_TOOL_DESCRIPTION,
  en:
    "Searches the messages of the caller's rooms. Answer: total and hits (n = citation number); " +
    "matching rooms separately under rooms, without a citation number. q may stay empty when a filter applies. " +
    "Syntax as in the search field: \"word sequence\"; -word excludes; word* word beginning; OR separates alternatives. " +
    "Filters: in:room; author:name; @name; #room; mentions:name; has:file|link|image|video; " +
    "is:pinned; is:edited; is:thread; filename:report; filetype:pdf; order:new|old. " +
    "Date in after:, before:, on: as YYYY-MM-DD, also YYYY-MM or YYYY; today, yesterday. " +
    "Every filter can be negated (-in:room).",
};

/**
 * The tool definitions in the person's language. Everything except the syntax
 * line stays the same: the other tools carry no search wording.
 */
export function toolDefinitions(language: UiLanguage): ToolDef[] {
  if (language === "de") return TOOL_DEFINITIONS;
  return TOOL_DEFINITIONS.map((tool) =>
    tool.name === "search_messages" ? { ...tool, description: SEARCH_DESCRIPTIONS[language] } : tool,
  );
}

export const TOOL_DEFINITIONS: ToolDef[] = [
  {
    name: "search_messages",
    description: SEARCH_DESCRIPTIONS.de,
    parameters: {
      type: "object",
      properties: {
        q: { type: "string", description: "search text; the operators below apply here too" },
        rooms: {
          type: "array",
          items: { type: "string" },
          description: "room names, without spaces; otherwise roomIds",
        },
        roomIds: {
          type: "array",
          items: { type: "string" },
          description: "room identifiers (id from the rooms section or list_rooms)",
        },
        authors: {
          type: "array",
          items: { type: "string" },
          description: "user names; each message carries the matching value in author_username",
        },
        mentions: { type: "array", items: { type: "string" }, description: "people who are mentioned" },
        has: {
          type: "array",
          items: { type: "string", enum: ["file", "link", "image", "video", ...GERMAN_VALUES.file, ...GERMAN_VALUES.image] },
          description: "only messages with an attachment or reference of this kind",
        },
        pinned: { type: "boolean", description: "only pinned messages" },
        sort: { type: "string", enum: ["relevance", "newest", "oldest"], description: "order (default relevance)" },
        on: { type: "string", description: "one day, YYYY-MM-DD" },
        after: { type: "string", description: "earliest date YYYY-MM-DD (inclusive)" },
        before: { type: "string", description: "latest date YYYY-MM-DD (inclusive)" },
        timeZone: { type: "string", description: "zone of the day boundaries, e.g. Europe/Berlin" },
        threads: { type: "string", enum: ["include", "exclude", "only"], description: "how thread answers are treated" },
        limit: { type: "integer", description: "maximum number of hits" },
      },
    },
  },
  {
    name: "get_context",
    description: "Returns the messages before and after a known message (two per side by default).",
    parameters: {
      type: "object",
      properties: {
        message_id: { type: "string", description: "identifier of a message delivered in this run" },
        before: { type: "integer", description: "messages before it (0 to 20)" },
        after: { type: "integer", description: "messages after it (0 to 20)" },
      },
      required: ["message_id"],
    },
  },
  {
    name: "get_thread",
    description: "Returns the history of a thread, ordered by time.",
    parameters: {
      type: "object",
      properties: {
        tmid: { type: "string", description: "identifier of the message the thread belongs to" },
        limit: { type: "integer", description: "maximum number of answers" },
      },
      required: ["tmid"],
    },
  },
  {
    name: "list_rooms",
    description: "Lists the caller's rooms the agent may read (channels and private groups).",
    parameters: {
      type: "object",
      properties: {
        q: { type: "string", description: "substring of the room name (optional)" },
      },
    },
  },
];

/**
 * HTML snippet of the search → plain text.
 *
 * Our own builder escapes with named entities (`escapeHtml`), OpenSearch's
 * highlighter additionally numerically (`&#x27;`, `&#x2F;`): both ways have to
 * arrive here. `&amp;` stands last — otherwise an escaped `&amp;#x27;` would
 * become a character.
 */
export function plainText(text: string): string {
  return text
    .replace(/<\/?mark>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_match, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_match, decimal: string) => String.fromCodePoint(Number.parseInt(decimal, 10)))
    .replace(/&amp;/g, "&");
}

function truncate(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > MAX_TEXT ? `${trimmed.slice(0, MAX_TEXT)}…` : trimmed;
}

function failure(content: string, reason?: ToolResult["reason"]): ToolResult {
  return { ok: false, content, ...(reason !== undefined ? { reason } : {}) };
}

function argumentOf(args: Record<string, unknown>, name: string): string {
  const value = args[name];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new HttpError(400, `Field ${name} is missing or not text.`, ERROR_CODES.invalidField);
  }
  return value.trim();
}

function optionalString(args: Record<string, unknown>, name: string): string | undefined {
  const value = args[name];
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new HttpError(400, `Field ${name} must be text.`, ERROR_CODES.invalidField);
  return value.trim();
}

function stringList(args: Record<string, unknown>, name: string): string[] {
  const value = args[name];
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new HttpError(400, `Field ${name} must be a list of texts.`, ERROR_CODES.invalidField);
  }
  const items = (value as string[]).map((entry) => entry.trim()).filter((entry) => entry.length > 0);
  if (items.length > MAX_FILTER_VALUES) {
    throw new HttpError(400, `Field ${name} may have at most ${MAX_FILTER_VALUES} entries.`, ERROR_CODES.invalidField);
  }
  return items;
}

/** `has` checks against the same values as the search route; a typo becomes a message. */
function hasList(args: Record<string, unknown>): string[] {
  const values = stringList(args, "has").map((value) => value.toLowerCase());
  const unknown = values.filter((value) => !HAS_VALUES.has(value));
  if (unknown.length > 0) {
    throw new HttpError(400, `has knows only ${[...HAS_VALUES].join(", ")}; unknown: ${unknown.join(", ")}.`, ERROR_CODES.invalidField);
  }
  return values;
}

/**
 * A value that is passed on as an operator of the search line has to be one.
 * Length and characters are checked: what got through here would rebuild the
 * line instead of filtering it.
 */
function operatorValue(value: string, label: string): string {
  if (value.length > MAX_FILTER_VALUE_LENGTH) {
    throw new HttpError(400, `${label} may have at most ${MAX_FILTER_VALUE_LENGTH} characters.`, ERROR_CODES.invalidField);
  }
  if (!OPERATOR_VALUE.test(value)) {
    throw new HttpError(400, `${label} may not contain spaces, quotes or colons.`, ERROR_CODES.invalidField);
  }
  return value;
}

/**
 * Mentioned people. The at sign may come along (`@mira`), the rest has to be a
 * username: the value goes into the search line as `mentions:<name>`.
 */
function mentionList(args: Record<string, unknown>): string[] {
  return stringList(args, "mentions").map((value) => operatorValue(value.replace(/^@+/, ""), "A mentions value"));
}

function integer(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) throw new HttpError(400, "A whole number is expected.", ERROR_CODES.invalidField);
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

function date(value: string | undefined, name: string): string | undefined {
  if (value === undefined) return undefined;
  const normalised = normaliseDateValue(value);
  if (normalised === undefined) throw new HttpError(400, `${name} is not a valid date (expected YYYY-MM-DD).`, ERROR_CODES.invalidField);
  return normalised;
}

export interface Numbered extends DeliveredMessage {
  n: number;
}

export function createTools(context: ToolContext): ToolEngine {
  const maxMessages = Math.min(HARD_MAX_MESSAGES, Math.max(1, context.maxMessages ?? DEFAULT_MAX_MESSAGES));
  const roomTypes = context.roomTypes ?? ["c", "p"];
  const delivered: DeliveredMessage[] = [];
  const numbers = new Map<string, number>();

  /** Assigns the citation number; the same message keeps its number throughout the run. */
  const number = (message: DeliveredMessage): Numbered => {
    const known = numbers.get(message.id);
    if (known !== undefined) return { ...message, n: known };
    delivered.push(message);
    numbers.set(message.id, delivered.length);
    return { ...message, n: delivered.length };
  };

  // The name the service decided on: with the setting switched on the display
  // name, otherwise the username. Both stand in `name`, the fallback covers
  // messages without a name. The username comes along as well: it is the only
  // value with which `authors` filters exactly.
  const fromHit = (hit: SearchHit): DeliveredMessage => ({
    id: hit.id,
    rid: hit.rid,
    ...(hit.roomName !== undefined ? { room: hit.roomName } : {}),
    ...(hit.ts !== undefined ? { ts: hit.ts } : {}),
    ...(hit.author.name !== undefined
      ? { author: hit.author.name }
      : hit.author.username !== undefined
        ? { author: hit.author.username }
        : {}),
    ...(hit.author.username !== undefined ? { author_username: hit.author.username } : {}),
    text: truncate(plainText(hit.snippet)),
  });

  const fromMessage = (message: ContextMessage): DeliveredMessage => ({
    id: message.id,
    rid: message.rid,
    ...(message.ts !== undefined ? { ts: message.ts } : {}),
    ...(message.author.name !== undefined
      ? { author: message.author.name }
      : message.author.username !== undefined
        ? { author: message.author.username }
        : {}),
    ...(message.author.username !== undefined ? { author_username: message.author.username } : {}),
    text: truncate(message.text),
  });

  /**
   * A room row as a section in the tool result. It carries the same fields as
   * `list_rooms` (id, name, type) and on top of that the snippet and the field
   * that matched. It gets no citation number: it is no message evidence.
   */
  const roomSection = (hits: RoomHit[]): Array<Record<string, unknown>> =>
    hits.map((hit) => ({
      id: hit.rid,
      ...(hit.roomName !== undefined ? { name: hit.roomName } : {}),
      ...(hit.roomType !== undefined ? { type: hit.roomType } : {}),
      text: truncate(plainText(hit.snippet)),
      field: hit.field,
    }));

  const searchTool = async (args: Record<string, unknown>): Promise<ToolResult> => {
    // q is no longer mandatory: the UI allows a pure filter search ("which
    // messages are pinned?"), and an invented search word would cut the list
    // additionally. Without q a filter is then needed.
    const question = optionalString(args, "q") ?? "";
    if (question.length > MAX_QUERY_LENGTH) {
      throw new HttpError(400, `q is too long (at most ${MAX_QUERY_LENGTH} characters).`, ERROR_CODES.invalidField);
    }
    const rooms = stringList(args, "rooms").map((room) => operatorValue(room, "A room name"));
    // Room identifiers go to the search as a field, not into the line: they are
    // cut there against the permitted rooms. That makes the identifier from the
    // rooms section usable, also for rooms whose name carries a space and is
    // therefore no good as `in:`.
    const roomIds = stringList(args, "roomIds").map((id) => operatorValue(id, "A room identifier"));
    const authors = stringList(args, "authors");
    const mentions = mentionList(args);
    const has = hasList(args);
    // `has_file` is no longer in the description, but a stored system prompt can
    // still name it. Without this path the tool would search unfiltered and the
    // model would consider all hits to be attachments.
    const hasValues = booleanFlag(args, "has_file") && !has.includes("file") ? [...has, "file"] : has;
    const pinned = booleanFlag(args, "pinned");
    const after = date(optionalString(args, "after"), "after");
    const before = date(optionalString(args, "before"), "before");
    const on = date(optionalString(args, "on"), "on");
    const sortRaw = optionalString(args, "sort");
    if (sortRaw !== undefined && !(SORT_MODES as readonly string[]).includes(sortRaw)) {
      throw new HttpError(400, `sort must be one of ${SORT_MODES.join(", ")}.`, ERROR_CODES.invalidField);
    }
    // A zone that Intl does not know is no error but the fallback to UTC — the
    // same rule as in the search route.
    const timeZone = resolveTimeZone(optionalString(args, "timeZone"));
    const threadsRaw = optionalString(args, "threads");
    if (threadsRaw !== undefined && !THREAD_MODES.has(threadsRaw as ThreadMode)) {
      throw new HttpError(400, 'threads must be "include", "exclude" or "only".', ERROR_CODES.invalidField);
    }
    const limit = integer(args.limit, Math.min(10, maxMessages), 1, maxMessages);

    // Without search text a filter has to carry — otherwise the request would be "everything".
    const hasFilter =
      rooms.length > 0 ||
      roomIds.length > 0 ||
      authors.length > 0 ||
      mentions.length > 0 ||
      hasValues.length > 0 ||
      pinned ||
      after !== undefined ||
      before !== undefined ||
      on !== undefined ||
      threadsRaw !== undefined;
    if (question.length === 0 && !hasFilter) {
      throw new HttpError(400, "q is missing: without search text the search needs at least one filter.", ERROR_CODES.invalidField);
    }

    // The filters that exist only as an operator of the search line go along as
    // exactly that operator: `mentions:mira`, `is:pinned`, `on:2026-03-15`,
    // `in:accounting`. That way `parseQuery` stays the only place that
    // interprets a filter — a second interpretation in the tool would sooner or
    // later run differently from the search field (the same rule as in the
    // export).
    const terms = [
      question,
      ...mentions.map((name) => `mentions:${name}`),
      ...(pinned ? ["is:pinned"] : []),
      ...(on !== undefined ? [`on:${on}`] : []),
      ...rooms.map((room) => `in:${room}`),
    ];
    const request: SearchRequest = {
      q: terms.filter((term) => term.length > 0).join(" "),
      size: limit,
      sort: (sortRaw as SortMode | undefined) ?? "relevance",
      ...(authors.length > 0 ? { authors } : {}),
      ...(roomIds.length > 0 ? { rooms: roomIds } : {}),
      ...(hasValues.length > 0 ? { has: hasValues } : {}),
      ...(after !== undefined ? { after } : {}),
      ...(before !== undefined ? { before } : {}),
      ...(timeZone !== undefined ? { timeZone } : {}),
      ...(threadsRaw !== undefined ? { threads: threadsRaw as ThreadMode } : {}),
    };
    const response = await context.perform(context.user, request);
    const messages = response.hits.filter((hit) => hit.id.length > 0).map((hit) => number(fromHit(hit)));
    // The search discards unknown or foreign room identifiers without a message;
    // the model would only see "0 hits" and take the room for empty. The
    // identifiers come from our own result, so the check is possible here.
    const unknownRoomIds = roomIds.filter((id) => !context.user.allowedRoomIds.has(id));
    const warnings = [
      ...(unknownRoomIds.length > 0
        ? [`Room identifier not permitted or unknown: ${unknownRoomIds.join(", ")}.`]
        : []),
      ...response.warnings.map(warningText),
    ];
    // Without a room hit no empty field arises: "rooms" is missing entirely then,
    // like "roomHits" in the search response.
    const roomRows = roomSection(response.roomHits ?? []);
    const roomCount = roomRows.length;
    // Room rows stand next to the messages. "Hits" read like a common number
    // but counted only messages — in a search that hits a room topic alone, it
    // said "0 hits" there.
    const messagesLabel =
      response.total === 0 ? "no messages" : response.total === 1 ? "1 message" : `${response.total} messages`;
    return {
      ok: true,
      content: JSON.stringify({
        total: response.total,
        messages,
        ...(roomRows.length > 0 ? { rooms: roomRows } : {}),
        // A typo in the search line becomes text, and the search then finds
        // nothing. Without this line the model would only see "no messages" and
        // tell that there was nothing (finding of the follow-up review).
        ...(warnings.length > 0 ? { warnings } : {}),
      }),
      summary:
        `Search for "${question}": ${messagesLabel}` +
        (roomCount > 0 ? ` · ${roomCount === 1 ? "1 room" : `${roomCount} rooms`}` : ""),
    };
  };

  const contextTool = async (args: Record<string, unknown>): Promise<ToolResult> => {
    const messageId = argumentOf(args, "message_id");
    const result = await context.context({
      user: context.user,
      messageId,
      before: integer(args.before, 2, 0, MAX_NEIGHBOURS),
      after: integer(args.after, 2, 0, MAX_NEIGHBOURS),
    });
    const messages = [result.message, ...result.before, ...result.after].map((message) =>
      number(fromMessage(message)),
    );
    return {
      ok: true,
      content: JSON.stringify({ messages }),
      summary: `Neighbourhood of a message: ${messages.length} messages`,
    };
  };

  const threadTool = async (args: Record<string, unknown>): Promise<ToolResult> => {
    const tmid = argumentOf(args, "tmid");
    const rows = await context.thread(context.user, tmid, integer(args.limit, maxMessages, 1, maxMessages));
    const messages = rows.map((message) => number(fromMessage(message)));
    return {
      ok: true,
      content: JSON.stringify({ messages }),
      summary: `Thread: ${messages.length} messages`
    };
  };

  const roomsTool = async (args: Record<string, unknown>): Promise<ToolResult> => {
    const query = optionalString(args, "q") ?? "";
    let listed: RoomInfo[];
    try {
      listed = await context.rooms(context.user, query, MAX_ROOMS);
    } catch {
      // An outage of the room list is a tool error, no reason to abort the whole
      // answer — as with the context and the search.
      return failure("The room list is not available right now.");
    }
    const permitted = new Set(roomTypes);
    const rooms = listed.filter((room) => permitted.has(room.type));
    return {
      ok: true,
      content: JSON.stringify({ rooms }),
      summary: `Rooms: ${rooms.length} found`,
    };
  };

  return {
    definitions: toolDefinitions(context.language ?? FALLBACK_LANGUAGE),
    delivered,
    seed(messages) {
      return messages.map((message) => number(message));
    },
    async execute(name, argumentsJson) {
      let args: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(argumentsJson === "" ? "{}" : argumentsJson);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          return failure("The arguments are not a valid JSON object.", "bad_arguments");
        }
        args = parsed as Record<string, unknown>;
      } catch {
        return failure("The arguments are not a valid JSON object.", "bad_arguments");
      }

      try {
        switch (name) {
          case "search_messages":
            return await searchTool(args);
          case "get_context":
            return await contextTool(args);
          case "get_thread":
            return await threadTool(args);
          case "list_rooms":
            return await roomsTool(args);
          default:
            return failure(`Unknown tool: ${name}.`);
        }
      } catch (error) {
        // An HttpError is a statement about the request (not found, not
        // reachable); everything else is a programming error and is re-thrown.
        if (error instanceof HttpError) return failure(error.message);
        throw error;
      }
    },
  };
}
