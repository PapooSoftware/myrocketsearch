// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Turns a Rocket.Chat message into an index document (own/reports/plan.md,
 * section 5 and task 2.2). Returns null if the message does not belong in the
 * index: system messages, edit states, encrypted rooms, omnichannel rooms and
 * room types that are not enabled.
 */

import { codeTokensOf } from "../search/code.ts";

export interface RcAttachment {
  text?: string;
  title?: string;
  title_link?: string;
  description?: string;
  /** File name of an attachment without its own title_link. */
  name?: string;
  /** Identifier of the uploaded file (K-043). */
  fileId?: string;
  /** MIME type of the attachment as Rocket.Chat keeps it (K-071). */
  type?: string;
}

export interface RcMessage {
  _id: string;
  rid?: string;
  msg?: string;
  ts?: Date;
  t?: string;
  tmid?: string;
  _hidden?: boolean;
  pinned?: boolean;
  editedAt?: Date;
  u?: { _id?: string; username?: string; name?: string };
  file?: { _id?: string; name?: string; type?: string };
  attachments?: RcAttachment[];
  /**
   * Mentioned people (K-059). Rocket.Chat puts them on the message as their own
   * field, not in the text; `name` is the display name and is deliberately not
   * taken over.
   */
  mentions?: Array<{ _id?: string; username?: string; name?: string }>;
}

export interface RcRoom {
  _id: string;
  t?: string;
  name?: string;
  fname?: string;
  encrypted?: boolean;
  /** Topic of the room (K-047). */
  topic?: string;
  /** Description of the room (K-047). */
  description?: string;
}

export interface IndexSettings {
  roomTypes: string[];
  /** "Index attachments" is configurable, default on. */
  includeAttachments?: boolean;
}
export interface IndexDoc {
  id: string;
  rid: string;
  tmid?: string;
  u_id?: string;
  u_username?: string;
  u_name?: string;
  room_name?: string;
  room_type?: string;
  /**
   * Topic and description of the room (K-047). They stand as their own fields
   * next to the message text and are only evaluated by the room row of the
   * search, not by the message query: otherwise a word from the topic would hit
   * every message of the room.
   */
  room_topic?: string;
  room_description?: string;
  ts?: Date;
  edited_at?: Date;
  msg?: string;
  /**
   * Message text as words with punctuation (K-071). Only filled if `msg`
   * contains one of the characters the analyzer otherwise splits on — `<?php`
   * would otherwise be left as `php` and the search would find thousands of
   * false hits. The value is the word list from `codeTokensOf`, not the raw
   * text.
   */
  code_tokens?: string;
  att_text?: string;
  /**
   * Content of uploaded files (K-043). Not obtained from the message, but added
   * after the extraction.
   */
  file_text?: string;
  file_names?: string;
  /**
   * Usernames and identifiers of the mentioned people (K-059). As a list, not
   * as one string: `mention_usernames` is keyword, and `terms` matches a single
   * name inside it — in a space-joined string only the whole chain would be one
   * value.
   */
  mention_usernames?: string[];
  mention_ids?: string[];
  has_file: boolean;
  /** Whether the message text contains a link (K-059), see `hasLink`. */
  has_link: boolean;
  /**
   * Extensions of the attached files (K-071), lower case and without
   * duplicates. As a list, because a message can carry several attachments and
   * `terms` on `file_type` matches every single value.
   */
  file_type?: string[];
  /**
   * Identifier of the message's uploaded file (K-090) — from
   * `message.file._id`, so that the interface can build
   * `/file-upload/<id>/<name>`. The same condition as `file_names`
   * (`includeAttachments`): without attachment indexing the identifier would
   * never be usable. It deliberately is NOT in `ContentFields`: it arises from
   * the message, not from the extraction, and therefore survives the reconcile.
   */
  file_id?: string;
  is_thread_reply: boolean;
  pinned?: boolean;
}

// Defaults are c, p and d. This export contains no d rooms, so the measurement
// is unaffected by that.
const DEFAULT_ROOM_TYPES = ["c", "p", "d"];

/**
 * Length the room description is cut to (K-047).
 *
 * It is free text and stands on EVERY document of the room: without a cap the
 * index grows with the text times the number of messages. The topic stays
 * complete — Rocket.Chat limits it to a short length (255 characters).
 */
export const ROOM_DESCRIPTION_LIMIT = 500;

