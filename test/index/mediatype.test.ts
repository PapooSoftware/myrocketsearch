// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The type the extractor is offered for an upload. The cases come from a real
 * archive: clients store text and code files as application/force-download,
 * application/x-php, application/sql, text/css or text/x-log, and the extractor
 * refuses every one of those types (xberg 1010) although the content is text.
 */

import { describe, expect, it } from "vitest";
import { mediaTypeForExtraction } from "../../src/index/mediatype.ts";

describe("mediaTypeForExtraction", () => {
  it("offers every text-like file as text/plain, HTML as markup", () => {
    // text/plain is the one type the extractor accepts for all of them, and the
    // format readers bring limits of their own (a CSV over the table cell limit,
    // deep JSON over the recursion limit) that turn readable files into refusals.
    const cases: Array<[string, string, string]> = [
      ["notes.txt", "application/force-download", "text/plain"],
      ["script.php", "application/x-php", "text/plain"],
      ["schema.sql", "application/sql", "text/plain"],
      ["style.css", "text/css", "text/plain"],
      ["server.log", "text/x-log", "text/plain"],
      ["app.js", "text/javascript", "text/plain"],
      ["app.ts", "text/x-typescript", "text/plain"],
      ["data.json", "application/force-download", "text/plain"],
      ["feed.xml", "application/force-download", "text/plain"],
      ["mail.eml", "", "text/plain"],
      ["table.csv", "application/force-download", "text/plain"],
      ["config.yml", "application/force-download", "text/plain"],
      ["README.md", "application/force-download", "text/plain"],
      // `text/csv` and `application/json` are accepted by the extractor as well,
      // but they route the file into a reader with extra refusal modes.
      ["table.csv", "text/csv", "text/plain"],
      ["data.json", "application/json", "text/plain"],
    ];
    for (const [name, stored, expected] of cases) {
      expect(mediaTypeForExtraction(name, stored)).toBe(expected);
    }
  });

  it("reads a text file with an unknown type by its extension", () => {
    expect(mediaTypeForExtraction("NOTES.TXT", "application/octet-stream")).toBe("text/plain");
  });

  it("reads HTML as markup so the tags stay out of the index", () => {
    expect(mediaTypeForExtraction("page.html", "application/force-download")).toBe("text/html");
    expect(mediaTypeForExtraction("page.htm", "text/html")).toBe("text/html");
  });

  it("keeps a type the extractor supports", () => {
    expect(mediaTypeForExtraction("report.pdf", "application/pdf")).toBe("application/pdf");
    expect(mediaTypeForExtraction("sheet.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    expect(mediaTypeForExtraction("report.PDF", "application/PDF")).toBe("application/pdf");
  });

  it("replaces a type that says nothing with sniffing", () => {
    // A DOCX stored without a usable type: the extractor decides from the bytes.
    expect(mediaTypeForExtraction("report.docx", "application/octet-stream")).toBe("application/octet-stream");
    expect(mediaTypeForExtraction("readme", "")).toBe("application/octet-stream");
    expect(mediaTypeForExtraction("report.docx", "application/force-download")).toBe("application/octet-stream");
    expect(mediaTypeForExtraction("report.docx", "application/octet-stream; charset=binary")).toBe("application/octet-stream");
  });

  it("never sends audio or video: there is no transcription", () => {
    expect(mediaTypeForExtraction("memo.ogg", "audio/ogg")).toBeUndefined();
    expect(mediaTypeForExtraction("memo.MP3", "application/force-download")).toBeUndefined();
    expect(mediaTypeForExtraction("voice", "audio/mpeg")).toBeUndefined();
    expect(mediaTypeForExtraction("clip.mp4", "video/mp4")).toBeUndefined();
    expect(mediaTypeForExtraction("clip", "VIDEO/MP4")).toBeUndefined();
  });

  it("treats .ts as TypeScript, not as a video stream", () => {
    expect(mediaTypeForExtraction("main.ts", "video/mp2t")).toBe("text/plain");
  });

  it("does not read an inherited object member as a type", () => {
    // The extension comes from the file name (untrusted): "x.constructor" must not
    // return Object.prototype.constructor as a media type.
    for (const name of ["x.constructor", "x.__proto__", "x.toString", "x.hasOwnProperty"]) {
      expect(mediaTypeForExtraction(name, "application/octet-stream")).toBe("application/octet-stream");
      expect(mediaTypeForExtraction(name, "application/pdf")).toBe("application/pdf");
    }
  });
});
