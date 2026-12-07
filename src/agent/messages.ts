// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Thread history for the agent (plan task 7.2, tool `get_thread`).
 *
 * The context endpoint delivers only neighbours; a thread needs its answers.
 * Access control holds as everywhere: the message whose thread is requested has
 * to lie in a permitted room — otherwise 404, not 403 (a 403 would confirm that
 * it exists). Reading only.
 */

import type { Db } from "mongodb";
import type { UserContext } from "../auth/user.ts";
import { ERROR_CODES, HttpError } from "../http/errors.ts";
import type { ContextMessage } from "../search/context.ts";
import { personLabel, USERNAMES_ONLY, type DisplayNames } from "../users/names.ts";

export interface ThreadSource {
  thread(user: UserContext, tmid: string, limit: number): Promise<ContextMessage[]>;
}

const MESSAGE_COLLECTION = "rocketchat_message";
const PROJECTION = { msg: 1, rid: 1, ts: 1, tmid: 1, u: 1 };
const MAX_THREAD = 20;

interface StoredMessage {
  _id?: unknown;
  rid?: unknown;
  msg?: unknown;
  ts?: unknown;
  tmid?: unknown;
  u?: { _id?: unknown; username?: unknown; name?: unknown };
}

function toMessage(raw: StoredMessage, useRealName: boolean): ContextMessage | undefined {
  if (typeof raw._id !== "string" || typeof raw.rid !== "string" || !(raw.ts instanceof Date)) return undefined;
  const username = typeof raw.u?.username === "string" ? raw.u.username : undefined;
  const message: ContextMessage = {
    id: raw._id,
    rid: raw.rid,
    ts: raw.ts.toISOString(),
    text: typeof raw.msg === "string" ? raw.msg : "",
    author: {
      id: typeof raw.u?._id === "string" ? raw.u._id : undefined,
      username,
      name: personLabel(useRealName, typeof raw.u?.name === "string" ? raw.u.name : undefined, username),
    },
  };
  if (typeof raw.tmid === "string") message.tmid = raw.tmid;
  return message;
}

export function createMongoThreadSource(db: Db, names: DisplayNames = USERNAMES_ONLY): ThreadSource {
  const collection = db.collection<StoredMessage>(MESSAGE_COLLECTION);
  return {
    async thread(user, tmid, limit) {
      const notFound = new HttpError(404, "Message not found.", ERROR_CODES.messageNotFound);
      if (user.allowedRoomIds.size === 0) throw notFound;
      const useRealName = await names.useRealName();
      // Blocked people do not exist for this person: the thread of a blocked
      // message is therefore not retrievable either.
      const hide =
        user.blockedUserIds !== undefined && user.blockedUserIds.size > 0
          ? { "u._id": { $nin: [...user.blockedUserIds] } }
          : {};
      let parent: StoredMessage | null;
      try {
        parent = await collection.findOne(
          { _id: tmid, t: { $exists: false }, _hidden: { $ne: true }, ...hide } as never,
          { projection: PROJECTION },
        );
      } catch {
        throw new HttpError(503, "The thread is not available right now.", ERROR_CODES.serviceUnavailable);
      }
      const rid = parent?.rid;
      if (typeof rid !== "string" || !user.allowedRoomIds.has(rid)) throw notFound;

      const clamped = Math.min(MAX_THREAD, Math.max(1, Math.trunc(limit)));
      let rows: StoredMessage[];
      try {
        rows = await collection
          .find(
            { tmid, rid, t: { $exists: false }, _hidden: { $ne: true }, ...hide } as never,
            { projection: PROJECTION },
          )
          .sort({ ts: 1, _id: 1 })
          .limit(clamped)
          .toArray();
      } catch {
        throw new HttpError(503, "The thread is not available right now.", ERROR_CODES.serviceUnavailable);
      }
      const replies = rows.flatMap((row) => {
        const message = toMessage(row, useRealName);
        return message === undefined ? [] : [message];
      });
      // The question belongs to the history: answers without their reference
      // cannot be placed by the model. It counts against the same upper limit.
      const root = toMessage(parent as StoredMessage, useRealName);
      if (root === undefined) return replies.slice(0, clamped);
      return replies.some((message) => message.id === root.id)
        ? replies.slice(0, clamped)
        : [root, ...replies].slice(0, clamped);
    },
  };
}
