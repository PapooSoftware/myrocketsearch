// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Pure logic for the test-system seed: turns the data dump into the documents
 * Rocket.Chat 8.9 needs to display them.
 *
 * Deliberately without third-party packages and without database access, so the
 * invariants in test/testsystem-invariants.test.mjs run without an install and
 * the pre-check can check them. The field shapes come from a running
 * Rocket.Chat 8.9.0, not from the docs; the evidence is in own/reports/compat/8.9.md.
 */

import { createHash } from "node:crypto";

/** Non-routable domain for all test addresses (RFC 2606). */
export const TEST_EMAIL_DOMAIN = "mrs.invalid";

/** Contract version of the manifest between seed and Playwright tests. */
export const MANIFEST_VERSION = 3;

export function testEmail(username: string): string {
  return `${username}@${TEST_EMAIL_DOMAIN}`;
}

/**
 * Rocket.Chat hashes the password with SHA-256 before bcrypt (Meteor scheme).
 * Without this pre-hash the login answers 401 even though the hash looks
 * valid.
 */
export function passwordDigest(password: string): string {
  return createHash("sha256").update(password, "utf8").digest("hex");
}

/**
 * bcrypt rounds of the test accounts. The recipe is
 * bcrypt(passwordDigest(password), TEST_BCRYPT_ROUNDS); the seed and the
 * follow-up script share the number, so a login never fails on a diverging
 * round count.
 */
export const TEST_BCRYPT_ROUNDS = 10;

export interface SeedUserDoc {
  _id: string;
  createdAt: Date;
  avatarOrigin: string;
  name: string;
  username: string;
  status: string;
  statusDefault: string;
  utcOffset: number;
  active: boolean;
  type: "user";
  emails: { address: string; verified: boolean }[];
  _updatedAt: Date;
  services: { password: { bcrypt: string } };
  roles: string[];
}

export interface UserInput {
  _id: string;
  username: string;
  name: string;
  createdAt: Date;
  /** bcrypt(passwordDigest(password)) — computed in the CLI. */
  passwordHash: string;
  roles?: string[];
}

export function buildUserDoc(input: UserInput): SeedUserDoc {
  return {
    _id: input._id,
    createdAt: input.createdAt,
    avatarOrigin: "none",
    name: input.name,
    username: input.username,
    status: "offline",
    statusDefault: "online",
    utcOffset: 0,
    active: true,
    type: "user",
    // Unverified: in 8.9 a verified address switches on two-factor by e-mail
    // automatically, and the login then answers "totp-required".
    emails: [{ address: testEmail(input.username), verified: false }],
    _updatedAt: input.createdAt,
    services: { password: { bcrypt: input.passwordHash } },
    roles: input.roles ?? ["user"],
  };
}

/**
 * Test account without a single membership. The administration is no good as a
 * probe for "does the service count only memberships without the option?":
 * the instance creates system rooms for it at any time (update notice from
 * rocket.cat, incident 04.12.2026 00:54). This account belongs to nobody but
 * the test system and starts out with zero subscriptions.
 */
export const NO_ROOM_USERNAME = "mrs-ohne-raum"; // lang-de
export const NO_ROOM_USER_ID = "mrsTsNoRoom000001";

export function buildNoRoomUser(input: { createdAt: Date; passwordHash: string }): SeedUserDoc {
  return buildUserDoc({
    _id: NO_ROOM_USER_ID,
    username: NO_ROOM_USERNAME,
    name: "Test person without a room",
    createdAt: input.createdAt,
    passwordHash: input.passwordHash,
    roles: ["user"],
  });
}

export interface RoomLike {
  _id: string;
  name: string;
  fname?: string;
  t: string;
  ts?: Date;
}

export interface RoomStats {
  msgs: number;
  lm: Date | undefined;
  /** Last message including text — the room list shows it as a preview. */
  lastMessage: { _id: string; ts: Date; msg?: string } | undefined;
}

export interface MessageLike {
  _id: string;
  ts: Date;
  msg?: string;
}

/**
 * Counts messages per room and remembers the chronologically last one — the
 * room list in Rocket.Chat shows count, timestamp and preview text of the last
 * message.
 */
export function messageStats(): { add(message: MessageLike): void; finish(): RoomStats } {
  let msgs = 0;
  let lm: Date | undefined;
  let lastMessage: { _id: string; ts: Date; msg?: string } | undefined;

  return {
    add(message) {
      msgs += 1;
      if (!lm || message.ts > lm) {
        lm = message.ts;
        lastMessage = { _id: message._id, ts: message.ts, msg: message.msg };
      }
    },
    finish() {
      return { msgs, lm, lastMessage };
    },
  };
}

