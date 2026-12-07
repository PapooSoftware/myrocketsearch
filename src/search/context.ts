// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Context of a message: two messages before and after it, live from MongoDB.
 *
 * The access check lives here and not in the route: the room of the requested
 * message must lie in the person's allowed rooms. If it does not, the endpoint
 * answers with 404 — not with 403. A 403 would confirm that the message exists;
 * with an access guard that is already half the information.
 */

import type { Db } from "mongodb";
import type { UserContext } from "../auth/user.ts";
import { ERROR_CODES, HttpError } from "../http/errors.ts";
import { personLabel, USERNAMES_ONLY, type DisplayNames } from "../users/names.ts";

export interface ContextMessage {
  id: string;
  rid: string;
  ts: string;
  text: string;
  author: { id?: string; username?: string; name?: string };
  tmid?: string;
  /** True if a file or attachment hangs on the message; absent if the source does not know. */
  hasFile?: boolean;
  /** File names and attachment titles, as far as the message carries them (one string). */
  attachmentNames?: string;
}

export interface ContextResult {
  message: ContextMessage;
  before: ContextMessage[];
  after: ContextMessage[];
}

/** Where messages and neighbours come from; separated so that tests need no database. */
export interface MessageSource {
  findMessage(id: string, blockedUserIds?: readonly string[]): Promise<ContextMessage | undefined>;
  neighbours(
    rid: string,
    ts: string,
    id: string,
    tmid: string | undefined,
    before: number,
    after: number,
    blockedUserIds?: readonly string[],
  ): Promise<{ before: ContextMessage[]; after: ContextMessage[] }>;
}

const MAX_NEIGHBOURS = 20;
const MESSAGE_COLLECTION = "rocketchat_message";

function clamp(value: number): number {
  if (!Number.isFinite(value)) return 2;
  return Math.min(MAX_NEIGHBOURS, Math.max(0, Math.trunc(value)));
}

/** Block list as a list for the query; empty means "nothing to exclude". */
function blockedOf(user: UserContext): string[] {
  return user.blockedUserIds !== undefined && user.blockedUserIds.size > 0 ? [...user.blockedUserIds] : [];
}

/** Exclusion of blocked people; empty means "no clause". */
function blockFilter(blocked: readonly string[] | undefined): Record<string, unknown> {
  return blocked !== undefined && blocked.length > 0 ? { "u._id": { $nin: blocked } } : {};
}

export async function getContext(
  source: MessageSource,
  options: { user: UserContext; messageId: string; before: number; after: number },
): Promise<ContextResult> {
  const notFound = new HttpError(404, "Message not found.", ERROR_CODES.messageNotFound);
  // Without allowed rooms no message can be allowed; the database is then not
  // asked at all.
  if (options.user.allowedRoomIds.size === 0) throw notFound;

  const message = await source.findMessage(options.messageId, blockedOf(options.user));
  if (!message) throw notFound;
  if (!options.user.allowedRoomIds.has(message.rid)) throw notFound;

  let neighbours: { before: ContextMessage[]; after: ContextMessage[] };
  try {
    neighbours = await source.neighbours(
      message.rid,
      message.ts,
      message.id,
      message.tmid,
      clamp(options.before),
      clamp(options.after),
      blockedOf(options.user),
    );
  } catch (error) {
    // A database failure is not a programming error (that would be 500), but
    // "not available right now".
    throw new HttpError(503, "The context is not available right now.", ERROR_CODES.serviceUnavailable);
  }
  return { message, before: neighbours.before, after: neighbours.after };
}

interface StoredMessage {
  _id?: string;
  rid?: string;
  msg?: string;
  ts?: Date;
  tmid?: string;
  t?: string;
  _hidden?: boolean;
  u?: { _id?: string; username?: string; name?: string };
  file?: { name?: string };
  attachments?: Array<{ title?: string; name?: string }>;
}

