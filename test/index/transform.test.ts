// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { ROOM_DESCRIPTION_LIMIT, toIndexDoc } from "../../src/index/transform.ts";
import type { RcMessage, RcRoom } from "../../src/index/transform.ts";

const room: RcRoom = { _id: "R1", t: "c", name: "accounting" };

function message(overrides: Partial<RcMessage> = {}): RcMessage {
  return {
    _id: "M1",
    rid: "R1",
    msg: "The invoice is paid",
    ts: new Date("2026-11-20T10:00:00Z"),
    u: { _id: "U1", username: "ms1", name: "Maurice" },
    ...overrides,
  };
}

describe("toIndexDoc", () => {
  it("takes over a visible message completely", () => {
    const doc = toIndexDoc(message(), room);
    expect(doc).not.toBeNull();
    expect(doc).toMatchObject({
      id: "M1",
      rid: "R1",
      u_id: "U1",
      u_username: "ms1",
      room_name: "accounting",
      room_type: "c",
      msg: "The invoice is paid",
      has_file: false,
      is_thread_reply: false,
    });
    expect(doc?.ts).toEqual(new Date("2026-11-20T10:00:00Z"));
  });

  it("discards system messages (field t set)", () => {
    expect(toIndexDoc(message({ t: "uj" }), room)).toBeNull();
  });

  it("discards edit states (_hidden true)", () => {
    expect(toIndexDoc(message({ _hidden: true }), room)).toBeNull();
  });

  it("discards messages from encrypted rooms", () => {
    expect(toIndexDoc(message(), { _id: "R1", t: "p", encrypted: true })).toBeNull();
  });

  it("discards omnichannel rooms", () => {
    expect(toIndexDoc(message(), { _id: "R1", t: "l", name: "livechat" })).toBeNull();
  });

  it("discards direct messages when the type is not allowed", () => {
    expect(toIndexDoc(message(), { _id: "R1", t: "d" }, { roomTypes: ["c", "p"] })).toBeNull();
  });

  it("accepts direct messages because the plan allows them by default", () => {
    expect(toIndexDoc(message(), { _id: "R1", t: "d" })?.room_type).toBe("d");
  });

  it("discards messages whose room is not known (fail-closed)", () => {
    // Otherwise a message from a direct or omnichannel room would get through
    // if the room is missing during the import.
    expect(toIndexDoc(message(), undefined)).toBeNull();
  });

  it("takes over title and filename for a message without text", () => {
    const doc = toIndexDoc(
      message({
        msg: "",
        file: { _id: "F1", name: "20210906115156510.pdf", type: "application/pdf" },
        attachments: [{ title: "Invoice October", title_link: "/file-upload/F1/x.pdf" }],
      }),
      room,
    );
    expect(doc?.file_names).toBe("20210906115156510.pdf Invoice October");
    expect(doc?.has_file).toBe(true);
  });

  it("keeps an attachment with a title but without a link", () => {
    // Plan section 5 requires titles even when no title_link is set; otherwise
    // the planned has:file filter loses such messages.
    const doc = toIndexDoc(message({ msg: "", attachments: [{ title: "Title only" }] }), room);
    expect(doc?.file_names).toBe("Title only");
    expect(doc?.has_file).toBe(true);
  });

  it("takes the description of an attachment as searchable text", () => {
    const doc = toIndexDoc(
      message({ msg: "see attachment", attachments: [{ description: "Account statement September" }] }),
      room,
    );
    expect(doc?.att_text).toBe("Account statement September");
  });

  it("keeps a message with 5,000 characters completely", () => {
    const long = "a".repeat(5000);
    expect(toIndexDoc(message({ msg: long }), room)?.msg).toHaveLength(5000);
  });

  it("puts the text of a quoted message into att_text", () => {
    const doc = toIndexDoc(
      message({
        msg: "see above",
        attachments: [{ text: "The contract was signed on 1 October" }],
      }),
      room,
    );
    expect(doc?.att_text).toBe("The contract was signed on 1 October");
  });

  it("marks thread replies", () => {
    expect(toIndexDoc(message({ tmid: "M0" }), room)?.is_thread_reply).toBe(true);
  });

  it("takes over the edit time as edited_at", () => {
    const edited = new Date("2026-11-21T08:00:00Z");
    expect(toIndexDoc(message({ editedAt: edited }), room)?.edited_at).toEqual(edited);
  });

  it("discards messages without a room reference", () => {
    expect(toIndexDoc(message({ rid: undefined }), room)).toBeNull();
  });

  it("indexes attachment texts only when the setting allows it", () => {
    // Plan section 9: attachments can be switched off. has_file stays true,
    // otherwise an attachment message disappears for the has:file filter even
    // though it carries an attachment.
    const withAttachment = message({
      msg: "see attachment",
      file: { _id: "F1", name: "account.pdf", type: "application/pdf" },
      attachments: [{ title: "Account statement", text: "Balance from September" }],
    });
    const doc = toIndexDoc(withAttachment, room, { roomTypes: ["c", "p", "d"], includeAttachments: false });
    expect(doc?.att_text).toBeUndefined();
    expect(doc?.file_names).toBeUndefined();
    expect(doc?.has_file).toBe(true);
    expect(doc?.msg).toBe("see attachment");
  });

  it("takes over the room's topic and description (K-047)", () => {
    const doc = toIndexDoc(message(), {
      ...room,
      topic: "Invoice review Q4",
      description: "Everything about invoices and receipts",
    });
    expect(doc?.room_topic).toBe("Invoice review Q4");
    expect(doc?.room_description).toBe("Everything about invoices and receipts");
  });

  it("omits topic and description when the room has none", () => {
    // Without this case every document of the corpus would carry an empty
    // field, and searching an empty analyzer field would be load without a
    // result.
    const doc = toIndexDoc(message(), room);
    expect(doc).not.toBeNull();
    expect("room_topic" in (doc ?? {})).toBe(false);
    expect("room_description" in (doc ?? {})).toBe(false);
  });

  it("treats pure whitespace like a missing topic", () => {
    const doc = toIndexDoc(message(), { ...room, topic: "   ", description: "\n" });
    expect("room_topic" in (doc ?? {})).toBe(false);
    expect("room_description" in (doc ?? {})).toBe(false);
  });

  it("shortens a long room description to the cap (K-047)", () => {
    // The description is free text and sits on EVERY document of the room;
    // without a cap the index grows with the text times the message count.
    const long = "x".repeat(ROOM_DESCRIPTION_LIMIT + 400);
    const doc = toIndexDoc(message(), { ...room, description: long });
    expect(doc?.room_description).toHaveLength(ROOM_DESCRIPTION_LIMIT);
    expect(doc?.room_description).toBe("x".repeat(ROOM_DESCRIPTION_LIMIT));
  });

  it("leaves a topic in full length", () => {
    const topic = "Circular on the campaign control and the annual closing 2026";
    expect(toIndexDoc(message(), { ...room, topic })?.room_topic).toBe(topic);
  });

  it("does not cut a surrogate pair at the cap", () => {
    // An emoji on the boundary would yield a lone high surrogate and thus a
    // replacement character in the index.
    const description = `${"x".repeat(ROOM_DESCRIPTION_LIMIT - 1)}😀 and more`;
    const doc = toIndexDoc(message(), { ...room, description });
    expect(doc?.room_description).toHaveLength(ROOM_DESCRIPTION_LIMIT - 1);
    expect(doc?.room_description?.endsWith("\uD83D")).toBe(false);
  });
});