export interface SeedRoomDoc {
  _id: string;
  name: string;
  fname: string;
  _updatedAt: Date;
  t: string;
  msgs: number;
  usersCount: number;
  u: { _id: string; username: string; name: string };
  ts: Date;
  ro: boolean;
  default: boolean;
  sysMes: boolean;
  lm: Date;
  /**
   * Members as username and id. Rocket.Chat checks membership in the room
   * document; if the field stays empty, the client behaves like a stranger in
   * its own room (measured: all rooms from the dump had empty usernames,
   * own/reports/compat/8.9.md).
   */
  usernames?: string[];
  uids?: string[];
  lastMessage?: { _id: string; ts: Date; msg?: string; rid: string; u: { _id: string; username: string; name: string } };
}

export interface RoomInput {
  room: RoomLike;
  owner: { _id: string; username: string; name: string };
  stats: RoomStats;
  members: number;
  /** Member list; replaces `members` as the source for `usersCount`. */
  usernames?: string[];
  uids?: string[];
  updatedAt: Date;
}

export function buildRoomDoc(input: RoomInput): SeedRoomDoc {
  const { room, owner, stats, members, updatedAt, usernames, uids } = input;
  const ts = room.ts ?? updatedAt;
  const lm = stats.lm ?? ts;
  const doc: SeedRoomDoc = {
    _id: room._id,
    name: room.name,
    fname: room.fname ?? room.name,
    _updatedAt: updatedAt,
    t: room.t,
    msgs: stats.msgs,
    usersCount: usernames ? usernames.length : members,
    u: owner,
    ts,
    ro: false,
    default: false,
    sysMes: true,
    lm,
  };
  if (usernames) doc.usernames = usernames;
  if (uids) doc.uids = uids;
  if (stats.lastMessage) {
    doc.lastMessage = { ...stats.lastMessage, rid: room._id, u: owner };
  }
  return doc;
}

export interface SeedSubscriptionDoc {
  _id: string;
  open: boolean;
  alert: boolean;
  unread: number;
  userMentions: number;
  groupMentions: number;
  ts: Date;
  rid: string;
  name: string;
  fname: string;
  t: string;
  u: { _id: string; username: string; name: string };
  ls: Date;
  roles: string[];
  _updatedAt: Date;
  lr: Date;
}

export interface SubscriptionInput {
  subscription: { _id: string; rid: string; t: string; name: string; ls?: Date; roles?: string[] };
  room: { _id: string; name: string; fname?: string };
  user: { _id: string; username: string; name: string };
  now: Date;
}

export function buildSubscriptionDoc(input: SubscriptionInput): SeedSubscriptionDoc {
  const { subscription, room, user, now } = input;
  const ls = subscription.ls ?? now;
  return {
    _id: subscription._id,
    open: true,
    alert: false,
    unread: 0,
    userMentions: 0,
    groupMentions: 0,
    ts: now,
    rid: subscription.rid,
    name: subscription.name,
    fname: room.fname ?? room.name,
    t: subscription.t,
    u: user,
    ls,
    roles: subscription.roles ?? [],
    _updatedAt: now,
    lr: ls,
  };
}

/** Member of a room: id, username and display name. */
export interface RoomMember {
  _id: string;
  username: string;
  name: string;
}

/** Message of a synthetic room, in the shape 8.9 needs to display it. */
export interface SeedMessageDoc {
  _id: string;
  rid: string;
  msg: string;
  ts: Date;
  _updatedAt: Date;
  u: RoomMember;
}

/** A synthetic room with everything it needs to live. */
export interface SeedRoomSet {
  room: SeedRoomDoc;
  subscriptions: SeedSubscriptionDoc[];
  messages: SeedMessageDoc[];
}

/**
 * Messages of a synthetic room. Timestamps in a fixed order, so the seed stays
 * repeatable and the room list has a preview.
 */
function buildMessages(roomId: string, authors: RoomMember[], texts: string[], now: Date): SeedMessageDoc[] {
  return texts.map((msg, index) => {
    const ts = new Date(now.getTime() + (index + 1) * 1000);
    return {
      _id: `${roomId}-msg-${index + 1}`,
      rid: roomId,
      msg,
      ts,
      _updatedAt: ts,
      u: authors[index % authors.length] as RoomMember,
    };
  });
}

/**
 * Direct conversation between two test persons.
 *
 * The dump contains no direct messages (0 rooms with t=d), so this room type
 * was missing from the test system altogether. Field shapes as in 8.9: t=d,
 * usernames and uids of both sides, and per subscription the name of the
 * *other* person — that is how Rocket.Chat labels direct conversations in the
 * sidebar.
 */
