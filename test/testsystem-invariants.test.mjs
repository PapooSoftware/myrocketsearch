// SPDX-License-Identifier: AGPL-3.0-only

// Invariants of the test-system data without third-party packages, meant for
// `node --test` (npm run test:native). What is checked is the pure logic from
// lib/testsystem/seed.ts: the document shapes Rocket.Chat 8.9 needs for
// displaying, the password preprocessing and the selection of the test accounts.
//
// The shapes do not come from the docs but from a running Rocket.Chat 8.9.0
// (own/reports/compat/8.9.md). Whoever changes something here checks it there.

import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";

// The loop's pre-check runs in a sandbox without node_modules and with the
// system's Node — Node 18 may stand there, which cannot load TypeScript modules.
// The checks hang on lib/testsystem/seed.ts; without that capability they skip
// themselves with a named reason instead of turning red. On the development
// machine (Node 24) they always run.
let seedModule;
let skipReason = false;
try {
  seedModule = await import("../lib/testsystem/seed.ts");
} catch (error) {
  skipReason = `runtime cannot load TypeScript modules (${String(error).slice(0, 80)})`;
}

// The same caution for the setup: the comparison with loaderScript needs
// src/setup/apply.ts, which an old Node cannot load.
let applyModule;
let applySkipReason = false;
try {
  applyModule = await import("../src/setup/apply.ts");
} catch (error) {
  applySkipReason = `runtime cannot load TypeScript modules (${String(error).slice(0, 80)})`;
}

// The test system itself (seed, specifications, docs) lies under own/ and is not
// part of a release archive (.gitattributes: `own export-ignore`). The checks
// that read it skip there with a named reason; in the repository they always run.
const skipWithoutOwn = existsSync(new URL("../own/scripts/seed-testsystem.ts", import.meta.url))
  ? false
  : "own/ missing (release archive) — the test system is not part of it";

const {
  accessRoom,
  assertTestDatabase,
  buildDirectRoom,
  buildManifest,
  buildNoRoomUser,
  buildOwnedChannel,
  buildRoomDoc,
  buildSubscriptionDoc,
  buildUserDoc,
  NO_ROOM_USER_ID,
  NO_ROOM_USERNAME,
  historyRoom,
  messageStats,
  passwordDigest,
  remoteMongoHosts,
  sanitizeAttachment,
  sanitizeMessage,
  testEmail,
} = seedModule ?? {};

/** Like test(), but skips cleanly when the module could not be loaded. */
const seedTest = (name, fn) => test(name, { skip: skipReason }, fn);

const day = new Date("2026-11-29T12:00:00.000Z");