describe("Mentions and links in the index (K-059)", () => {
  it("takes usernames and ids from the mentions field", () => {
    const doc = toIndexDoc(
      message({
        msg: "Please check",
        mentions: [
          { _id: "U2", username: "tom", name: "Tom Test" },
          { _id: "U3", username: "pia" },
        ],
      }),
      room,
    );
    // Only the username, never the display name: the latter changes, the
    // username does not (card K-059).
    expect(doc?.mention_usernames).toEqual(["tom", "pia"]);
    expect(doc?.mention_ids).toEqual(["U2", "U3"]);
  });

  it("accepts a mention that does not appear in the text", () => {
    // Rocket.Chat puts mentions into the field without "@tom" appearing in the
    // text; exactly this case is the difference to the text search.
    const doc = toIndexDoc(message({ msg: "Please check", mentions: [{ _id: "U2", username: "tom" }] }), room);
    expect(doc?.msg).not.toContain("@tom");
    expect(doc?.mention_usernames).toEqual(["tom"]);
  });

  it("drops mentions without a username and removes duplicates", () => {
    const doc = toIndexDoc(
      message({
        mentions: [
          { _id: "U2", username: "tom" },
          { _id: "U2", username: "tom" },
          { _id: "U4" },
          { username: "  " },
        ],
      }),
      room,
    );
    expect(doc?.mention_usernames).toEqual(["tom"]);
    // The id stands on its own: a mention without a username still names a
    // person, and both lists are never read as pairs.
    expect(doc?.mention_ids).toEqual(["U2", "U4"]);
  });

  it("writes usernames in lowercase so that the search matches them (C1 of the cold review)", () => {
    // The field is a keyword, the query side writes lowercase. Without this
    // step `mentions:Kevin` would not find its own mention — on the test corpus
    // 18 of 61 accounts carry capitals in the username.
    const doc = toIndexDoc(message({ mentions: [{ _id: "U5", username: " Kevin " }] }), room);
    expect(doc?.mention_usernames).toEqual(["kevin"]);
    // The id stays unchanged: it is not a spelling.
    expect(doc?.mention_ids).toEqual(["U5"]);
  });

  it("omits both fields when the message mentions nobody", () => {
    const doc = toIndexDoc(message(), room);
    expect(doc).not.toBeNull();
    expect("mention_usernames" in (doc ?? {})).toBe(false);
    expect("mention_ids" in (doc ?? {})).toBe(false);
  });

  it("recognizes an address with https, http or www as a link", () => {
    for (const text of [
      "see https://example.org/report",
      "old: http://example.org",
      "new: www.example.org",
      "caps: WWW.Example.org",
    ]) {
      expect(toIndexDoc(message({ msg: text }), room)?.has_link, text).toBe(true);
    }
  });

  it("does not count a bare domain as a link", () => {
    // Deliberately narrow: otherwise every abbreviation would become a link
    // (card K-059).
    for (const text of ["example.org", "The file report.pdf lies there", "1.2.3.4"]) {
      expect(toIndexDoc(message({ msg: text }), room)?.has_link, text).toBe(false);
    }
  });

  it("counts an address inside a code block too", () => {
    // Limit of the detection: we do not resolve markdown structure, so a link
    // inside code counts. The report says so.
    const doc = toIndexDoc(message({ msg: "Example:\n```\ncurl https://example.org/api\n```" }), room);
    expect(doc?.has_link).toBe(true);
  });

  it("sets has_link to false also for a message without text", () => {
    const doc = toIndexDoc(message({ msg: undefined, file: { _id: "F1", name: "account.pdf" } }), room);
    expect(doc?.has_link).toBe(false);
    expect(doc?.has_file).toBe(true);
  });

  it("checks only the message text, not the description of an attachment", () => {
    // Limit: has:link means the message. A preview description with an address
    // does not turn a link-less message into a link.
    const doc = toIndexDoc(
      message({ msg: "see attachment", attachments: [{ description: "Report at https://example.org" }] }),
      room,
    );
    expect(doc?.has_link).toBe(false);
  });

  it("does not make attachment and link mutually exclusive", () => {
    const doc = toIndexDoc(
      message({ msg: "Minutes: https://example.org/minutes", file: { _id: "F1", name: "minutes.pdf" } }),
      room,
    );
    expect(doc?.has_link).toBe(true);
    expect(doc?.has_file).toBe(true);
  });
});

