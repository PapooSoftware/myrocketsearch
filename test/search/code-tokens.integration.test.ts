// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: the German search aliases (dateityp:, has:bild) are inputs under test.

/**
 * Code strings against the real node (K-071).
 *
 * The unit test pins WHAT stands in `code_tokens` and HOW the query looks. Here
 * comes the counter-check: the node has to find `<?php` and `</script>` back as
 * a string and still find the bare word `php`. Its own index per run, and only
 * its own is cleaned up (K-054).
 */

import { afterAll, describe, expect, it } from "vitest";
import { MongoClient } from "mongodb";
import type { UserContext } from "../../src/auth/user.ts";
import { codeTokensOf } from "../../src/search/code.ts";
import { performSearch, type SearchClient } from "../../src/search/query.ts";
import { toIndexDoc } from "../../src/index/transform.ts";
import { fileTextFields } from "../../src/index/filetext.ts";
import type { RcMessage, RcRoom } from "../../src/index/transform.ts";
import {
  createTrackedIndex,
  dropIndices,
  mongoUrl,
  openSearchClient,
  openSearchReady,
  uniqueName,
} from "../support/integration.ts";

const client = openSearchClient();
const ready = await openSearchReady(client);
const alias = uniqueName("rcsearch-it-codetokens");
const created: string[] = [];
const config = { pageSize: 25, recencyWeight: 0, recencyHalfLifeDays: 180, defaultSort: "newest" as const };

const room: RcRoom = { _id: "raum-a", t: "c", name: "alpha" };

function user(rooms: string[]): UserContext {
  return { userId: "u-1", username: "mira", roles: ["user"], allowedRoomIds: new Set(rooms) };
}

/**
 * Documents go through `toIndexDoc`: the chain transform → `code_tokens` →
 * analyzer → `term` is what is checked, not a hand-set field.
 */
function indexed(id: string, msg: string, ts = "2026-12-01T10:00:00.000Z", fileName?: string): Record<string, unknown> {
  const message: RcMessage = { _id: id, rid: "raum-a", msg, ts: new Date(ts) };
  if (fileName !== undefined) message.file = { _id: `F-${id}`, name: fileName };
  const doc = toIndexDoc(message, room);
  if (doc === null) throw new Error(`toIndexDoc rejected ${id}`);
  return doc as unknown as Record<string, unknown>;
}

const docs = [
  // The string in running text and the counter-check: the bare word.
  indexed("php-string", "The code starts with <?php and ends there"),
  indexed("php-word-only", "PHP is a language, php is written lowercase", "2026-12-01T10:01:00.000Z"),
  indexed("script-string", "The tag closes with </script>", "2026-12-01T10:02:00.000Z"),
  indexed("script-word-only", "script is an ordinary word", "2026-12-01T10:03:00.000Z"),
  // Two conditions at once: the code word is a must next to the word.
  indexed("error-with-php", "Error reported in the <?php block", "2026-12-01T10:04:00.000Z"),
  indexed("error-without-php", "Error without anything", "2026-12-01T10:05:00.000Z"),
  // Embedded in markup: `</script>` stands behind `>` and in parentheses.
  indexed("html-embed", 'Embed: <script src="ccm.js"></script> done', "2026-12-01T10:06:00.000Z"),
  indexed("script-in-parens", "Short form (</script>) in the example", "2026-12-01T10:07:00.000Z"),
  // Word with a slash: counts as a string, no longer as two words.
  indexed("slash", "Check folder invoice/attachment", "2026-12-01T10:08:00.000Z"),
  indexed("slash-separated", "Check folder invoice and attachment", "2026-12-01T10:09:00.000Z"),
  // File content (K-071): the message text has no code character, the attached
  // PHP file does. `file_text` comes from the extraction, which is why it is
  // added here as there through `fileTextFields`.
  { ...indexed("file-php", "Attached the file", "2026-12-01T10:10:00.000Z", "index.php"), ...fileTextFields("<?php echo 1;") },
  // File type (K-071): PDF, DOCX, image, video and a message without a file.
  indexed("type-pdf", "Quote in the attachment", "2026-12-01T10:11:00.000Z", "quote.pdf"),
  indexed("type-docx", "Letter in the attachment", "2026-12-01T10:12:00.000Z", "letter.docx"),
  indexed("type-image", "Photo in the attachment", "2026-12-01T10:13:00.000Z", "photo.png"),
  indexed("type-video", "Clip in the attachment", "2026-12-01T10:14:00.000Z", "clip.mp4"),
  indexed("type-none", "Message without a file", "2026-12-01T10:15:00.000Z"),
];

async function prepare(): Promise<string> {
  const index = await createTrackedIndex(client, created, { alias, version: 1, lang: "de" });
  const body = docs.flatMap((entry) => [{ index: { _index: index, _id: entry.id as string } }, entry]);
  await client.bulk({ body });
  await client.indices.refresh({ index });
  return index;
}

const index = ready ? await prepare() : alias;

afterAll(async () => {
  if (!ready) return;
  await dropIndices(client, created);
  await client.close();
});