seedTest("the password is pre-compressed with SHA-256 before hashing", () => {
  // Rocket.Chat stores bcrypt(sha256(password)) — with bcrypt(password) the
  // login answers 401. The value is Meteor's way, verifiable:
  // sha256("abc") is a known test value.
  assert.equal(passwordDigest("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(passwordDigest("abc").length, 64);
  assert.notEqual(passwordDigest("abc"), passwordDigest("abd"));
});

seedTest("test addresses lie on a non-routable domain", () => {
  assert.equal(testEmail("mrs-admin"), "mrs-admin@mrs.invalid");
  assert.match(testEmail("mrs-admin"), /\.invalid$/);
});

seedTest("the user document carries exactly what Rocket.Chat 8.9 reads", () => {
  const doc = buildUserDoc({
    _id: "abc123",
    username: "mrs-test-viel",
    name: "Test person full access",
    createdAt: day,
    passwordHash: "$2b$10$example",
  });
  assert.equal(doc._id, "abc123");
  assert.equal(doc.username, "mrs-test-viel");
  assert.equal(doc.name, "Test person full access");
  assert.equal(doc.type, "user");
  assert.equal(doc.active, true);
  assert.equal(doc.status, "offline");
  assert.equal(doc.createdAt, day);
  assert.equal(doc._updatedAt, day);
  // Unconfirmed .invalid address: a confirmed address triggers two-factor by
  // e-mail automatically in 8.9 (login answers "totp-required").
  assert.deepEqual(doc.emails, [{ address: "mrs-test-viel@mrs.invalid", verified: false }]);
  assert.deepEqual(doc.services, { password: { bcrypt: "$2b$10$example" } });
  assert.deepEqual(doc.roles, ["user"]);
  // No cleartext password, no real address in the document.
  assert.equal(JSON.stringify(doc).includes("example\"},"), false);
  assert.doesNotMatch(JSON.stringify(doc.emails), /@(?!mrs\.invalid)/);
});

seedTest("the admin account gets the administrator role", () => {
  const doc = buildUserDoc({ _id: "x", username: "mrs-admin", name: "Admin", createdAt: day, passwordHash: "h", roles: ["admin", "user"] });
  assert.deepEqual(doc.roles, ["admin", "user"]);
});

seedTest("the room document contains the fields without which Rocket.Chat does not show the room", () => {
  const stats = messageStats();
  stats.add({ _id: "m1", ts: new Date("2026-11-29T10:00:00.000Z") });
  stats.add({ _id: "m2", ts: new Date("2026-11-29T11:00:00.000Z") });
  stats.add({ _id: "m3", ts: new Date("2026-11-29T10:30:00.000Z") });

  const doc = buildRoomDoc({
    room: { _id: "r1", name: "example-room", t: "p", ts: day },
    owner: { _id: "abc123", username: "mrs-test-viel", name: "Test person full access" },
    stats: stats.finish(),
    members: 2,
    updatedAt: day,
  });

  assert.equal(doc._id, "r1");
  assert.equal(doc.name, "example-room");
  // fname is not missing in the extract but is secured anyway.
  assert.equal(doc.fname, "example-room");
  assert.equal(doc.t, "p");
  assert.equal(doc.msgs, 3);
  assert.equal(doc.usersCount, 2);
  assert.equal(doc.ro, false);
  assert.equal(doc.default, false);
  assert.equal(doc.sysMes, true);
  assert.equal(doc.u.username, "mrs-test-viel");
  // lm is the time of the last message; the room list sorts by it.
  assert.equal(doc.lm.toISOString(), "2026-11-29T11:00:00.000Z");
  assert.equal(doc.lastMessage._id, "m2");
});

seedTest("a room without messages keeps its creation time as lm", () => {  const doc = buildRoomDoc({
    room: { _id: "r2", name: "empty", fname: "Empty room", t: "c", ts: day },
    owner: { _id: "abc123", username: "mrs-test-viel", name: "Test person" },
    stats: messageStats().finish(),
    members: 1,
    updatedAt: day,
  });
  assert.equal(doc.msgs, 0);
  assert.equal(doc.lm, day);
  assert.equal(doc.lastMessage, undefined);
  assert.equal(doc.fname, "Empty room");
});

seedTest("a subscription carries counters and role, or the room list shows nonsense", () => {
  const doc = buildSubscriptionDoc({
    subscription: { _id: "s1", rid: "r1", t: "p", name: "example-room", ls: day, roles: ["owner"] },
    room: { _id: "r1", name: "example-room", fname: "example-room" },
    user: { _id: "abc123", username: "mrs-test-viel", name: "Test person" },
    now: day,
  });
  assert.equal(doc._id, "s1");
  assert.equal(doc.rid, "r1");
  assert.equal(doc.t, "p");
  assert.equal(doc.open, true);
  assert.equal(doc.alert, false);
  assert.equal(doc.unread, 0);
  assert.equal(doc.userMentions, 0);
  assert.equal(doc.groupMentions, 0);
  assert.deepEqual(doc.u, { _id: "abc123", username: "mrs-test-viel", name: "Test person" });
  assert.deepEqual(doc.roles, ["owner"]);
});

seedTest("the access room is the private room with the most messages", () => {
  const stats = messageStats();
  for (let i = 0; i < 3; i += 1) stats.add({ _id: `a${i}`, ts: day });
  const rooms = [
    { _id: "c1", name: "public", t: "c" },
    { _id: "p1", name: "private-small", t: "p" },
    { _id: "p2", name: "private-large", t: "p" },
  ];
  const pick = accessRoom(rooms, (id) => (id === "p2" ? 5 : id.startsWith("c") ? 99 : 1));
  // Public channels are no good as proof: in Rocket.Chat every logged-in account
  // may enter public channels. The proof needs a private room.
  assert.equal(pick._id, "p2");
  assert.equal(pick.t, "p");

  const tied = accessRoom(
    [
      { _id: "p9", name: "tie-a", t: "p" },
      { _id: "p3", name: "tie-b", t: "p" },
    ],
    () => 4,
  );
  assert.equal(tied._id, "p3", "on a tie the smaller _id decides, so that the seed stays repeatable");
});

seedTest("the access room is missing when the extract has no private room", () => {
  assert.equal(accessRoom([{ _id: "c1", name: "public-only", t: "c" }], () => 1), undefined);
});

seedTest("the manifest names accounts and rooms, but no message texts", () => {
  const manifest = buildManifest({
    generatedAt: day,
    accounts: {
      admin: { username: "mrs-admin", password: "MRS-Testpasswort-2026!" },
      full: { username: "mrs-test-viel", password: "MRS-Testpasswort-2026!" },
      limited: { username: "mrs-test-wenig", password: "MRS-Testpasswort-2026!" },
    },
    counts: { rooms: 226, subscriptions: 1261, messages: 288701 },
    accessRoom: { _id: "p2", name: "private-large", t: "p", msgs: 5 },
    historyRoom: { _id: "c1", name: "public", t: "c", msgs: 99 },
    limitedRoom: { _id: "p1", name: "private-small", t: "p", msgs: 1 },
    dmRoom: { _id: "d1", name: "mrs-test-vielmrs-test-wenig", t: "d", msgs: 3 },
    ownRoom: { _id: "mrs-eigener-kanal", name: "mrs-eigener-kanal", t: "c", msgs: 2 },
    threadMessageId: "tmid1",
    historyMessageId: "plain1",
    accessMessageId: "access1",
    privateMessageId: "private1",
    dmMessageIds: ["dm1", "dm2", "dm3"],
    ownMessageId: "own2",
    uiUrl: "http://localhost:3000",
  });
  assert.equal(manifest.version, 3, "the manifest carries its contract version");
  assert.equal(manifest.accounts.admin.username, "mrs-admin");
  assert.equal(manifest.accessRoom.name, "private-large");
  assert.equal(manifest.counts.messages, 288701);
  assert.equal(manifest.threadMessageId, "tmid1");
  assert.equal(manifest.dmRoom.t, "d");
  assert.deepEqual(manifest.dmMessageIds, ["dm1", "dm2", "dm3"]);
  // The manifest is gitignored but deliberately contains only identifiers, no
  // message texts or real addresses.
  assert.doesNotMatch(JSON.stringify(manifest), /@(?!mrs\.invalid)/);
});

// K-069: the administration is no good as a probe for "does the service count
// only memberships without the option?" — the instance creates system rooms for
// itself at any time (update notice from rocket.cat, incident 04.12.2026 00:54).
seedTest("an account without a room is an ordinary account with a speaking name", () => {
  const doc = buildNoRoomUser({ createdAt: day, passwordHash: "hash" });
  assert.equal(doc.username, NO_ROOM_USERNAME);
  assert.equal(doc.username, "mrs-ohne-raum"); // lang-de
  assert.equal(doc._id, NO_ROOM_USER_ID);
  assert.equal(doc._id.length, 17, "identifiers are strings as in Rocket.Chat");
  assert.deepEqual(doc.roles, ["user"], "the account must not carry admin rights");
  assert.equal(doc.type, "user");
});

seedTest("the manifest carries the account without a room, but stays valid without it", () => {
  const without = buildManifest({
    generatedAt: day,
    accounts: {
      admin: { username: "mrs-admin", password: "MRS-Testpasswort-2026!" },
      full: { username: "mrs-test-viel", password: "MRS-Testpasswort-2026!" },
      limited: { username: "mrs-test-wenig", password: "MRS-Testpasswort-2026!" },
    },
    counts: { rooms: 226, subscriptions: 1261, messages: 288701 },
    accessRoom: { _id: "p2", name: "private-large", t: "p", msgs: 5 },
    historyRoom: { _id: "c1", name: "public", t: "c", msgs: 99 },
    limitedRoom: { _id: "p1", name: "private-small", t: "p", msgs: 1 },
    dmRoom: { _id: "d1", name: "mrs-test-vielmrs-test-wenig", t: "d", msgs: 3 },
    ownRoom: { _id: "mrs-eigener-kanal", name: "mrs-eigener-kanal", t: "c", msgs: 2 },
    threadMessageId: "tmid1",
    historyMessageId: "plain1",
    accessMessageId: "access1",
    privateMessageId: "private1",
    dmMessageIds: ["dm1"],
    ownMessageId: "own2",
    uiUrl: "http://localhost:3000",
  });
  // A manifest from a run before K-069 does not know the account; the test then
  // skips with a name instead of forcing a reseed.
  assert.equal(without.accounts.ohneRaum, undefined);
  assert.equal(without.version, 3, "the optional account does not raise the contract version");

  const withNoRoom = buildManifest({
    generatedAt: day,
    accounts: {
      ...without.accounts,
      ohneRaum: { username: NO_ROOM_USERNAME, password: "MRS-Testpasswort-2026!" },
    },
    counts: without.counts,
    accessRoom: without.accessRoom,
    historyRoom: without.historyRoom,
    limitedRoom: without.limitedRoom,
    dmRoom: without.dmRoom,
    ownRoom: without.ownRoom,
    threadMessageId: without.threadMessageId,
    historyMessageId: without.historyMessageId,
    accessMessageId: without.accessMessageId,
    privateMessageId: without.privateMessageId,
    dmMessageIds: without.dmMessageIds,
    ownMessageId: without.ownMessageId,
    uiUrl: without.uiUrl,
  });
  assert.equal(withNoRoom.accounts.ohneRaum?.username, "mrs-ohne-raum"); // lang-de
  assert.equal(withNoRoom.version, 3);
});

seedTest("room documents carry their members as usernames and uids", () => {
  // Without these fields the client knows no member: a view that checks the
  // membership in the room document then behaves like a stranger. Measured on
  // the test system: all 226 rooms had empty usernames.
  const stats = messageStats();
  const doc = buildRoomDoc({
    room: { _id: "r1", name: "example-room", t: "p", ts: day },
    owner: { _id: "u-admin", username: "mrs-admin", name: "Test administration" },
    stats: stats.finish(),
    members: 2,
    usernames: ["real-one", "mrs-test-viel"],
    uids: ["u-real-one", "mrsTsFull00000001"],
    updatedAt: day,
  });
  assert.deepEqual(doc.usernames, ["real-one", "mrs-test-viel"]);
  assert.deepEqual(doc.uids, ["u-real-one", "mrsTsFull00000001"]);
  assert.equal(doc.usersCount, 2, "usersCount counts the same members");
});

seedTest("a direct room carries both participants and shows each the other's name", () => {
  // The extract contains no direct messages; this room type was missing from the
  // test system entirely. Both sides need a subscription whose name is the
  // *other* person — that is how Rocket.Chat names direct conversations.
  const full = { _id: "u1", username: "mrs-test-viel", name: "Test person full access" };
  const limited = { _id: "u2", username: "mrs-test-wenig", name: "Test person restricted" };
  const set = buildDirectRoom({
    _id: "mrs-dm-1",
    participants: [limited, full],
    texts: ["Hello in the direct conversation", "Reply in the direct conversation"],
    now: day,
  });
  assert.equal(set.room.t, "d");
  assert.deepEqual(set.room.usernames, ["mrs-test-viel", "mrs-test-wenig"], "usernames are sorted and therefore repeatable");
  assert.deepEqual(set.room.uids, ["u1", "u2"]);
  assert.equal(set.room.usersCount, 2);
  assert.equal(set.room.msgs, 2);
  assert.deepEqual(
    set.subscriptions.map((entry) => entry.name),
    ["mrs-test-wenig", "mrs-test-viel"],
  );
  assert.deepEqual(
    set.subscriptions.map((entry) => entry.t),
    ["d", "d"],
  );
  assert.deepEqual(
    set.messages.map((message) => message.u.username),
    ["mrs-test-viel", "mrs-test-wenig"],
    "the messages alternate between the two sides",
  );
});

seedTest("a direct room can carry a name of its own so that no run locks out another", () => {
  // rocketchat_room carries a UNIQUE index on `name`; the automatic name (both
  // usernames next to each other) is therefore the same for EVERY run. Two
  // concurrent runs collide while creating their incident room (K-079).
  const admin = { _id: "u-admin", username: "mrs-admin", name: "Test administration" };
  const bot = { _id: "u-cat", username: "rocket.cat", name: "Rocket.Cat" };
  const first = buildDirectRoom({ _id: "mrs-it-dm-a", name: "mrs-it-dm-a", participants: [admin, bot], texts: ["*Update*"], now: day });
  const second = buildDirectRoom({ _id: "mrs-it-dm-b", name: "mrs-it-dm-b", participants: [admin, bot], texts: ["*Update*"], now: day });
  const withoutName = buildDirectRoom({ _id: "mrs-dm-1", participants: [admin, bot], texts: ["*Update*"], now: day });
  assert.equal(first.room.name, "mrs-it-dm-a", "the name comes from the input");
  assert.equal(first.room.fname, "mrs-it-dm-a", "the display name likewise");
  assert.notEqual(first.room.name, second.room.name, "two runs create rooms with different names");
  // Without a statement it stays with the previous name — the seed and its
  // checks hang on it.
  assert.equal(withoutName.room.name, "mrs-adminrocket.cat", "the default name stays unchanged");
});

seedTest("an own channel belongs to the test person and carries them as a member", () => {
  const full = { _id: "u1", username: "mrs-test-viel", name: "Test person full access" };
  const set = buildOwnedChannel({
    _id: "mrs-eigener-kanal",
    name: "mrs-eigener-kanal",
    owner: full,
    texts: ["First entry", "Second entry"],
    now: day,
  });
  assert.equal(set.room.t, "c");
  assert.equal(set.room.u.username, "mrs-test-viel", "the room belongs to the test person");
  assert.deepEqual(set.room.usernames, ["mrs-test-viel"]);
  assert.equal(set.room.msgs, 2);
  assert.deepEqual(set.subscriptions[0].roles, ["owner"]);
  assert.equal(set.subscriptions[0].t, "c");
});

seedTest("the room carries the preview text of the last message", () => {
  const stats = messageStats();
  stats.add({ _id: "m1", ts: new Date("2026-11-29T10:00:00.000Z"), msg: "older message" });
  stats.add({ _id: "m2", ts: new Date("2026-11-29T11:00:00.000Z"), msg: "newest message" });
  const doc = buildRoomDoc({
    room: { _id: "r1", name: "example-room", t: "c", ts: day },
    owner: { _id: "u1", username: "mrs-test-viel", name: "Test person" },
    stats: stats.finish(),
    members: 1,
    updatedAt: day,
  });
  assert.equal(doc.lastMessage.msg, "newest message");
  assert.equal(doc.lastMessage.rid, "r1");
});

seedTest("the seed refuses foreign databases", () => {  // The seed creates databases and can empty them with --force; production is
  // to be excluded here, not only at write time.
  assert.deepEqual(remoteMongoHosts("mongodb://localhost:27017/?directConnection=true"), []);
  assert.deepEqual(remoteMongoHosts("mongodb://127.0.0.1:27017"), []);
  assert.deepEqual(remoteMongoHosts("mongodb://mongo:27017/rocketchat_test?replicaSet=rs0"), []);
  assert.deepEqual(remoteMongoHosts("mongodb://user:secret@mongo:27017"), []);
  assert.deepEqual(remoteMongoHosts("mongodb://chat.example.org:27017"), ["chat.example.org"]);
  // Mixed list: the driver connects both seeds, so both have to be checked.
  assert.deepEqual(remoteMongoHosts("mongodb://localhost,prod.example.com"), ["prod.example.com"]);
});

seedTest("attachments lose every absolute reference address but not their details", () => {
  // In the extract 22,509 attachments point at foreign hosts, 5,012 of them at
  // the production instance. A room with such attachments would call foreign
  // hosts while rendering; title and kind are kept. Relative paths point at the
  // instance itself and stay.
  const message = sanitizeMessage({
    _id: "m1",
    msg: "Please check https://chat.example.org/channel/general",
    urls: [{ url: "https://example.org" }],
    md: [{ type: "PARAGRAPH", value: [{ type: "LINK", value: { src: { value: "https://example.org" } } }] }],
    _importFile: { permalink: "https://chat.example.org/channel/x", url_private: "https://chat.example.org/f" },
    attachments: [
      {
        title: "Invoice",
        description: "Attachment to the order, receipt see https://bitbucket.org/projekt/beleg",
        image_url: "/file-upload/x/y.png",
        title_link: "https://chat.example.org/file-upload/x/y.png",
        thumb_url: "https://secure.gravatar.com/avatar/abc",
        video_html: "<video src='https://video.example.org/a.mp4'></video>",
        image_size: 4021,
        fields: [{ short: false, title: "Source", value: "https://app.asana.com/0/1/2" }],
        files: [{ name: "invoice.pdf", url: "https://bitbucket.org/x/y.pdf" }],
      },
    ],
  });

  assert.equal(message.msg, "Please check https://chat.example.org/channel/general", "the message text stays untouched");
  assert.equal(message.urls, undefined);
  assert.equal(message.md, undefined, "the markdown structure with link targets is discarded");
  assert.equal(message._importFile, undefined, "the file reference carries addresses of its own");
  const attachment = message.attachments[0];
  assert.equal(attachment.title, "Invoice");
  assert.equal(attachment.image_size, 4021);
  assert.equal(attachment.image_url, "/file-upload/x/y.png", "relative paths stay");
  assert.equal(attachment.title_link, undefined);
  assert.equal(attachment.thumb_url, undefined);
  assert.equal(attachment.video_html, undefined);
  assert.ok(!attachment.description.includes("https://"), "an address in the running text is replaced");
  assert.ok(attachment.description.startsWith("Attachment to the order"), "the sentence stays readable");
  assert.equal(attachment.fields[0].value, undefined, "a field that carries only an address disappears");
  assert.deepEqual(attachment.files, [{ name: "invoice.pdf" }]);
  assert.doesNotMatch(JSON.stringify(attachment), /https?:\/\//, "no absolute address in the cleaned attachment");
});

seedTest("attachments keep their timestamps", () => {
  // The extract carries a date in thousands of attachments. A cleanup that
  // treats every object as a collection of fields turns that into an empty
  // subdocument — the timestamp disappears silently.
  const ts = new Date("2026-11-29T10:00:00.000Z");
  const cleaned = sanitizeAttachment({ title: "Invoice", ts, image_size: 4021 });
  assert.ok(cleaned.ts instanceof Date, "the timestamp stays a date");
  assert.equal(cleaned.ts.toISOString(), ts.toISOString());
});

seedTest("attachments in lists lose absolute addresses as well", () => {
  // The discarding sat only in the object branch: a field that carries a list of
  // strings (such as image addresses) kept its absolute references.
  const cleaned = sanitizeAttachment({
    title: "Images",
    images: ["https://evil.example.org/a.png", "/file-upload/b.png", "see receipt https://bitbucket.org/x/y"],
  });
  assert.deepEqual(cleaned.images, ["/file-upload/b.png", "see receipt [removed]"]);
});

seedTest("messages lose image, banner and channel addresses", () => {
  // 8.9 renders these fields itself: `avatar` as an image at the message,
  // `mentions[].banners` as a notice with a link, `channels[].description` as the
  // text of the attached channel card. Measured in the extract: 4,613 avatars,
  // 2,094 banners and 27 message texts with a markdown image pointed at foreign
  // hosts.
  const message = sanitizeMessage({
    _id: "m1",
    msg: "See ![Diagram](https://evil.example.org/image.png) and [Link](https://chat.example.org/channel/x)",
    avatar: "https://secure.gravatar.com/avatar/abc",
    mentions: [
      { _id: "u1", username: "real", banners: { alert: { link: "https://forums.rocket.chat/t/x" } } },
    ],
    channels: [{ _id: "c1", name: "channel", description: "See https://bitbucket.org/x/y" }],
  });

  assert.equal(message.avatar, undefined, "an absolute avatar image is not taken over");
  assert.ok(!message.msg.includes("evil.example.org"), "the target of the image is removed because the client loads it itself");
  assert.ok(message.msg.includes("![Diagram]"), "the description of the image stays readable");
  assert.ok(
    message.msg.includes("chat.example.org/channel/x"),
    "an ordinary link stays: it fetches nothing by itself",
  );
  assert.equal(message.mentions[0].banners, undefined, "notice banners carry addresses of their own");
  assert.equal(message.mentions[0].username, "real", "the statement about the person stays");
  assert.ok(!message.channels[0].description.includes("https://"), "the channel card carries no address any more");
});

seedTest("relative avatar and file paths stay", () => {
  // The extract also contains relative paths (own instance). They point inwards
  // and are meant to be preserved — otherwise every room would lose its image.
  const message = sanitizeMessage({ _id: "m1", msg: "Text", avatar: "/avatar/x.png" });
  assert.equal(message.avatar, "/avatar/x.png");
});

seedTest("the history room stays under the load limit", () => {
  // A channel with tens of thousands of messages brings the browser to its
  // memory limit in the test; measured on a channel with 46,383 messages, after
  // which the browser session aborted, and on one with 3,896 that took over two
  // minutes. The test should therefore take a small channel but the largest that
  // still lies below.
  const rooms = [
    { _id: "c1", name: "very-large", t: "c" },
    { _id: "c2", name: "medium", t: "c" },
    { _id: "c3", name: "small", t: "c" },
    { _id: "p1", name: "private", t: "p" },
  ];
  const counts = { c1: 46_383, c2: 1_500, c3: 120, p1: 9_000 };
  const picked = historyRoom(rooms, (id) => counts[id]);
  assert.equal(picked._id, "c3", "the largest channel under the limit wins");
  assert.equal(picked.t, "c", "a private room is no good as a history room");
});

seedTest("the history room falls back to the smallest channel", () => {
  // Without a channel between the limits the smallest stays — the check needs
  // some history.
  const rooms = [
    { _id: "c1", name: "very-large", t: "c" },
    { _id: "c3", name: "tiny", t: "c" },
  ];
  const counts = { c1: 46_383, c3: 3 };
  assert.equal(historyRoom(rooms, (id) => counts[id])._id, "c3");
  assert.equal(historyRoom([{ _id: "p1", name: "private-only", t: "p" }], () => 5), undefined);
});

test("the seed never discards the whole database", { skip: skipWithoutOwn }, () => {
  // While cleaning up with --force the database was once discarded completely.
  // That made Rocket.Chat's settings, roles and permissions disappear as well,
  // and every read call answered 403 "User does not have the permissions
  // required for this action" — without a hint at the cause. Only the seeded
  // collections may be emptied.
  const source = readFileSync(new URL("../own/scripts/seed-testsystem.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /dropDatabase/, "the seed must not discard the database");
  for (const collection of ["rocketchat_message", "rocketchat_subscription", "rocketchat_room"]) {
    assert.match(source, new RegExp(`"${collection}"`), `the seed has to empty ${collection}`);
  }
  assert.match(source, /deleteMany\(\{ type: "user" \}\)/, "only human accounts may be removed");
});

test("the manifest command only reads and uses the same selection as the seed", () => {
  // A fresh checkout has no manifest. Whoever wants to rebuild it must not have
  // to reset the test database for that. The command therefore only reads and
  // writes nothing but the file.
  const source = readFileSync(new URL("../scripts/build-manifest.ts", import.meta.url), "utf8");
  assert.doesNotMatch(
    source,
    /deleteMany|dropDatabase|insertOne|insertMany|updateOne|bulkWrite/,
    "the manifest command must not change the database",
  );
  // The same pure selection as the seed, so that both paths produce the same manifest.
  for (const fn of ["accessRoom", "historyRoom", "buildManifest", "assertTestDatabase"]) {
    assert.match(source, new RegExp(fn), `the command has to use ${fn}`);
  }
  // Synthetic rooms of the seed do not count in the first selection.
  assert.match(source, /isSynthetic/, "synthetic rooms have to fall out of the selection");
  // Only the file is written, readable only by the owner.
  assert.match(source, /writeFile\(manifestPath/, "the command does not write the manifest");
  assert.match(source, /mode: 0o600/, "the manifest contains test passwords and has to be 0600");
});

test("the seed writes the same loader call that docs and setup expect", { skip: skipWithoutOwn }, () => {
  // The contradiction that made every reset red arose from three copies of the
  // same string. The seed is the source; setup and docs have to be
  // character-identical, otherwise the initial state drifts apart again. Since
  // K-052 there is no fourth copy in the test any more: the delivery state of
  // the specifications comes from src/setup/apply.ts (own/e2e/support/instance.ts)
  // — the second test here proves that.
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  const seed = read("../own/scripts/seed-testsystem.ts");
  const match = seed.match(/const LOADER_SCRIPT =\s*"((?:[^"\\]|\\.)*)";/);
  assert.ok(match, "the seed defines LOADER_SCRIPT");
  const loader = JSON.parse(`"${match[1]}"`);
  assert.match(loader, /\/rc-search\/static\/loader\.js/, "the loader comes from the project's own path");
  assert.ok(read("../own/reports/testsystem.md").includes(loader), "the docs do not name the loader call character-identically");
  // Third place since K-037: the setup sets the same call, only with the base
  // path as a placeholder. It cannot be compared verbatim here; what is checked
  // is the path and the end, so that the copies do not drift apart.
  const setup = read("../src/setup/apply.ts");
  assert.match(setup, /s\.src='\$\{basePath\}\/static\/loader\.js'/, "the setup loads the same loader path");
  assert.match(setup, /s\.defer=true;document\.head\.appendChild\(s\);/, "the call ends as it does in the seed");
});

test(
  "the browser tests derive the loader call from the setup",
  { skip: applySkipReason || skipWithoutOwn },
  () => {
    // The bridge between seed and tests: the derived call is
    // character-identical — and the specifications use it instead of keeping a
    // copy of their own that would be left behind at the next rebuild.
    const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
    const seed = read("../own/scripts/seed-testsystem.ts");
    const loader = JSON.parse(`"${seed.match(/const LOADER_SCRIPT =\s*"((?:[^"\\]|\\.)*)";/)[1]}"`);
    assert.equal(applyModule.loaderScript("/rc-search"), loader, "the derived call deviates from the seed");
    const spec = read("../own/e2e/support/instance.ts");
    assert.match(spec, /from "\.\.\/\.\.\/\.\.\/src\/setup\/apply\.ts"/, "the delivery state comes from the setup");
    assert.doesNotMatch(
      spec,
      /s\.src='\/rc-search\/static\/loader\.js'/,
      "own/e2e/support/instance.ts keeps no copy of the loader call of its own",
    );
  },
);

seedTest("the seed only writes into a test database", () => {
  // The measurement database rocketchat from phase 0 lies on the same MongoDB and
  // is only seven characters away. A typo in MRS_MONGO_DB would have deleted it
  // with a --force; the check on the host name does not see the database name.
  // Hence a lock of its own here, checked by the seed itself.
  assert.equal(assertTestDatabase("rocketchat_test"), "rocketchat_test");
  assert.equal(assertTestDatabase("mrs_testsystem_test"), "mrs_testsystem_test");
  assert.throws(() => assertTestDatabase("rocketchat"), /not a test database/);
  assert.throws(() => assertTestDatabase("rocketchat_prod_test_backup"), /not a test database/);
  assert.throws(() => assertTestDatabase(""), /not a test database/);
});

seedTest("the host lock also recognizes addresses in square brackets", () => {
  // "[::ffff:203.0.113.5]" previously became an empty host and was therefore let
  // through; IPv4-in-IPv6 is a valid way to a foreign machine.
  assert.deepEqual(remoteMongoHosts("mongodb://[::1]:27017"), []);
  assert.deepEqual(remoteMongoHosts("mongodb://[::ffff:127.0.0.1]:27017"), []);
  assert.deepEqual(remoteMongoHosts("mongodb://[::ffff:203.0.113.5]:27017"), ["::ffff:203.0.113.5"]);
  assert.deepEqual(remoteMongoHosts("mongodb://[2001:db8::1]:27017"), ["2001:db8::1"]);
});

// ---------------------------------------------------------------------------
// K-052: the three settings of the test instance are written only by the anchor
// specification now. On 03.12.2026 the instance stood there without a home page
// anchor after an aborted browser run; the live search found nothing any more
// because eight specifications changed the same three settings and overtook each
// other while restoring them.
// ---------------------------------------------------------------------------

/** The settings that make up the delivery state of the instance. */
const LOCKED_SETTINGS = ["Layout_Home_Body", "Layout_Home_Custom_Block_Visible", "Custom_Script_Logged_In"];

/** The code of a file without comments: what is checked is what runs. */
function codeOf(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

/** Cuts from `start` to the closing bracket of the call. */
function callAt(source, start) {
  let depth = 0;
  for (let i = source.indexOf("(", start); i !== -1 && i < source.length; i += 1) {
    if (source[i] === "(") depth += 1;
    if (source[i] === ")") {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  return source.slice(start);
}

test("only the anchor specification writes the three settings of the instance", { skip: skipWithoutOwn }, () => {
  // A net, not a guarantee: what is checked is the source text, not the effect.
  // Whoever assembles an identifier only at runtime and then writes it through a
  // completely different call gets past it. For everyday work that suffices —
  // the patterns cover everything usual in this tree (setSetting with identifier,
  // constant or alias, api.call/api.probe on settings/, the delivered list
  // DELIVERY_STATE), and a rebuild shows up in review.
  const root = new URL("../own/e2e/", import.meta.url);
  // Recursive: a helper file under support/ is just as much a write path as a
  // specification. A flat look at own/e2e/*.spec.ts would have missed exactly
  // the file that does the cleanup for all files.
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(new URL(`${entry.name}/`, dir));
      else if (entry.name.endsWith(".ts")) files.push(new URL(entry.name, dir));
    }
  };
  walk(root);
  files.sort((a, b) => a.pathname.localeCompare(b.pathname));
  const relative = (url) => url.pathname.replace(root.pathname, "");
  assert.ok(files.length >= 20, `the test files are findable (found: ${files.length})`);

  const writers = new Set();
  const namers = [];
  for (const url of files) {
    const name = relative(url);
    const code = codeOf(readFileSync(url, "utf8"));
    // Through a constant of the file it is the same setting as well:
    // `const HOME_BODY = "Layout_Home_Body"` and then `setSetting(..., HOME_BODY)`.
    const aliases = ["SETTING_ANCHOR", "SETTING_VISIBLE", "SETTING_SCRIPT"];
    for (const id of LOCKED_SETTINGS) {
      if (code.includes(`"${id}"`)) namers.push(`${name}: ${id}`);
      for (const match of code.matchAll(new RegExp(`([A-Za-z_$][\\w$]*)\\s*(?::\\s*string\\s*)?=\\s*"${id}"`, "g"))) {
        aliases.push(match[1]);
      }
      // A write path onto the setting, whether through Rocket.Chat's interface
      // or through the collective call api.probe.
      if (code.includes(`/api/v1/settings/${id}`)) writers.add(name);
    }
    const locked = [...LOCKED_SETTINGS, ...aliases];
    let index = code.indexOf("setSetting(");
    while (index !== -1) {
      const call = callAt(code, index);
      if (locked.some((token) => call.includes(token))) writers.add(name);
      index = code.indexOf("setSetting(", index + 1);
    }
    // Other ways onto the same interface: a literally named settings address or
    // the delivered list DELIVERY_STATE. The generic mechanics in support/api.ts
    // stay allowed — it carries the identifier as a parameter; a call of
    // api.call/api.probe with an assembled address is not seen by this text check.
    const genericWriter = !["anchors.spec.ts", "support/instance.ts", "support/api.ts"].includes(name);
    if (genericWriter && (code.includes('"settings/') || code.includes("DELIVERY_STATE"))) writers.add(name);
  }

  // Writing through an identifier: only the anchor specification. The crash path
  // in instance.ts writes without an identifier (it takes the values from
  // DELIVERY_STATE) and is therefore narrowed down separately below.
  assert.deepEqual(
    [...writers],
    ["anchors.spec.ts"],
    "only own/e2e/anchors.spec.ts may write the three settings through their identifier; all others check the delivery state",
  );
  const restorers = files
    .filter((url) => codeOf(readFileSync(url, "utf8")).includes("restoreDeliveryStateSync("))
    .map(relative);
  assert.deepEqual(
    restorers,
    ["anchors.spec.ts", "support/instance.ts"],
    "the crash path is defined by instance.ts; only own/e2e/anchors.spec.ts may call it",
  );
  // The identifiers are named literally in one place only; everywhere else they
  // come from src/setup/apply.ts, so that two copies do not drift apart.
  assert.deepEqual(
    namers,
    LOCKED_SETTINGS.map((id) => `anchors.spec.ts: ${id}`),
    "the three identifiers stand literally only in own/e2e/anchors.spec.ts",
  );
});

test("the browser run starts the service with both roles (K-104)", { skip: skipWithoutOwn }, () => {
  // Without `agent` in RCSEARCH_ROLES the agent routes answer 404 by design, and
  // the agent specifications ran into their 20 s timeouts instead of naming the
  // missing role. A plain e2e-run.sh has to be green out of the box, so the
  // default carries both roles; the specifications additionally skip with a
  // named reason when a service that is already running lacks the role.
  const source = readFileSync(new URL("../own/scripts/e2e-run.sh", import.meta.url), "utf8");
  assert.match(
    source,
    /RCSEARCH_ROLES="\$\{MRS_E2E_ROLES:-api,agent\}"/,
    "the default of e2e-run.sh has to set both roles",
  );
  for (const name of [
    "agent-view.spec.ts",
    "agent-panel.spec.ts",
    "agent-context.spec.ts",
    "header-icon.spec.ts",
    "trefferzahlen.spec.ts",
    "saved-searches.spec.ts",
  ]) {
    const spec = readFileSync(new URL(`../own/e2e/${name}`, import.meta.url), "utf8");
    assert.match(
      spec,
      /agentRoleSkipReason/,
      `${name} has to name the missing role instead of running into the timeout`,
    );
  }
  // Only the documented case may skip: a missing role (404) names the reason,
  // while an unreachable or unhealthy service throws and fails loudly.
  const probe = readFileSync(new URL("../own/e2e/support/roles.ts", import.meta.url), "utf8");
  assert.match(probe, /status === 404/, "the probe has to recognize the missing role by the 404");
  assert.match(probe, /status === 401\) return undefined/, "a 401 means: the route is registered");
  assert.match(probe, /throw new Error/, "an unhealthy service must not pass as a missing role");
});