describe("File id of the message (K-090)", () => {
  it("takes the id of the uploaded file as file_id", () => {
    // Without an id no image address can be built: Rocket.Chat puts it only
    // into the path (/file-upload/<id>/<name>), not into a field of its own.
    const doc = toIndexDoc(message({ file: { _id: "F1", name: "photo.png", type: "image/png" } }), room);
    expect(doc?.file_id).toBe("F1");
  });

  it("omits file_id when the message carries no file", () => {
    expect(toIndexDoc(message(), room)?.file_id).toBeUndefined();
  });

  it("omits file_id on an empty id", () => {
    // An empty value would be a keyword without content; the interface would
    // build an address without a file from it.
    const doc = toIndexDoc(message({ file: { name: "photo.png" } }), room);
    expect(doc?.file_id).toBeUndefined();
  });

  it("omits file_id when the attachments are not indexed", () => {
    // The same condition as for file_names and file_type: an id without type
    // and name would never be usable in the index.
    const doc = toIndexDoc(message({ file: { _id: "F1", name: "photo.png", type: "image/png" } }), room, {
      roomTypes: ["c", "p", "d"],
      includeAttachments: false,
    });
    expect(doc?.file_id).toBeUndefined();
    expect(doc?.file_type).toBeUndefined();
  });
});