/** Room field as an index value: empty and whitespace only count as "none". */
function roomText(value: string | undefined, limit?: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (limit === undefined || trimmed.length <= limit) return trimmed;
  const cut = trimmed.slice(0, limit);
  // No half surrogate pair at the edge (emoji in the topic): otherwise the
  // index holds a replacement character instead of the character.
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/**
 * Topic of the room as an index value (K-047). The same rule as in
 * `toIndexDoc`, so that the initial fill and the event stream do not diverge.
 */
export function roomTopicOf(room: RcRoom): string | undefined {
  return roomText(room.topic);
}

/** Description of the room as an index value: cut to `ROOM_DESCRIPTION_LIMIT`. */
export function roomDescriptionOf(room: RcRoom): string | undefined {
  return roomText(room.description, ROOM_DESCRIPTION_LIMIT);
}

/**
 * Detection of a link in the message text (K-059).
 *
 * Deliberately narrow: `http://`, `https://` and `www.` — a bare domain
 * (`example.org`, `report.pdf`) is not a link, otherwise every abbreviation
 * would become one. Limit: Markdown is not resolved, so a link inside a code
 * block counts. Only `msg` is checked; a link preview in the description of an
 * attachment is not the message.
 */
const LINK_PATTERN = /(?:https?:\/\/|www\.)/i;

export function hasLink(message: RcMessage): boolean {
  return typeof message.msg === "string" && LINK_PATTERN.test(message.msg);
}

function distinct(values: Array<string | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => typeof value === "string" && value.trim().length > 0))];
}

/**
 * Usernames of the mentions, without display names (K-059).
 *
 * Lower case and trimmed: Rocket.Chat is unique on usernames regardless of
 * spelling (the same account may show up as `Kevin` and as `kevin`), but the
 * field is `keyword`. The query side also writes lower case (`mentionValues`),
 * otherwise `mentions:Kevin` would not find the own mentions — measured on
 * 2026-12-04: 18 of 61 accounts carry upper case letters.
 */
export function mentionUsernamesOf(message: RcMessage): string[] {
  return distinct(
    (message.mentions ?? []).map((mention) =>
      typeof mention.username === "string" ? mention.username.trim().toLowerCase() : undefined,
    ),
  );
}

/** Identifiers of the mentions (K-059). */
export function mentionIdsOf(message: RcMessage): string[] {
  return distinct((message.mentions ?? []).map((mention) => mention._id));
}

/** Extension from a file name; `undefined` if it carries none. */
function extensionOfName(name: string | undefined): string | undefined {
  if (typeof name !== "string") return undefined;
  const match = /\.([A-Za-z0-9]{1,5})$/.exec(name.trim());
  const extension = match?.[1]?.toLowerCase();
  // A numeric ending is a date or a version, not a file type:
  // "report 04.12.2026" would otherwise be `filetype:2026`.
  if (extension === undefined || /^\d+$/.test(extension)) return undefined;
  return extension;
}

/**
 * MIME types whose last section is not an extension. Without this table
 * `text/plain` would become the type `plain` and `filetype:txt` would not find
 * the file.
 */
const MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  "text/plain": "txt",
  "text/csv": "csv",
  "text/html": "html",
  "text/markdown": "md",
  "text/javascript": "js",
  "text/xml": "xml",
  "text/rtf": "rtf",
  "text/calendar": "ics",
  "text/vcard": "vcf",
  "application/json": "json",
  "application/xml": "xml",
  "application/pdf": "pdf",
  "application/zip": "zip",
  "application/gzip": "gz",
};

/**
 * Extension from a MIME type; `undefined` if it yields none.
 *
 * Rocket.Chat writes the type of the file into `file.type`, not its extension
 * (`application/pdf`). The last section usually serves as the extension — except
 * for the long Word types, where it says `…wordprocessingml.document`; in that
 * case the file name delivers the extension.
 */
function extensionOfMime(type: string | undefined): string | undefined {
  if (typeof type !== "string") return undefined;
  const lowered = type.toLowerCase().split(";")[0]?.trim() ?? "";
  const known = MIME_EXTENSIONS[lowered];
  if (known !== undefined) return known;
  const subtype = lowered.split("/")[1];
  if (subtype === undefined) return undefined;
  const last = (subtype.split("+")[0] ?? "").split(".").pop() ?? "";
  return /^[a-z0-9]{1,5}$/.test(last) ? last : undefined;
}

