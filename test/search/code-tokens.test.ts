// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German operator spellings (dateityp:, has:bild) are the input under test.

/**
 * Code strings in the search (K-071).
 *
 * The finding of the card: the analyzer of the message throws the punctuation away,
 * `<?php` becomes `php` and `</script>` becomes `script`. Both inputs therefore hit
 * thousands of messages in which only the bare word stands. The test
 * pins both ends of the chain — what lands in `code_tokens` and how the
 * query arises from it —, because an error at one end alone would not stand out.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { codeTokensOf, hasCodeChars } from "../../src/search/code.ts";
import { parseQuery } from "../../src/search/parse.ts";
import { exclusionQuery, filterClauses, textQuery, buildSearchBody } from "../../src/search/query.ts";
import { fileTypesOf, toIndexDoc } from "../../src/index/transform.ts";
import type { RcRoom } from "../../src/index/transform.ts";
import { fileTextFields } from "../../src/index/filetext.ts";

const root = new URL("../..", import.meta.url).pathname;
const mapping = JSON.parse(readFileSync(join(root, "opensearch/mapping.messages.json"), "utf8")) as {
  properties: Record<string, { type?: string; analyzer?: string; search_analyzer?: string }>;
};
const analyzers = JSON.parse(readFileSync(join(root, "opensearch/analyzers/de.json"), "utf8")) as {
  settings: { analysis: { analyzer: Record<string, { tokenizer: string; filter: string[] }> } };
};

const room: RcRoom = { _id: "room-a", t: "c", name: "alpha" };

describe("codeTokensOf — what the index knows as a code string", () => {
  it("a text without code characters gets no field", () => {
    // The condition of the card: only where it is needed. "Hello World" has none of
    // the characters, the field stays empty and the growth of the index stays small.
    expect(hasCodeChars("Hello World, all good.")).toBe(false);
    expect(codeTokensOf("Hello World, all good.")).toEqual([]);
  });

  it("keeps the characters of the string and splits at whitespace", () => {
    expect(codeTokensOf("echo <?php")).toEqual(["echo", "<?php"]);
    expect(codeTokensOf("<?php")).toEqual(["<?php"]);
  });

  it("starts a new word before every <", () => {
    // Without this rule `</script>` would stick to what stands before it: measured on
    // the collection, a pure whitespace tokenizer found 184 of 380 messages.
    expect(codeTokensOf('origin"></script>')).toContain("</script>");
    expect(codeTokensOf("<div>x</div>")).toEqual(["<div>x", "</div>"]);
  });

  it("knows the string with trailing punctuation too", () => {
    // `</script>)` and `` `<?php` `` stand like that in the collection; without the
    // cleaned second form 56 of the 380 messages would be unfindable.
    expect(codeTokensOf("</script>)")).toContain("</script>");
    expect(codeTokensOf("`<?php`")).toContain("<?php");
  });

  it("keeps order and repetitions", () => {
    // The phrase `"error <?php"` checks neighbourhood: if a repeated
    // word dropped out, two words would stand next to each other that do not
    // stand next to each other in the text — and the phrase would hit wrongly or not at all.
    expect(codeTokensOf("a/b Alpha a/b")).toEqual(["a/b", "Alpha", "a/b"]);
    expect(codeTokensOf("<?php error <?php in block")).toEqual(["<?php", "error", "<?php", "in", "block"]);
  });

  it("leaves the spelling standing — the analyzer writes lower case", () => {
    expect(codeTokensOf("<?PHP")).toEqual(["<?PHP"]);
  });
});

describe("textQuery — a code word becomes a string (K-071)", () => {
  /** The must clause of a code word: message OR file content. */
  const codeClause = (value: string) => ({
    bool: {
      should: [{ term: { code_tokens: value } }, { term: { file_code_tokens: value } }],
      minimum_should_match: 1,
    },
  });

  it("a code word checks message and file content, as one must", () => {
    const query = textQuery(parseQuery("<?php")) as { bool: { must: unknown[] } };
    expect(query.bool.must).toContainEqual(codeClause("<?php"));
    // No `match` on msg: there the analyzer would split the input to `php`
    // again, and exactly that is the error of the card.
    expect(JSON.stringify(query)).not.toContain('"msg":{"query":"<?php"');
  });

  it("writes the search value in lower case because a term is not analysed", () => {
    const query = textQuery(parseQuery("<?PHP"));
    expect(JSON.stringify(query)).toContain('"file_code_tokens":"<?php"');
  });

  it("combines the code word as a must with the other words", () => {
    // A group with two parts sits in a bool.must: word and
    // string must BOTH occur, no alternative.
    const query = textQuery(parseQuery("error <?php")) as { bool: { must: Array<{ bool?: { must: unknown[] } }> } };
    expect(query.bool.must).toHaveLength(1);
    const parts = query.bool.must[0]?.bool?.must ?? [];
    expect(parts).toContainEqual(codeClause("<?php"));
    expect(JSON.stringify(parts)).toContain('"error"');
  });

  it("an ordinary word with punctuation at the end stays a word", () => {
    // `why?` is a question, not a string of code: the question mark
    // drops out for the decision. Otherwise every word with trailing
    // punctuation would lose its normal search (and `why?` would find only messages
    // in which `why?` stands literally).
    expect(JSON.stringify(textQuery(parseQuery("why?")))).not.toContain("code_tokens");
    expect(JSON.stringify(textQuery(parseQuery("price,")))).not.toContain("code_tokens");
    // A character INSIDE the string counts on the other hand.
    expect(JSON.stringify(textQuery(parseQuery("and/or")))).toContain("code_tokens");
    expect(JSON.stringify(textQuery(parseQuery("<?php?")))).toContain('"code_tokens":"<?php"');
  });

  it("a word without punctuation triggers no code_tokens query", () => {
    expect(JSON.stringify(textQuery(parseQuery("error")))).not.toContain("code_tokens");
    expect(JSON.stringify(textQuery(parseQuery("invoice 4711")))).not.toContain("code_tokens");
  });

  it("gives the code word no fuzziness and no prefix", () => {
    // The rule "word start" does not apply here: `<?php` must not hit via `php`,
    // and a typo should not find a code string.
    const body = textQuery(parseQuery("<?php"), "AUTO");
    const json = JSON.stringify(body);
    expect(json).not.toContain("fuzziness");
    expect(json).not.toContain("msg.prefix");
    expect(json).toContain('"code_tokens":"<?php"');
  });

  it("a star does not turn a string into a word start", () => {
    const query = textQuery(parseQuery("<?php*")) as { bool: { must: unknown[] } };
    expect(query.bool.must).toContainEqual(codeClause("<?php"));
    expect(JSON.stringify(query)).not.toContain("msg.prefix");
  });

  it("wording in quotation marks becomes a phrase in both fields", () => {
    const query = textQuery(parseQuery('"<?php"')) as { bool: { must: unknown[] } };
    expect(query.bool.must).toContainEqual({
      bool: {
        should: [
          { match_phrase: { code_tokens: { query: "<?php", boost: 6 } } },
          { match_phrase: { file_code_tokens: { query: "<?php", boost: 6 } } },
        ],
        minimum_should_match: 1,
      },
    });
    expect(JSON.stringify(query)).not.toContain("msg.exact");
  });

  it("an ordinary phrase stays in the exact message field", () => {
    expect(JSON.stringify(textQuery(parseQuery('"exact wording"')))).toContain("msg.exact");
  });

  it("the exclusion checks the same fields as the positive search", () => {
    // `-<?php` must take away messages with `<?php`, not all with `php`:
    // otherwise the input would say something else than the list shows (K-060).
    expect(exclusionQuery(["<?php"])).toEqual([codeClause("<?php")]);
  });

  it("the exclusion of an ordinary word stays unchanged", () => {
    const clauses = exclusionQuery(["advertising"]);
    expect(JSON.stringify(clauses)).toContain('"msg":{"query":"advertising"');
    expect(JSON.stringify(clauses)).not.toContain("code_tokens");
  });
});