export function buildDirectRoom(input: {
  _id: string;
  /** Own room name; otherwise the two usernames joined (Rocket.Chat's way). */
  name?: string;
  participants: [RoomMember, RoomMember];
  texts: string[];
  now: Date;
}): SeedRoomSet {
  const { _id, participants, texts, now } = input;
  const ordered = [...participants].sort((left, right) => (left.username < right.username ? -1 : 1));
  // `name` is UNIQUE in rocketchat_room. The name built from the usernames is
  // the same for every run, so two concurrent runs collide on insert — that is
  // why the caller may pass its own.
  const name = input.name ?? ordered.map((entry) => entry.username).join("");
  const messages = buildMessages(_id, ordered, texts, now);
  const stats = messageStats();
  for (const message of messages) stats.add(message);

  const room = buildRoomDoc({
    room: { _id, name, t: "d", ts: now },
    owner: ordered[0] as RoomMember,
    stats: stats.finish(),
    members: ordered.length,
    usernames: ordered.map((entry) => entry.username),
    uids: ordered.map((entry) => entry._id),
    updatedAt: now,
  });

  const subscriptions = ordered.map((user) => {
    const other = ordered.find((entry) => entry._id !== user._id) as RoomMember;
    return buildSubscriptionDoc({
      subscription: { _id: `${_id}-sub-${user.username}`, rid: _id, t: "d", name: other.username },
      room: { _id, name: other.username, fname: other.name },
      user,
      now,
    });
  });

  return { room, subscriptions, messages };
}

/**
 * Channel a test person created itself: it is the owner (`u`), a member
 * (`usernames`/`uids`) and carries the owner role in the subscription. Without
 * this room there was not a single room in the test system that belonged to a
 * test person.
 */
export function buildOwnedChannel(input: {
  _id: string;
  name: string;
  owner: RoomMember;
  texts: string[];
  now: Date;
}): SeedRoomSet {
  const { _id, name, owner, texts, now } = input;
  const messages = buildMessages(_id, [owner], texts, now);
  const stats = messageStats();
  for (const message of messages) stats.add(message);

  const room = buildRoomDoc({
    room: { _id, name, t: "c", ts: now },
    owner,
    stats: stats.finish(),
    members: 1,
    usernames: [owner.username],
    uids: [owner._id],
    updatedAt: now,
  });

  const subscriptions = [
    buildSubscriptionDoc({
      subscription: { _id: `${_id}-sub-${owner.username}`, rid: _id, t: "c", name, roles: ["owner"] },
      room: { _id, name, fname: name },
      user: owner,
      now,
    }),
  ];

  return { room, subscriptions, messages };
}

/**
 * Room for the access-protection test: the private room with the most
 * messages. Public channels are no good for that, because in Rocket.Chat every
 * logged-in account may enter public channels. On a tie the smaller _id wins,
 * so the seed stays repeatable.
 */
export function accessRoom(rooms: RoomLike[], countMessages: (roomId: string) => number): RoomLike | undefined {
  const privateRooms = rooms.filter((room) => room.t === "p");
  if (privateRooms.length === 0) return undefined;

  return privateRooms.reduce((best, room) => {
    const bestCount = countMessages(best._id);
    const count = countMessages(room._id);
    if (count > bestCount) return room;
    if (count === bestCount && room._id < best._id) return room;
    return best;
  });
}

/** Absolute address anywhere in a text (also mid-sentence). */
const ABSOLUTE_URL = /(?:https?:)?\/\/[^\s)\]"'<>]+/gi;

/** Replaces absolute addresses in running text so none of them stays clickable. */
export function scrubUrls(text: string): string {
  return text.replace(ABSOLUTE_URL, "[removed]");
}