describe.skipIf(!ready)("code strings at the node (K-071)", () => {
  const deps = { client: client as unknown as SearchClient, alias: index, config };

  async function ids(q: string): Promise<string[]> {
    const response = await performSearch(deps, { user: user(["raum-a"]), request: { q } });
    return response.hits.map((hit) => hit.id).sort();
  }

  it("<?php finds only the message with the string, not the one with PHP", async () => {
    // `file-php` carries the character only in the file content: the clause
    // acts over both fields, otherwise an attached PHP file would stay unfindable.
    expect(await ids("<?php")).toEqual(["error-with-php", "file-php", "php-string"]);
  });

  it("</script> finds only the message with the string, not the one with script", async () => {
    expect(await ids("</script>")).toEqual(["html-embed", "script-in-parens", "script-string"]);
  });

  it("word and string at once means: both have to occur", async () => {
    expect(await ids("Error <?php")).toEqual(["error-with-php"]);
  });

  it("<?php is still found through php — the familiar word stays", async () => {
    const found = await ids("php");
    expect(found).toContain("php-string");
    expect(found).toContain("php-word-only");
  });

  it("the wording in quotes delivers the same as without", async () => {
    expect(await ids('"<?php"')).toEqual(await ids("<?php"));
  });

  it("a word with a slash becomes a string, not two words", async () => {
    expect(await ids("invoice/attachment")).toEqual(["slash"]);
  });

  it("the exclusion takes away only the string", async () => {
    // Shapes only the string out: `php` alone may NOT take the message with
    // `<?php` away, otherwise the list would contradict the input.
    const response = await performSearch(deps, { user: user(["raum-a"]), request: { q: "php -<?php" } });
    expect(response.hits.map((hit) => hit.id)).toEqual(["php-word-only"]);
  });

  it("the excerpt highlights the string", async () => {
    const response = await performSearch(deps, { user: user(["raum-a"]), request: { q: "<?php" } });
    const hit = response.hits.find((entry) => entry.id === "php-string");
    expect(hit?.snippet).toContain("<mark>");
    expect(hit?.snippet).toContain("?php");
  });

  it("the file content of a PHP file is found through both fields", async () => {
    // The message itself has no code character; the hit comes from the
    // extracted text alone.
    expect(await ids("<?php").then((found) => found.includes("file-php"))).toBe(true);
    // And `php` still finds the same message through the familiar word.
    expect(await ids("php").then((found) => found.includes("file-php"))).toBe(true);
  });

  it("the excerpt highlights the string next to an ordinary word too", async () => {
    // The node only highlights what it finds in `msg`; the string stands in
    // `code_tokens`. Without the local version the excerpt would carry only
    // "Error" and would look as if `<?php` did not hit.
    const response = await performSearch(deps, { user: user(["raum-a"]), request: { q: "Error <?php" } });
    const hit = response.hits.find((entry) => entry.id === "error-with-php");
    expect(hit?.snippet).toContain("?php</mark>");
  });

  it("filetype: finds only the named type", async () => {
    expect(await ids("filetype:pdf")).toEqual(["type-pdf"]);
    expect(await ids("dateityp:pdf,docx")).toEqual(["type-docx", "type-pdf"]);
  });

  it("has:bild and has:video find only their extensions; without a file nothing appears", async () => {
    expect(await ids("has:bild")).toEqual(["type-image"]);
    expect(await ids("has:video")).toEqual(["type-video"]);
    // A message without a file carries no type and stands in neither of the two.
    const without = await ids("has:bild");
    expect(without).not.toContain("type-none");
  });
});

/**
 * Counter-check on the corpus: the number of hits has to meet the corpus's word
 * list, not the number of bare words. The test computes the expected value with
 * the same tokenizer rule as the index — so it checks that field, analyzer,
 * query and hit counting fit together. The absolute numbers
 * (21 for `<?php`, 380 for `</script>`) stand in the card result; checking them
 * against the LIVE index is the operator's job after the reindex. Without
 * OpenSearch or MongoDB the block skips itself with a named reason.
 */
describe.skipIf(!ready)("corpus: search hits match the corpus's word list", () => {
  it("<?php and </script> hit exactly the messages with the string", async () => {
    const mongo = new MongoClient(mongoUrl);
    try {
      await mongo.connect();
    } catch (error) {
      console.warn(`SKIP: MongoDB at ${mongoUrl} not reachable (${(error as Error).message}).`);
      await mongo.close();
      return;
    }
    const messages = await mongo
      .db(process.env.MRS_MONGO_DB ?? "rocketchat_test")
      .collection("rocketchat_message")
      .find({ msg: { $regex: /<\?php|<\/script>/ } }, { projection: { msg: 1 } })
      .limit(5_000)
      .toArray();
    await mongo.close();
    if (messages.length === 0) {
      console.warn("SKIP: the corpus contains no message with <?php or </script>.");
      return;
    }

    const corpusAlias = uniqueName("rcsearch-it-codetokens-corpus");
    const corpusIndex = await createTrackedIndex(client, created, { alias: corpusAlias, version: 1, lang: "de" });
    const body = messages.flatMap((entry) => [
      { index: { _index: corpusIndex, _id: `k-${String(entry._id)}` } },
      {
        id: `k-${String(entry._id)}`,
        rid: "raum-a",
        msg: String(entry.msg),
        has_file: false,
        is_thread_reply: false,
        code_tokens: codeTokensOf(String(entry.msg)).join(" "),
      },
    ]);
    await client.bulk({ body });
    await client.indices.refresh({ index: corpusIndex });

    const deps = { client: client as unknown as SearchClient, alias: corpusIndex, config };
    for (const wanted of ["<?php", "</script>"]) {
      // Truth: the messages whose word list contains the string.
      const expected = messages.filter((entry) =>
        codeTokensOf(String(entry.msg)).some((token) => token.toLowerCase() === wanted),
      ).length;
      const response = await performSearch(deps, { user: user(["raum-a"]), request: { q: wanted } });
      expect(`${wanted}: ${response.total}`).toBe(`${wanted}: ${expected}`);
    }
    await dropIndices(client, [corpusIndex]);
  }, 120_000);
});
