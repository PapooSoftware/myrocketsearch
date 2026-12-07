// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { EXTRACT_FIELD, EXTRACT_MAX_BYTES, EXTRACT_MAX_TEXT_CHARS, EXTRACT_TIMEOUT_MS, extractText } from "../../src/index/extract.ts";

interface Call {
  url: string;
  init: RequestInit;
}

/** fetch stand-in that records the call and returns a fixed answer. */
function fakeFetch(answer: () => Promise<Response>): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return answer();
  }) as unknown as typeof fetch;
  return { fetch: impl, calls };
}

function answer(body: unknown, status = 200): () => Promise<Response> {
  return async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const base = {
  endpoint: "http://xberg:8000",
  bytes: new TextEncoder().encode("file content"),
  filename: "report.pdf",
  mimeType: "application/pdf",
  language: "deu",
};

describe("extractText", () => {
  it("sends the bytes as multipart to /extract and names the OCR language", async () => {
    const { fetch, calls } = fakeFetch(answer([{ content: "Revenue rose." }]));
    await extractText({ ...base, fetch });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://xberg:8000/extract");
    expect(calls[0]?.init.method).toBe("POST");
    const form = calls[0]?.init.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    const file = form.get(EXTRACT_FIELD) as File;
    expect(file.name).toBe("report.pdf");
    expect(await file.text()).toBe("file content");
    expect(JSON.parse(String(form.get("config")))).toEqual({ ocr: { language: "deu" } });
  });

  it("also accepts the reply shape of the 1.x version ({ results: [...] })", async () => {
    // Xberg 1.3.3 replies with an envelope; the 4.x version with a list. Both
    // shapes are read so that an image switch forces no code change.
    const { fetch } = fakeFetch(answer({ results: [{ content: "First text" }], summary: { inputs: 1 } }));
    expect(await extractText({ ...base, fetch })).toBe("First text");
  });

  it("takes the text of the first result", async () => {
    const { fetch } = fakeFetch(answer([{ content: "  First text  " }, { content: "Second" }]));
    expect(await extractText({ ...base, fetch })).toBe("First text");
  });

  it("returns an empty text when the extraction finds nothing", async () => {
    const { fetch } = fakeFetch(answer([{ content: "" }]));
    expect(await extractText({ ...base, fetch })).toBe("");
  });

  it("names the status on an error status, not the reply body", async () => {
    const { fetch } = fakeFetch(answer({ error: "secret file content in the error text" }, 500));
    await expect(extractText({ ...base, fetch })).rejects.toThrow(/500/);
    await expect(extractText({ ...base, fetch })).rejects.not.toThrow(/secret/);
  });

  it("throws when the reply is not readable JSON", async () => {
    const { fetch } = fakeFetch(async () => new Response("<html>broken</html>", { status: 200 }));
    await expect(extractText({ ...base, fetch })).rejects.toThrow(/not readable/);
  });

  it("bounds the call with a time limit", async () => {
    const { fetch, calls } = fakeFetch(answer([{ content: "x" }]));
    await extractText({ ...base, fetch });
    const signal = calls[0]?.init.signal as AbortSignal | undefined;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(false);
    expect(EXTRACT_TIMEOUT_MS).toBe(60_000);
  });

  it("reports an expired time limit as a timeout", async () => {
    const fail = (async () => {
      throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    }) as unknown as typeof fetch;
    await expect(extractText({ ...base, fetch: fail })).rejects.toThrow(/time limit/);
  });

  it("refuses files above the size limit without calling the extractor", async () => {
    const { fetch, calls } = fakeFetch(answer([{ content: "x" }]));
    const bytes = new Uint8Array(EXTRACT_MAX_BYTES + 1);
    await expect(extractText({ ...base, bytes, fetch })).rejects.toThrow(/20 MB/);
    expect(calls).toHaveLength(0);
  });

  it("omits the config block when no language is known", async () => {
    const { fetch, calls } = fakeFetch(answer([{ content: "x" }]));
    await extractText({ ...base, language: "", fetch });
    const form = calls[0]?.init.body as FormData;
    expect(form.get("config")).toBeNull();
  });

  it("truncates an oversized text to the upper limit", async () => {
    const { fetch } = fakeFetch(answer([{ content: "a".repeat(EXTRACT_MAX_TEXT_CHARS + 500) }]));
    const text = await extractText({ ...base, fetch });
    expect(text.length).toBe(EXTRACT_MAX_TEXT_CHARS);
  });

  it("rejects an oversized reply without reading it in", async () => {
    const { fetch } = fakeFetch(
      async () =>
        new Response(JSON.stringify([{ content: "x" }]), {
          status: 200,
          headers: { "content-length": String(EXTRACT_MAX_TEXT_CHARS * 40) },
        }),
    );
    await expect(extractText({ ...base, fetch })).rejects.toThrow(/too large/);
  });
});