/**
 * The extensions of the attached files (K-071) for `filetype:` and `has:bild`.
 *
 * From file names and MIME type, because neither of the two carries them
 * reliably on its own: `index.php` is in the name, `application/pdf` only in the
 * type, and the long Word type ends on `document`. Lower case and without
 * duplicates — the field is `keyword`, one value is one type.
 */
export function fileTypesOf(message: RcMessage): string[] {
  const names = [message.file?.name, ...(message.attachments ?? []).flatMap((a) => [a.title, a.name])];
  return distinct([
    ...names.map((name) => extensionOfName(name)),
    extensionOfMime(message.file?.type),
    ...(message.attachments ?? []).map((a) => extensionOfMime(a.type)),
  ]);
}

export function toIndexDoc(
  message: RcMessage,
  room: RcRoom | undefined,
  settings: IndexSettings = { roomTypes: DEFAULT_ROOM_TYPES },
): IndexDoc | null {
  if (!message.rid) return null;
  if (message.t !== undefined) return null; // system message
  if (message._hidden === true) return null; // edit state
  // Without a room no type check is possible — then better not index
  // (fail-closed), otherwise a message from a direct or omnichannel room would
  // get through whose room is missing from the import.
  if (!room) return null;
  if (room.encrypted === true) return null;
  const roomType = room.t;
  if (roomType === "l") return null; // Omnichannel is always excluded
  if (roomType === undefined || !settings.roomTypes.includes(roomType)) return null;

  const attachments = message.attachments ?? [];
  const includeAttachments = settings.includeAttachments ?? true;
  // Descriptions are running text and therefore belong in att_text, not in the
  // file names (attachments contribute title, description and file names; the
  // description is searchable content).
  const attText = includeAttachments
    ? attachments
        .flatMap((a) => [a.text, a.description])
        .filter((text): text is string => typeof text === "string" && text.length > 0)
        .join(" ")
    : "";
  const fileNameParts = includeAttachments
    ? [message.file?.name, ...attachments.flatMap((a) => [a.title, a.name])].filter(
        (name): name is string => typeof name === "string" && name.length > 0,
      )
    : [];

  const roomTopic = roomTopicOf(room);
  const roomDescription = roomDescriptionOf(room);
  const mentionUsernames = mentionUsernamesOf(message);
  const mentionIds = mentionIdsOf(message);
  const codeTokens = message.msg === undefined ? [] : codeTokensOf(message.msg);
  // Without attachment indexing there is no label either: the same condition as
  // for `att_text` and `file_names`.
  const fileTypes = includeAttachments ? fileTypesOf(message) : [];

  return {
    id: message._id,
    rid: message.rid,
    ...(message.tmid ? { tmid: message.tmid } : {}),
    ...(message.u?._id ? { u_id: message.u._id } : {}),
    ...(message.u?.username ? { u_username: message.u.username } : {}),
    ...(message.u?.name ? { u_name: message.u.name } : {}),
    ...(room?.name ? { room_name: room.name } : {}),
    ...(roomType ? { room_type: roomType } : {}),
    ...(roomTopic ? { room_topic: roomTopic } : {}),
    ...(roomDescription ? { room_description: roomDescription } : {}),
    ...(message.ts ? { ts: message.ts } : {}),
    ...(message.editedAt ? { edited_at: message.editedAt } : {}),
    ...(message.msg ? { msg: message.msg } : {}),
    ...(codeTokens.length > 0 ? { code_tokens: codeTokens.join(" ") } : {}),
    ...(attText ? { att_text: attText } : {}),
    ...(fileNameParts.length > 0 ? { file_names: fileNameParts.join(" ") } : {}),
    ...(mentionUsernames.length > 0 ? { mention_usernames: mentionUsernames } : {}),
    ...(mentionIds.length > 0 ? { mention_ids: mentionIds } : {}),
    has_file: Boolean(message.file ?? attachments.length > 0),
    has_link: hasLink(message),
    ...(fileTypes.length > 0 ? { file_type: fileTypes } : {}),
    ...(includeAttachments && typeof message.file?._id === "string" && message.file._id.length > 0
      ? { file_id: message.file._id }
      : {}),
    is_thread_reply: Boolean(message.tmid),
    ...(message.pinned !== undefined ? { pinned: message.pinned } : {}),
  };
}