/** Clean one string: a standalone address is dropped, otherwise an in-sentence replacement. */
function sanitizeString(text: string): string | undefined {
  if (/^(https?:)?\/\//i.test(text.trim())) return undefined;
  return scrubUrls(text);
}

/**
 * Removes every absolute reference address from an attachment — as a whole
 * value, as a list entry and mid-text. The dump carries external URLs in
 * 22,509 attachments, 5,012 of them to the production instance and others to
 * gravatar, bitbucket and Asana. Title, description and type stay, so
 * attachments remain recognisable.
 *
 * Relative paths (/file-upload/…) stay: they point at the instance itself but
 * lead nowhere here, because the dump does not contain the files.
 */
export function sanitizeAttachment(value: unknown): unknown {
  // A date is no attachment: Object.entries() on it is empty, and a timestamp
  // would become an empty sub-document (measured: 4,713 attachments).
  if (value instanceof Date) return value;
  if (Array.isArray(value)) {
    return value.map(sanitizeAttachment).filter((entry) => entry !== undefined);
  }
  if (typeof value === "string") return sanitizeString(value);
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      // Embedded HTML (audio_html, video_html) carries addresses of its own.
      if (/_html$/i.test(key)) continue;
      if (typeof entry === "string") {
        const cleaned = sanitizeString(entry);
        if (cleaned !== undefined) result[key] = cleaned;
        continue;
      }
      const cleaned = sanitizeAttachment(entry);
      if (cleaned !== undefined) result[key] = cleaned;
    }
    return result;
  }
  return value;
}

/** Target of a markdown image; the client fetches it on its own. */
const MARKDOWN_IMAGE_TARGET = /(!\[[^\]]*\]\()(?:https?:)?\/\/[^)]*(\))/g;

/**
 * Cleans a message for the test database. Removed are all fields that carry
 * nothing but references (link preview, file reference) and the rendered
 * markdown structure `md` — it holds the link targets of the text and would
 * render clickable addresses in the client.
 *
 * Plus the fields 8.9 itself draws as image or link: `avatar` (image at the
 * message, measured 4,613 times), `mentions[].banners` (notice with a link)
 * and addresses in `channels[].description` (channel card). In the text only
 * the target of a markdown image is dropped — the browser fetches images by
 * itself. Ordinary references in the text stay: they fetch nothing, and the
 * text is what the search is about.
 */
export function sanitizeMessage<T extends Record<string, unknown>>(message: T): T {
  const result: Record<string, unknown> = { ...message };
  delete result.urls;
  delete result._importFile;
  delete result.md;
  if (typeof result.avatar === "string" && sanitizeString(result.avatar) === undefined) {
    delete result.avatar;
  }
  if (Array.isArray(result.mentions)) {
    result.mentions = result.mentions.map((mention) => {
      if (!mention || typeof mention !== "object") return mention;
      const cleaned: Record<string, unknown> = { ...(mention as Record<string, unknown>) };
      delete cleaned.banners;
      return cleaned;
    });
  }
  if (Array.isArray(result.channels)) {
    result.channels = sanitizeAttachment(result.channels);
  }
  if (typeof result.msg === "string") {
    result.msg = result.msg.replace(MARKDOWN_IMAGE_TARGET, "$1$2");
  }
  if (Array.isArray(result.attachments)) {
    result.attachments = sanitizeAttachment(result.attachments);
  }
  return result as T;
}

/**
 * The seed creates databases and empties them with --force. It may touch a test
 * database only: the measurement database `rocketchat` from phase 0 lives on
 * the same MongoDB and is only seven characters away. The host lock alone is
 * not enough, because it does not see the database name.
 */
export function assertTestDatabase(name: string): string {
  if (!/^[A-Za-z0-9_-]+_test$/.test(name)) {
    throw new Error(
      `Database "${name}" is not a test database. The seed writes and empties only databases ending in _test; the measurement database rocketchat from phase 0 stays untouched.`,
    );
  }
  return name;
}

/**
 * Hosts of a MongoDB connection string that do not point at this machine. The
 * seed creates databases and empties them with --force; it must never run
 * against production data (PROJECT_RULES 1000, global constraints). Every seed
 * of the string is checked, otherwise "mongodb://localhost,prod.example.com"
 * would be enough.
 */
export function remoteMongoHosts(url: string): string[] {
  const authority = url.replace(/^mongodb(\+srv)?:\/\//, "").split("/")[0] ?? "";
  const local = ["localhost", "127.0.0.1", "::1", "mongo"];

  return authority
    .split(",")
    .map((seed) => {
      // Addresses in square brackets (IPv6, also IPv4-in-IPv6) are not in
      // hostname:port form; they are checked as a whole, not split.
      const bracketed = seed.match(/^\[([^\]]+)\]/);
      const withoutCredentials = seed.replace(/^[^@]*@/, "");
      if (bracketed) {
        // [::1] is the loopback, so is [::ffff:127.0.0.1]; anything else counts as foreign.
        const inner = bracketed[1] ?? "";
        const mapped = inner.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
        return local.includes(inner) || (mapped && local.includes(mapped[1] ?? "")) ? "" : inner || "unknown";
      }
      return withoutCredentials.split(":")[0] ?? "";
    })
    .filter((host) => host.length > 0 && !local.includes(host));
}

