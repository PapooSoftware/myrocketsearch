// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it, vi } from "vitest";
import type { Db } from "mongodb";
import {
  fileIdsOf,
  fileTextForUpload,
  loadUpload,
  ocrLanguageFor,
  rcLanguage,
  UploadTooLargeError,
  type UploadedFile,
} from "../../src/index/filetext.ts";
import type { RcMessage } from "../../src/index/transform.ts";
import { EXTRACT_MAX_BYTES } from "../../src/index/extract.ts";

/** Stand-in for a Mongo database: one collection, one document. */
function fakeDb(doc: Record<string, unknown> | null): Db {
  return {
    collection: () => ({ findOne: async () => doc }),
  } as unknown as Db;
}

function upload(overrides: Partial<UploadedFile> = {}): UploadedFile {
  return {
    id: "F1",
    name: "report.pdf",
    mimeType: "application/pdf",
    size: 12,
    store: "GridFS:Uploads",
    ...overrides,
  };
}

function extractorFetch(body: unknown, status = 200): typeof fetch {
  return (async () =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
}

const basis = {
  db: fakeDb(null),
  upload: upload(),
  endpoint: "http://xberg:8000",
  language: "deu",
  readBytes: async () => Buffer.from("file content"),
};

describe("ocrLanguageFor", () => {
  it("maps the Rocket.Chat language onto the extractor's code", () => {
    expect(ocrLanguageFor("de", "deu+eng")).toBe("deu");
    expect(ocrLanguageFor("de-DE", "deu+eng")).toBe("deu");
    expect(ocrLanguageFor("en", "deu+eng")).toBe("eng");
  });

  it("falls back to the own setting when the instance language is empty", () => {
    expect(ocrLanguageFor("", "deu+eng")).toBe("deu+eng");
    expect(ocrLanguageFor(undefined, "deu+eng")).toBe("deu+eng");
    expect(ocrLanguageFor("  ", "deu+eng")).toBe("deu+eng");
  });

  it("falls back when the language is unknown", () => {
    expect(ocrLanguageFor("tlh", "deu+eng")).toBe("deu+eng");
  });
});

describe("rcLanguage", () => {
  it("reads the instance language from the settings collection", async () => {
    expect(await rcLanguage(fakeDb({ _id: "Language", value: "de" }))).toBe("de");
  });

  it("returns nothing when nobody has set an instance language", async () => {
    expect(await rcLanguage(fakeDb({ _id: "Language", value: "" }))).toBeUndefined();
    expect(await rcLanguage(fakeDb(null))).toBeUndefined();
  });

  it("returns nothing when the query fails", async () => {
    const db = { collection: () => ({ findOne: async () => { throw new Error("no connection"); } }) } as unknown as Db;
    expect(await rcLanguage(db)).toBeUndefined();
  });
});

describe("fileIdsOf", () => {
  it("names the file of the message and the files of the attachments", () => {
    const message: RcMessage = {
      _id: "M1",
      rid: "R1",
      file: { _id: "F1", name: "a.pdf" },
      attachments: [{ fileId: "F2", title: "b.docx" }],
    };
    expect(fileIdsOf(message)).toEqual(["F1", "F2"]);
  });

  it("names the same file only once", () => {
    const message: RcMessage = {
      _id: "M1",
      rid: "R1",
      file: { _id: "F1", name: "a.pdf" },
      attachments: [{ fileId: "F1", title: "a.pdf" }],
    };
    expect(fileIdsOf(message)).toEqual(["F1"]);
  });

  it("returns nothing when the message carries no file", () => {
    expect(fileIdsOf({ _id: "M1", rid: "R1", msg: "text only" })).toEqual([]);
  });

  it("reads the id from the attachment's link", () => {
    // Rocket.Chat does not write a `fileId` field on the attachment but the path.
    const message: RcMessage = {
      _id: "M1",
      rid: "R1",
      attachments: [{ title: "x.pdf", title_link: "/file-upload/F3/x.pdf" }],
    };
    expect(fileIdsOf(message)).toEqual(["F3"]);
  });

  it("takes no id from a foreign link", () => {
    for (const link of [
      "https://foreign.example.org/content/F4",
      // The actual attack: an absolute address with a valid path. A message
      // author sets title_link freely; without the check for a relative link
      // they would pull a foreign file's content into their own message.
      "https://foreign.example.org/file-upload/F5/x.pdf",
      "//foreign.example.org/file-upload/F6/x.pdf",
      "/other-path/F7/x.pdf",
    ]) {
      const message: RcMessage = { _id: "M1", rid: "R1", attachments: [{ title: "x.pdf", title_link: link }] };
      expect(fileIdsOf(message), link).toEqual([]);
    }
  });
});

describe("loadUpload", () => {
  it("takes name, type, size and storage from the document", async () => {
    const db = fakeDb({ _id: "F1", name: "report.pdf", type: "application/pdf", size: 4711, store: "GridFS:Uploads" });
    expect(await loadUpload(db, "F1")).toEqual({
      id: "F1",
      name: "report.pdf",
      mimeType: "application/pdf",
      size: 4711,
      store: "GridFS:Uploads",
    });
  });

  it("fills in missing details instead of failing on them", async () => {
    const db = fakeDb({ _id: "F1", store: "GridFS:Uploads" });
    expect(await loadUpload(db, "F1")).toEqual({
      id: "F1",
      name: "F1",
      mimeType: "application/octet-stream",
      size: 0,
      store: "GridFS:Uploads",
    });
  });
});

describe("fileTextForUpload", () => {
  it("returns the extracted text", async () => {
    const outcome = await fileTextForUpload({ ...basis, fetch: extractorFetch([{ content: "Revenue rose." }]) });
    expect(outcome).toEqual({ text: "Revenue rose." });
  });

  it("skips files above the size limit without calling the extractor", async () => {
    const fetch = vi.fn(extractorFetch([{ content: "x" }]));
    const outcome = await fileTextForUpload({
      ...basis,
      upload: upload({ size: EXTRACT_MAX_BYTES + 1 }),
      fetch: fetch as unknown as typeof fetch,
    });
    expect(outcome).toEqual({ reason: "too-large" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("skips files that are not in GridFS", async () => {
    const fetch = vi.fn(extractorFetch([{ content: "x" }]));
    const outcome = await fileTextForUpload({
      ...basis,
      upload: upload({ store: "S3:Uploads" }),
      fetch: fetch as unknown as typeof fetch,
    });
    expect(outcome).toEqual({ reason: "not-in-gridfs" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reports a failed extractor without throwing", async () => {
    const report = vi.fn();
    const outcome = await fileTextForUpload({
      ...basis,
      fetch: extractorFetch({ error: "broken" }, 500),
      report,
    });
    expect(outcome).toEqual({ reason: "failed" });
    expect(report).toHaveBeenCalled();
  });

  it("reports a file without recognizable text", async () => {
    const outcome = await fileTextForUpload({ ...basis, fetch: extractorFetch([{ content: "   " }]) });
    expect(outcome).toEqual({ reason: "empty" });
  });

  it("names the extractor's verdict instead of a technical failure", async () => {
    const outcome = await fileTextForUpload({
      ...basis,
      fetch: extractorFetch({
        results: [],
        errors: [{ index: 0, code: 1016, error_type: "security", source: "big.csv", message: "cell limit" }],
        summary: {},
      }),
    });
    expect(outcome).toEqual({ reason: "security-limit" });
  });

  it("sends a text file with a generic type as text/plain", async () => {
    // A .txt is stored as application/force-download by some clients; the
    // extractor refuses that type although the content is plain text.
    const forms: FormData[] = [];
    const answer = (async (_url: string, init: RequestInit) => {
      forms.push(init.body as FormData);
      return new Response(JSON.stringify({ results: [{ content: "Hello" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const outcome = await fileTextForUpload({
      ...basis,
      upload: upload({ name: "notes.txt", mimeType: "application/force-download" }),
      fetch: answer,
    });
    expect(outcome).toEqual({ text: "Hello" });
    const file = forms[0]?.get("files") as File;
    expect(file.type).toBe("text/plain");
    expect(file.name).toBe("notes.txt");
  });

  it("does not send audio or video at all", async () => {
    // Without transcription the upload is wasted work on every run: the answer
    // is known before the file leaves the process.
    const cases = [
      { name: "memo.ogg", mimeType: "audio/ogg" },
      { name: "recording", mimeType: "audio/mpeg" },
      { name: "clip.m4v", mimeType: "application/octet-stream" },
    ];
    for (const entry of cases) {
      const call = vi.fn(extractorFetch([{ content: "x" }]));
      const outcome = await fileTextForUpload({
        ...basis,
        upload: upload(entry),
        fetch: call as unknown as typeof fetch,
      });
      expect(outcome).toEqual({ reason: "no-transcription" });
      expect(call).not.toHaveBeenCalled();
    }
  });

  it("reports a missing storage document", async () => {
    const outcome = await fileTextForUpload({
      ...basis,
      readBytes: async () => undefined,
      fetch: extractorFetch([{ content: "x" }]),
    });
    expect(outcome).toEqual({ reason: "missing" });
  });

  it("aborts with \"too large\" when the size limit is exceeded", async () => {
    // The size field in the storage document can be missing; then the read
    // decides, not the document.
    const outcome = await fileTextForUpload({
      ...basis,
      upload: upload({ size: 1 }),
      readBytes: async () => {
        throw new UploadTooLargeError();
      },
      fetch: extractorFetch([{ content: "x" }]),
    });
    expect(outcome).toEqual({ reason: "too-large" });
  });

  it("reports an unreadable instance language instead of keeping quiet about it", async () => {
    const report = vi.fn();
    const db = {
      collection: () => ({
        findOne: async () => {
          throw new Error("no connection");
        },
      }),
    } as unknown as Db;
    expect(await rcLanguage(db, report)).toBeUndefined();
    expect(report).toHaveBeenCalledWith("instance language not readable", expect.anything());
  });
});