describe("aggregation — the exact hit count belongs to the shown set (K-071)", () => {
  const config = { pageSize: 25, recencyWeight: 0.2, recencyHalfLifeDays: 180 };

  function exactFilter(q: string): unknown {
    const body = buildSearchBody({
      parsed: parseQuery(q),
      filters: { allowedRoomIds: ["room-a"], threads: "include" },
      sort: "newest",
      size: 25,
      config,
    }) as { aggs: { exact?: { filter: unknown } } };
    return body.aggs.exact?.filter;
  }

  it("counts via the same field for a string", () => {
    // Otherwise a list with 21 hits would stand next to the number of messages
    // with the bare word `php` — a number that does not belong to the list.
    expect(exactFilter("<?php")).toEqual({
      bool: {
        should: [{ term: { code_tokens: "<?php" } }, { term: { file_code_tokens: "<?php" } }],
        minimum_should_match: 1,
      },
    });
  });

  it("counts ordinary text via the exact field as before", () => {
    expect(JSON.stringify(exactFilter("invoice"))).toContain("msg.exact");
  });

  it("the hit answer does not carry the code fields", () => {
    // `file_code_tokens` is derived from the file text that is already excluded
    // from the answer (up to 1 MB per hit). If the field stood in it, the same text
    // would come along a second time — and it is never read.
    const body = buildSearchBody({
      parsed: parseQuery("<?php"),
      filters: { allowedRoomIds: ["room-a"], threads: "include" },
      sort: "newest",
      size: 25,
      config,
    }) as { _source: { excludes: string[] } };
    expect(body._source.excludes).toContain("code_tokens");
    expect(body._source.excludes).toContain("file_code_tokens");
  });
  it("a code string creates no room rows", () => {
    // The room row searches in topic and description; both carry only the
    // German analyzer. A room with "PHP" in the topic would otherwise appear as a
    // room row for `<?php`, while no message hits.
    const withCode = buildSearchBody({
      parsed: parseQuery("<?php"),
      filters: { allowedRoomIds: ["room-a"], threads: "include" },
      sort: "newest",
      size: 25,
      config,
    }) as { aggs: Record<string, unknown> };
    expect(withCode.aggs.room_hits).toBeUndefined();
    const withoutCode = buildSearchBody({
      parsed: parseQuery("record"),
      filters: { allowedRoomIds: ["room-a"], threads: "include" },
      sort: "newest",
      size: 25,
      config,
    }) as { aggs: Record<string, unknown> };
    expect(withoutCode.aggs.room_hits).toBeDefined();
  });
});