export interface HistoryRoomOptions {
  /** Upper bound on messages: more only burdens the browser during the test. */
  maxMessages?: number;
  /** Lower bound, so the history has something to show at all. */
  minMessages?: number;
}

/**
 * Room for the history check: a public channel with history, but small enough
 * that the browser renders it reliably. Measured in the container: 46,383
 * messages break the session, 3,896 take over two minutes, a channel with a few
 * hundred messages is there in seconds. Without a fitting candidate the
 * smallest channel wins, so the test gets something to see.
 */
export function historyRoom(
  rooms: RoomLike[],
  countMessages: (roomId: string) => number,
  options: HistoryRoomOptions = {},
): RoomLike | undefined {
  const maxMessages = options.maxMessages ?? 400;
  const minMessages = options.minMessages ?? 50;
  const publicRooms = rooms.filter((room) => room.t === "c");
  if (publicRooms.length === 0) return undefined;

  const fitting = publicRooms.filter((room) => {
    const count = countMessages(room._id);
    return count >= minMessages && count <= maxMessages;
  });
  const candidates = fitting.length > 0 ? fitting : publicRooms;

  return candidates.reduce((best, room) => {
    const bestCount = countMessages(best._id);
    const count = countMessages(room._id);
    if (fitting.length > 0) {
      if (count > bestCount) return room;
      if (count === bestCount && room._id < best._id) return room;
      return best;
    }
    if (count < bestCount) return room;
    if (count === bestCount && room._id < best._id) return room;
    return best;
  });
}

export interface ManifestRoom {
  _id: string;
  name: string;
  t: string;
  msgs: number;
  /**
   * True when the room does not come from the dump but was created by the seed.
   * Its messages are synthetic test data.
   */
  synthetic?: boolean;
}

export interface Manifest {
  /** Rises when the contract changes; an old manifest is then rejected. */
  version: number;
  generatedAt: string;
  uiUrl: string;
  accounts: {
    admin: { username: string; password: string };
    full: { username: string; password: string };
    limited: { username: string; password: string };
    /**
     * Account without a single membership. Optional, because manifests from
     * runs before that account existed do not know it: the test then skips
     * itself by name instead of forcing a reseed. That is why the field does
     * not raise the contract version.
     */
    ohneRaum?: { username: string; password: string };
  };
  counts: { rooms: number; subscriptions: number; messages: number };
  accessRoom: ManifestRoom;
  historyRoom: ManifestRoom;
  limitedRoom: ManifestRoom;
  /** Direct conversation between both test persons — not contained in the dump. */
  dmRoom: ManifestRoom;
  /** Channel the full-access test person created itself. */
  ownRoom: ManifestRoom;
  /** Message in the history room without replies — for the ordinary permalink. */
  historyMessageId: string;
  /** Ordinary message in the access room — proves it can be opened. */
  accessMessageId: string;
  /** Ordinary message in the small private room — for the group's permalink. */
  privateMessageId: string;
  /** Starting message of a thread in the history room — leads into the thread view. */
  threadMessageId: string;
  /** All messages of the direct conversation; the room is small enough for one look. */
  dmMessageIds: string[];
  /** Newest message in the own channel — for the permalink. */
  ownMessageId: string;
}

export interface ManifestInput {
  generatedAt: Date;
  uiUrl: string;
  accounts: Manifest["accounts"];
  counts: Manifest["counts"];
  accessRoom: ManifestRoom;
  historyRoom: ManifestRoom;
  limitedRoom: ManifestRoom;
  dmRoom: ManifestRoom;
  ownRoom: ManifestRoom;
  historyMessageId: string;
  accessMessageId: string;
  privateMessageId: string;
  threadMessageId: string;
  dmMessageIds: string[];
  ownMessageId: string;
}

/**
 * Contract between seed and Playwright tests. Lands gitignored outside the
 * repository and names identifiers only, no message texts.
 */
export function buildManifest(input: ManifestInput): Manifest {
  return {
    version: MANIFEST_VERSION,
    generatedAt: input.generatedAt.toISOString(),
    uiUrl: input.uiUrl,
    accounts: input.accounts,
    counts: input.counts,
    accessRoom: input.accessRoom,
    historyRoom: input.historyRoom,
    limitedRoom: input.limitedRoom,
    dmRoom: input.dmRoom,
    ownRoom: input.ownRoom,
    historyMessageId: input.historyMessageId,
    accessMessageId: input.accessMessageId,
    privateMessageId: input.privateMessageId,
    threadMessageId: input.threadMessageId,
    dmMessageIds: input.dmMessageIds,
    ownMessageId: input.ownMessageId,
  };
}