/**
 * Attachment fields as in the index (src/index/transform.ts): a message with a
 * file or attachment is an attachment message; the names come from file name,
 * title and attachment name. The hit list shows that same chip, the context must
 * not invent it — hence the same rule in the same place.
 */
export function toContextMessage(raw: StoredMessage, useRealName: boolean): ContextMessage | undefined {
  if (typeof raw._id !== "string" || typeof raw.rid !== "string") return undefined;
  const ts = raw.ts instanceof Date ? raw.ts.toISOString() : undefined;
  if (ts === undefined) return undefined;
  const username = typeof raw.u?.username === "string" ? raw.u.username : undefined;
  const names = [raw.file?.name, ...(raw.attachments ?? []).flatMap((entry) => [entry.title, entry.name])].filter(
    (name): name is string => typeof name === "string" && name.length > 0,
  );
  const message: ContextMessage = {
    id: raw._id,
    rid: raw.rid,
    ts,
    text: typeof raw.msg === "string" ? raw.msg : "",
    author: {
      id: typeof raw.u?._id === "string" ? raw.u._id : undefined,
      username,
      name: personLabel(useRealName, typeof raw.u?.name === "string" ? raw.u.name : undefined, username),
    },
    hasFile: raw.file !== undefined || (raw.attachments?.length ?? 0) > 0,
  };
  if (typeof raw.tmid === "string") message.tmid = raw.tmid;
  if (names.length > 0) message.attachmentNames = names.join(" ");
  return message;
}

/**
 * Messages from the Rocket.Chat database. Read-only, and only the fields the
 * display needs. `names` decides how people are called (K-044).
 */
export function createMongoMessageSource(db: Db, names: DisplayNames = USERNAMES_ONLY): MessageSource {
  const collection = db.collection<StoredMessage>(MESSAGE_COLLECTION);
  const projection = { msg: 1, rid: 1, ts: 1, tmid: 1, u: 1, file: 1, attachments: 1 };

  const load = async (
    filter: Record<string, unknown>,
    direction: 1 | -1,
    limit: number,
    useRealName: boolean,
  ): Promise<ContextMessage[]> => {
    if (limit === 0) return [];
    const rows = await collection
      .find({ ...filter, t: { $exists: false }, _hidden: { $ne: true } } as never, { projection })
      .sort({ ts: direction, _id: direction })
      .limit(limit)
      .toArray();
    const messages = rows.flatMap((row) => {
      const message = toContextMessage(row, useRealName);
      return message === undefined ? [] : [message];
    });
    return direction === -1 ? messages.reverse() : messages;
  };

  return {
    async findMessage(id, blocked) {
      // The same visibility rules as for the neighbours: a deleted message or
      // an edit state cannot be retrieved by its identifier, even if the
      // identifier is known. A message of a blocked person also counts as not
      // existing.
      const useRealName = await names.useRealName();
      const row = await collection.findOne(
        { _id: id, t: { $exists: false }, _hidden: { $ne: true }, ...blockFilter(blocked) } as never,
        { projection },
      );
      return row === null ? undefined : toContextMessage(row, useRealName);
    },
    async neighbours(rid, ts, id, tmid, before, after, blocked) {
      // A thread reply gets its thread, a room message the room history:
      // otherwise replies would stand in the picture without their question.
      const scope: Record<string, unknown> = tmid === undefined ? { rid, tmid: { $exists: false } } : { rid, tmid };
      const hide = blockFilter(blocked);
      const at = new Date(ts);
      const useRealName = await names.useRealName();
      // A tie down to the millisecond is frequent in the import. Without _id as
      // a second key the sibling message would drop out of both directions and
      // the history would show a gap.
      const [older, newer] = await Promise.all([
        load({ ...scope, ...hide, $or: [{ ts: { $lt: at } }, { ts: at, _id: { $lt: id } }] }, -1, before, useRealName),
        load({ ...scope, ...hide, $or: [{ ts: { $gt: at } }, { ts: at, _id: { $gt: id } }] }, 1, after, useRealName),
      ]);
      return { before: older, after: newer };
    },
  };
}