describe("toIndexDoc — only messages with code characters (K-071)", () => {
  it("fills the field with the word list of the text", () => {
    const doc = toIndexDoc(
      { _id: "m1", rid: "room-a", msg: "The code starts with <?php and ends", ts: new Date("2026-12-04T08:00:00Z") },
      room,
    );
    expect(doc?.code_tokens).toBe("The code starts with <?php and ends");
  });

  it("leaves the field out when no code character occurs", () => {
    const doc = toIndexDoc(
      { _id: "m2", rid: "room-a", msg: "A completely ordinary sentence", ts: new Date("2026-12-04T08:00:00Z") },
      room,
    );
    expect(doc?.code_tokens).toBeUndefined();
  });

  it("covers only the message text, not the content of a file", () => {
    // Limit of the card: `file_text` is a decision of its own, because the same
    // step grows the index considerably.
    const doc = toIndexDoc(
      {
        _id: "m3",
        rid: "room-a",
        msg: "no special characters",
        ts: new Date("2026-12-04T08:00:00Z"),
        file: { _id: "F1", name: "code.php" },
      },
      room,
    );
    expect(doc?.code_tokens).toBeUndefined();
  });
});

describe("file type — field, operators and filters (K-071)", () => {
  it("filetype: takes a list, dateityp: as well", () => {
    expect(parseQuery("filetype:pdf").fileTypes).toEqual(["pdf"]);
    // A space separates words: the list stands without a space.
    expect(parseQuery("dateityp:pdf,docx").fileTypes).toEqual(["pdf", "docx"]);
    expect(parseQuery("dateityp:PDF,.DocX").fileTypes).toEqual(["pdf", "docx"]);
  });

  it("a multi-part extension searches its last part", () => {
    // Only one extension ever stands in the index; `tar.gz` is `gz` there.
    expect(parseQuery("filetype:tar.gz").fileTypes).toEqual(["gz"]);
  });

  it("a date at the end of an attachment title is no extension", () => {
    // "Report of 04.12.2026" would otherwise yield the type `2026`; a numeric
    // end is a date or a version, no file type.
    expect(fileTypesOf({ _id: "m", attachments: [{ title: "Report of 04.12.2026" }] })).toEqual([]);
    expect(fileTypesOf({ _id: "m", file: { _id: "F", name: "report.pdf" } })).toEqual(["pdf"]);
  });

  it("text/plain means txt, not plain", () => {
    // The MIME type ends in `plain`; `filetype:txt` would otherwise not find such a
    // file, and `plain` would be a value without meaning in the index.
    expect(fileTypesOf({ _id: "m", file: { _id: "F", type: "text/plain" } })).toEqual(["txt"]);
    expect(fileTypesOf({ _id: "m", file: { _id: "F", type: "text/csv" } })).toEqual(["csv"]);
  });

  it("filetype: without a usable extension warns instead of silently searching unfiltered", () => {
    // `filetype:.` would look like a filter and deliver the unfiltered
    // set — the person believed they had filtered.
    expect(parseQuery("filetype:.").warnings).toHaveLength(1);
    expect(parseQuery("dateityp:,").warnings).toHaveLength(1);
    expect(parseQuery("filetype:pdf").warnings).toHaveLength(0);
  });

  it("has:bild and has:video are their own checks", () => {
    expect(parseQuery("has:bild").has).toEqual(["image"]);
    expect(parseQuery("hat:bild").has).toEqual(["image"]);
    expect(parseQuery("has:video").has).toEqual(["video"]);
    // The previous values stay what they were.
    expect(parseQuery("has:file").has).toEqual(["file"]);
    expect(parseQuery("has:link").has).toEqual(["link"]);
  });

  it("the extension arises from the file name and from the MIME type", () => {
    // Rocket.Chat writes the MIME type into `file.type`, not the extension.
    expect(fileTypesOf({ _id: "m", file: { _id: "F", name: "report.PDF" } })).toEqual(["pdf"]);
    expect(fileTypesOf({ _id: "m", file: { _id: "F", type: "application/pdf" } })).toEqual(["pdf"]);
    expect(fileTypesOf({ _id: "m", file: { _id: "F", type: "image/svg+xml" } })).toEqual(["svg"]);
    // The long Word MIME type does not carry the extension at the end: the name counts.
    expect(
      fileTypesOf({
        _id: "m",
        file: {
          _id: "F",
          name: "letter.docx",
          type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        },
      }),
    ).toEqual(["docx"]);
  });

  it("attachment names count too, duplicate extensions stand once", () => {
    expect(
      fileTypesOf({
        _id: "m",
        file: { _id: "F1", name: "scan.png" },
        attachments: [{ title: "scan.png" }, { title: "attachment.mp4" }],
      }),
    ).toEqual(["png", "mp4"]);
  });

  it("a message without a file carries no type", () => {
    const doc = toIndexDoc({ _id: "m9", rid: "room-a", msg: "text only" }, room);
    expect(doc?.file_type).toBeUndefined();
    expect(fileTypesOf({ _id: "m9", msg: "text only" })).toEqual([]);
  });

  it("the type lands in the index document", () => {
    const doc = toIndexDoc(
      { _id: "m10", rid: "room-a", msg: "see attachment", file: { _id: "F", name: "minutes.pdf" } },
      room,
    );
    expect(doc?.file_type).toEqual(["pdf"]);
  });

  it("without attachment indexing no type arises either", () => {
    // The same condition as for `att_text` and `file_names`: whoever does not
    // index attachments does not want their label in the index either.
    const doc = toIndexDoc(
      { _id: "m11", rid: "room-a", msg: "see attachment", file: { _id: "F", name: "minutes.pdf" } },
      room,
      { roomTypes: ["c", "p", "d"], includeAttachments: false },
    );
    expect(doc?.file_type).toBeUndefined();
  });

  it("filetype: becomes terms on file_type", () => {
    const clauses = filterClauses({ allowedRoomIds: ["room-a"], threads: "include", fileTypes: ["pdf", "docx"] });
    expect(clauses).toContainEqual({ name: "filetype", clause: { terms: { file_type: ["pdf", "docx"] } } });
  });

  it("has:bild and has:video filter on their extensions", () => {
    const image = filterClauses({ allowedRoomIds: ["room-a"], threads: "include", hasImage: true });
    expect(image).toContainEqual({
      name: "image",
      clause: { terms: { file_type: ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp"] } },
    });
    const video = filterClauses({ allowedRoomIds: ["room-a"], threads: "include", hasVideo: true });
    expect(video).toContainEqual({
      name: "video",
      clause: { terms: { file_type: ["mp4", "mov", "webm", "avi", "mkv"] } },
    });
  });
});

describe("fileTextFields — code strings in the file content (K-071)", () => {
  it("fills file_code_tokens from the extracted text", () => {
    const fields = fileTextFields("<?php echo 1;");
    expect(fields.file_text).toBe("<?php echo 1;");
    expect(fields.file_code_tokens).toBe("<?php echo 1;");
  });

  it("leaves the field out when the content has no code character", () => {
    expect(fileTextFields("An ordinary sentence").file_code_tokens).toBeUndefined();
  });
});

describe("index definition — field and analyzer (K-071)", () => {
  it("code_tokens is a text field with the same analyzer when writing and searching", () => {
    const field = mapping.properties.code_tokens;
    expect(field?.type).toBe("text");
    expect(field?.analyzer).toBe("code_token");
    expect(field?.search_analyzer).toBe("code_token");
  });

  it("file_code_tokens carries the same analyzer", () => {
    const field = mapping.properties.file_code_tokens;
    expect(field?.type).toBe("text");
    expect(field?.analyzer).toBe("code_token");
    expect(field?.search_analyzer).toBe("code_token");
  });

  it("file_type is a keyword — a type is a value, not text", () => {
    expect(mapping.properties.file_type?.type).toBe("keyword");
  });

  it("code_token splits only at whitespace and writes lower case", () => {
    // No splitting, no stem form, no decompounder: the string
    // stays a string.
    const analyzer = analyzers.settings.analysis.analyzer.code_token;
    expect(analyzer, "code_token is missing").toBeDefined();
    expect(analyzer?.tokenizer).toBe("whitespace");
    expect(analyzer?.filter).toEqual(["lowercase"]);
  });
});
