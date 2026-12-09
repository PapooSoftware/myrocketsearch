// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German export texts (src/search/exportTexts.de.ts, reached through src/search/export.ts).

/**
 * Export of the hit list (K-048).
 *
 * The export is a second reading direction on the same query: same
 * filters, same sorting, same access protection. What is checked is therefore
 * not the search language (that stands in query.test.ts) but what lands in the
 * file: escaping, limit, paging and the rights per row.
 */

import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { AuthService, type FetchLike } from "../../src/auth/user.ts";
import type { UserContext } from "../../src/auth/user.ts";
import {
  EXPORT_MAX_ROWS,
  EXPORT_TEXT_LIMIT,
  startExport,
  type ExportFormat,
  type ExportStream,
} from "../../src/search/export.ts";
import { parseQuery } from "../../src/search/parse.ts";
import { buildExportBody, buildSearchBody } from "../../src/search/query.ts";
import type { SearchClient, SearchDeps, SearchRequest } from "../../src/search/query.ts";
import { REAL_NAMES_ALWAYS } from "../../src/users/names.ts";
import { registerSearchRoutes, parseExportRequest } from "../../src/search/routes.ts";
import { HttpError } from "../../src/http/errors.ts";

const config = { pageSize: 25, recencyWeight: 0.2, recencyHalfLifeDays: 180 };

function user(rooms: string[], blocked?: string[]): UserContext {
  return {
    userId: "user-1",
    username: "mira",
    roles: ["user"],
    allowedRoomIds: new Set(rooms),
    ...(blocked === undefined ? {} : { blockedUserIds: new Set(blocked) }),
  };
}

interface Doc {
  id: string;
  ts: string;
  rid?: string;
  room_name?: string;
  room_type?: string;
  u_id?: string;
  u_username?: string;
  u_name?: string;
  msg?: string;
  file_text_preview?: string;
  file_names?: string;
}

/**
 * An index that answers page by page like OpenSearch: sorted by ts descending,
 * then id, and continues behind the named row on `search_after`.
 * `calls` collects the bodies so the test can check paging and field selection.
 */
function pagedClient(docs: Doc[], calls: Record<string, unknown>[] = []): SearchClient {
  return {
    search: async ({ body }) => {
      calls.push(body);
      const size = typeof body.size === "number" ? body.size : 10;
      const sorted = [...docs].sort((one, other) => other.ts.localeCompare(one.ts) || one.id.localeCompare(other.id));
      const after = Array.isArray(body.search_after) ? body.search_after : undefined;
      const start =
        after === undefined ? 0 : sorted.findIndex((doc) => doc.ts === after[0] && doc.id === after[1]) + 1;
      const page = sorted.slice(start, start + size);
      return {
        body: {
          hits: {
            total: { value: sorted.length },
            hits: page.map((doc) => ({ _id: doc.id, _source: { ...doc }, sort: [doc.ts, doc.id] })),
          },
        },
      };
    },
  };
}

async function collect(stream: ExportStream): Promise<string> {
  let text = "";
  for await (const chunk of stream.chunks) text += chunk;
  return text;
}

function deps(client: SearchClient, extra: Partial<SearchDeps> = {}): SearchDeps {
  return { client, alias: "test", config, ...extra };
}

async function exportOf(
  docs: Doc[],
  format: ExportFormat,
  options: {
    rooms?: string[];
    blocked?: string[];
    language?: "de" | "en";
    request?: SearchRequest;
    realNames?: boolean;
  } = {},
): Promise<{ text: string; stream: ExportStream; calls: Record<string, unknown>[] }> {
  const calls: Record<string, unknown>[] = [];
  const stream = await startExport(deps(pagedClient(docs, calls), options.realNames ? { names: REAL_NAMES_ALWAYS } : {}), {
    user: user(options.rooms ?? ["room-a"], options.blocked),
    request: options.request ?? {},
    format,
    ...(options.language === undefined ? {} : { language: options.language }),
  });
  return { text: await collect(stream), stream, calls };
}

const oneDoc: Doc[] = [
  {
    id: "msg-1",
    ts: "2026-12-01T09:00:00.000Z",
    rid: "room-a",
    room_name: "mrs-own-channel",
    room_type: "c",
    u_id: "u-1",
    u_username: "tester",
    u_name: "Test Person",
    msg: "Invoice 4711",
  },
];

describe("export as CSV", () => {
  it("begins with BOM and a header row and writes one row per hit", async () => {
    const { text } = await exportOf(oneDoc, "csv", { language: "de" });
    expect(text.startsWith("\uFEFF")).toBe(true);
    const lines = text.slice(1).split("\r\n").filter((line) => line.length > 0);
    expect(lines[0]).toBe('"Zeit","Raum","Person","Text","Kennung","Link"');
    // Without the setting `UI_Use_Real_Name` the user name stands there (K-044).
    // Without a time zone the service computes in UTC; with `timeZone` the time
    // stands there that the list shows too.
    expect(lines[1]).toBe(
      '"2026-12-01 09:00:00","mrs-own-channel","tester","Invoice 4711","msg-1","/channel/mrs-own-channel?msg=msg-1"',
    );
  });

  it("takes the display name when the installation shows it (K-044)", async () => {
    const { text } = await exportOf(oneDoc, "csv", { language: "de", realNames: true });
    expect(text).toContain('"Test Person"');
  });

  it("defuses formulas: leading =, +, -, @ get an apostrophe", async () => {
    const docs: Doc[] = ["=cmd|' /C calc'!A0", "+1+1", "-2", "@total"].map((msg, index) => ({
      ...oneDoc[0] as Doc,
      id: `msg-${index}`,
      ts: `2026-12-0${index + 1}T09:00:00.000Z`,
      msg,
    }));
    const { text } = await exportOf(docs, "csv", { language: "de" });
    expect(text).toContain('"\'=cmd|\' /C calc\'!A0"');
    expect(text).toContain('"\'+1+1"');
    expect(text).toContain('"\'-2"');
    expect(text).toContain('"\'@total"');
    // Without the escaping the formula would stand in the cell and Excel would execute it.
    expect(text).not.toContain('"=cmd');
  });

  it("defuses formulas behind whitespace and control characters too", async () => {
    // The finding of the security check: the usual list names 0x09, 0x0A,
    // 0x0D. What a spreadsheet takes away before that is not promised.
    const cases = ["\n=1+1", " =1+1", "\u000b=1+1", "\f=1+1", "\t=1+1", "\r=1+1"];
    const docs: Doc[] = cases.map((msg, index) => ({
      ...(oneDoc[0] as Doc),
      id: `msg-${index}`,
      ts: `2026-12-0${index + 1}T09:00:00.000Z`,
      msg,
    }));
    const { text } = await exportOf(docs, "csv", { language: "de" });
    for (const entry of cases) {
      expect(text, `not escaped: ${JSON.stringify(entry)}`).toContain(`"'${entry}"`);
    }
  });

  it("leaves indented text standing, only the formula behind it is defused", async () => {
    // Finding of the second security check: a space alone in the character
    // class would have given every message that begins with a space an
    // apostrophe — a fidelity error in a document of record.
    const docs: Doc[] = [
      { ...(oneDoc[0] as Doc), id: "msg-1", ts: "2026-12-01T09:00:00.000Z", msg: " hello everyone" },
      { ...(oneDoc[0] as Doc), id: "msg-2", ts: "2026-12-02T09:00:00.000Z", msg: " =1+1" },
    ];
    const { text } = await exportOf(docs, "csv", { language: "de" });
    expect(text).toContain('" hello everyone"');
    expect(text).toContain('"\' =1+1"');
  });

  it("doubles quotation marks and leaves line breaks in the field", async () => {
    const docs: Doc[] = [{ ...(oneDoc[0] as Doc), msg: 'He said "no"\nand left' }];
    const { text } = await exportOf(docs, "csv", { language: "de" });
    expect(text).toContain('"He said ""no""\nand left"');
  });

  it("shortens the text to 1.000 characters", async () => {
    const docs: Doc[] = [{ ...(oneDoc[0] as Doc), msg: "a".repeat(EXPORT_TEXT_LIMIT + 500) }];
    const { text } = await exportOf(docs, "csv", { language: "de" });
    const cell = text.split("\r\n")[1] ?? "";
    const textcell = cell.split('","')[3] ?? "";
    expect(textcell).toHaveLength(EXPORT_TEXT_LIMIT);
    expect(textcell.endsWith("…")).toBe(true);
  });

  it("keeps the limit and says so instead of cutting silently", async () => {
    const docs: Doc[] = Array.from({ length: EXPORT_MAX_ROWS + 1 }, (_unused, index) => ({
      ...(oneDoc[0] as Doc),
      id: `msg-${String(index).padStart(5, "0")}`,
      // Consecutive timestamps: otherwise the index sorts and the page choice becomes unclear.
      ts: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    }));
    const { text, stream } = await exportOf(docs, "csv", { language: "de" });
    const lines = text.slice(1).split("\r\n").filter((line) => line.length > 0);
    expect(lines).toHaveLength(EXPORT_MAX_ROWS + 2);
    expect(stream.truncated).toBe(true);
    expect(stream.total).toBe(EXPORT_MAX_ROWS + 1);
    expect(lines.at(-1)).toBe(
      `# Hinweis: ${EXPORT_MAX_ROWS + 1} Treffer insgesamt, ausgegeben wurden ${EXPORT_MAX_ROWS} (Grenze je Ausgabe).`,
    );
  });

  it("fetches the rows in pages and keeps the order", async () => {
    const docs: Doc[] = Array.from({ length: 1200 }, (_unused, index) => ({
      ...(oneDoc[0] as Doc),
      id: `msg-${String(index).padStart(5, "0")}`,
      ts: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    }));
    const { text, calls } = await exportOf(docs, "csv");
    expect(calls).toHaveLength(3);
    expect(calls.map((body) => body.size)).toEqual([500, 500, 500]);
    const ids = text
      .split("\r\n")
      .slice(1)
      .filter((line) => line.startsWith('"2026'))
      .map((line) => line.split('","')[4]);
    expect(ids).toHaveLength(1200);
    expect(ids[0]).toBe("msg-01199");
    expect(ids.at(-1)).toBe("msg-00000");
  });

  it("asks only for the fields the row needs", async () => {
    const { calls } = await exportOf(oneDoc, "csv");
    const source = calls[0]?.source ?? (calls[0]?._source as Record<string, unknown> | undefined);
    expect(source).toEqual({
      includes: [
        "id",
        "rid",
        "room_name",
        "room_type",
        "u_id",
        "u_username",
        "u_name",
        "ts",
        "msg",
        "file_text_preview",
        "att_text",
        "file_names",
      ],
    });
  });
});

describe("export and search ask the same", () => {
  it("builds the same body for the same request, only without facets and snippets", () => {
    // The reason for the extraction was that there must be no second reading of
    // the filters. Without this comparison that would be an intention, not a promise.
    const input = {
      parsed: parseQuery("invoice -advertising in:channels"),
      filters: {
        allowedRoomIds: ["room-a", "room-b"],
        requestedRoomIds: ["room-a"],
        authors: ["tester"],
        after: "2026-01-01",
        before: "2026-02-01",
        timeZone: "Europe/Berlin",
        hasFile: true,
        threads: "include" as const,
        blockedUserIds: ["u-blocked"],
      },
      sort: "newest" as const,
      size: 500,
      config,
    };
    const search = buildSearchBody(input);
    const exported = buildExportBody(input);
    const without = (body: Record<string, unknown>): Record<string, unknown> => {
      const { aggs, highlight, _source, ...rest } = body;
      void aggs;
      void highlight;
      void _source;
      return rest;
    };
    expect(without(exported)).toEqual(without(search));
    expect(exported._source).toEqual({ includes: expect.arrayContaining(["id", "ts", "msg"]) });
  });
});

describe("export: columns", () => {
  it("writes the time in the zone of the request, the way the list shows it", async () => {
    // 09:00 UTC is 10:00 in Berlin (winter time). A file in UTC would even carry
    // the date of the previous day for a message shortly after midnight.
    const { text } = await exportOf(oneDoc, "csv", { language: "de", request: { timeZone: "Europe/Berlin" } });
    expect(text).toContain('"2026-12-01 10:00:00"');
    const json = await exportOf(oneDoc, "json", { request: { timeZone: "Europe/Berlin" } });
    // JSON stays the machine-readable form: ISO in UTC.
    expect(JSON.parse(json.text).rows[0].ts).toBe("2026-12-01T09:00:00.000Z");
  });

  it("takes the file content as text when the message has none (K-043)", async () => {
    const docs: Doc[] = [
      {
        ...(oneDoc[0] as Doc),
        id: "msg-file",
        msg: undefined,
        file_text_preview: "campaign control in the attachment",
        file_names: "report.pdf",
      },
    ];
    const { text } = await exportOf(docs, "csv", { language: "de" });
    expect(text).toContain('"campaign control in the attachment"');
  });

  it("drops a row without an id because its link points at nothing", async () => {
    const docs: Doc[] = [{ ...(oneDoc[0] as Doc), id: "", msg: "no id" }];
    const { text, stream } = await exportOf(docs, "csv");
    expect(text).not.toContain("no id");
    expect(stream.written).toBe(0);
  });
});

describe("export: rights per row", () => {
  it("leaves out a row from a non-permitted room", async () => {
    // The index answers here deliberately with a foreign room: the
    // row check is the second barrier behind the query.
    const docs: Doc[] = [
      { ...(oneDoc[0] as Doc), id: "msg-1", msg: "permitted" },
      { ...(oneDoc[0] as Doc), id: "msg-2", rid: "room-foreign", msg: "foreign" },
    ];
    const { text, stream } = await exportOf(docs, "csv", { rooms: ["room-a"] });
    expect(text).toContain('"permitted"');
    expect(text).not.toContain('"foreign"');
    expect(stream.written).toBe(1);
  });

  it("leaves out a row of a blocked person", async () => {
    const docs: Doc[] = [
      { ...(oneDoc[0] as Doc), id: "msg-1", u_id: "u-1", msg: "visible" },
      { ...(oneDoc[0] as Doc), id: "msg-2", u_id: "u-blocked", msg: "blocked" },
    ];
    const { text } = await exportOf(docs, "csv", { blocked: ["u-blocked"] });
    expect(text).toContain('"visible"');
    expect(text).not.toContain('"blocked"');
  });

  it("without permitted rooms it does not ask the index at all", async () => {
    const calls: Record<string, unknown>[] = [];
    const stream = await startExport(deps(pagedClient(oneDoc, calls)), {
      user: user([]),
      request: {},
      format: "csv",
    });
    const text = await collect(stream);
    expect(calls).toHaveLength(0);
    expect(stream.total).toBe(0);
    expect(text.split("\r\n").filter((line) => line.length > 0)).toHaveLength(1);
  });
});

describe("export as Markdown and JSON", () => {
  it("writes a table with escaped pipes and escaped HTML", async () => {
    const docs: Doc[] = [
      { ...(oneDoc[0] as Doc), msg: "a | b <script>alert(1)</script>" },
    ];
    const { text } = await exportOf(docs, "md", { language: "de" });
    expect(text.split("\n")[0]).toBe("| Zeit | Raum | Person | Text | Kennung | Link |");
    expect(text.split("\n")[1]).toBe("| --- | --- | --- | --- | --- | --- |");
    const row = text.split("\n")[2] ?? "";
    expect(row).toContain("a \\| b");
    expect(row).toContain("&lt;script&gt;");
    expect(row).not.toContain("<script>");
  });

  it("defuses link and image syntax so the table smuggles no links", async () => {
    // Finding of the security check: escapeHtml covers & < > " ' but not
    // the brackets. A text "[Click](https://foreign.example)" would come out
    // unchanged and would be a clickable link with a freely chosen text in every
    // Markdown viewer.
    const docs: Doc[] = [
      { ...(oneDoc[0] as Doc), msg: "[Click](https://foreign.example/x) ![Image](https://foreign.example/p.png)" },
    ];
    const { text } = await exportOf(docs, "md", { language: "de" });
    expect(text).toContain("\\[Click\\]");
    expect(text).toContain("\\[Image\\]");
    expect(text).not.toContain("[Click](");
  });

  it("replaces line breaks with a space so the row stays one row", async () => {
    const docs: Doc[] = [{ ...(oneDoc[0] as Doc), msg: "first\nsecond" }];
    const { text } = await exportOf(docs, "md");
    expect(text.trimEnd().split("\n")).toHaveLength(3);
    expect(text).toContain("first second");
  });

  it("names the limit under the table, in English as in German", async () => {
    const docs: Doc[] = Array.from({ length: EXPORT_MAX_ROWS + 1 }, (_unused, index) => ({
      ...(oneDoc[0] as Doc),
      id: `msg-${String(index).padStart(5, "0")}`,
      ts: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    }));
    const german = await exportOf(docs, "md", { language: "de" });
    expect(german.text).toContain(`**Hinweis:** ${EXPORT_MAX_ROWS + 1} Treffer insgesamt`);
    const english = await exportOf(docs, "md", { language: "en" });
    expect(english.text).toContain(`**Note:** ${EXPORT_MAX_ROWS + 1} hits in total`);
  });

  it("delivers JSON with frame, rows and limit note", async () => {
    const { text } = await exportOf(oneDoc, "json");
    const body = JSON.parse(text) as {
      total: number;
      limit: number;
      truncated: boolean;
      rows: Array<Record<string, string>>;
    };
    expect(body.total).toBe(1);
    expect(body.limit).toBe(EXPORT_MAX_ROWS);
    expect(body.truncated).toBe(false);
    expect(body.rows).toEqual([
      {
        ts: "2026-12-01T09:00:00.000Z",
        room: "mrs-own-channel",
        person: "tester",
        text: "Invoice 4711",
        id: "msg-1",
        link: "/channel/mrs-own-channel?msg=msg-1",
      },
    ]);
  });
});

describe("export: page cap", () => {
  it("stops after twenty fetches and says that rows are missing", async () => {
    // An index that always delivers full pages whose rows all fail the
    // row check: without a cap the loop would run until the
    // index is exhausted. The cap does not hang on the assumption that the
    // query delivers as many rows as it reports.
    let calls = 0;
    const client: SearchClient = {
      search: async () => {
        calls += 1;
        const hits = Array.from({ length: 500 }, (_unused, index) => ({
          _id: `foreign-${calls}-${index}`,
          _source: { id: `foreign-${calls}-${index}`, rid: "room-foreign", ts: "2026-12-01T09:00:00.000Z", msg: "x" },
          sort: [`2026-12-01T09:00:00.000Z`, `foreign-${calls}-${index}`],
        }));
        return { body: { hits: { total: { value: 100_000 }, hits } } };
      },
    };
    const stream = await startExport(deps(client), {
      user: user(["room-a"]),
      request: {},
      format: "csv",
      language: "de",
    });
    const text = await collect(stream);
    expect(calls).toBe(20);
    expect(stream.written).toBe(0);
    expect(stream.truncated).toBe(true);
    expect(text).toContain("# Hinweis: 100000 Treffer insgesamt, ausgegeben wurden 0");
  });
});

describe("export: file and outage", () => {
  const routeAuthFetch: FetchLike = async () => ({
    status: 200,
    json: async () => ({ success: true, _id: "user-1", username: "mira", roles: ["user"] }),
  });

  it("names type and file name with a timestamp", async () => {
    const { stream } = await exportOf(oneDoc, "csv");
    expect(stream.contentType).toBe("text/csv; charset=utf-8");
    expect(stream.filename).toMatch(/^hits-\d{8}-\d{4}\.csv$/);
    const markdown = await exportOf(oneDoc, "md");
    expect(markdown.stream.filename).toMatch(/\.md$/);
    expect(markdown.stream.contentType).toBe("text/markdown; charset=utf-8");
  });

  it("aborts the answer when the index fails in the middle of the stream", async () => {
    // Measured (03.12.2026): Fastify destroys the connection instead of sending a
    // partial stream that looks complete. The browser thus reports the
    // download as failed, and the footer says so — half a file
    // cannot be taken for a whole one.
    let calls = 0;
    const client: SearchClient = {
      search: async () => {
        calls += 1;
        if (calls > 1) throw new Error("connect ECONNREFUSED 10.0.0.1:9200");
        const hits = Array.from({ length: 500 }, (_unused, index) => ({
          _id: `m-${index}`,
          _source: { id: `m-${index}`, rid: "room-a", ts: "2026-12-01T09:00:00.000Z", msg: `row ${index}` },
          sort: ["2026-12-01T09:00:00.000Z", `m-${index}`],
        }));
        return { body: { hits: { total: { value: 900 }, hits } } };
      },
    };
    const auth = new AuthService({
      rcApiUrl: "http://rc.invalid",
      subscriptions: { roomsFor: async () => new Set(["room-a"]) },
      cacheSeconds: 0,
      fetchImpl: routeAuthFetch,
    });
    const app = Fastify();
    registerSearchRoutes(app, {
      basePath: "/rc-search",
      auth,
      client,
      alias: "test",
      config,
    });
    await expect(
      app.inject({
        method: "POST",
        url: "/rc-search/api/search/export",
        payload: { "q": "x" },
        headers: { "x-user-id": "user-1", "x-auth-token": "good" },
      }),
    ).rejects.toThrow(/destroyed before completion/);
    await app.close();
  });

  it("turns an outage of the index into a 503 without a body", async () => {
    const client: SearchClient = {
      search: async () => {
        throw new Error("connect ECONNREFUSED 10.0.0.1:9200");
      },
    };
    const failure = startExport(deps(client), { user: user(["room-a"]), request: {}, format: "csv" });
    await expect(failure).rejects.toBeInstanceOf(HttpError);
    await expect(failure).rejects.toMatchObject({ statusCode: 503 });
  });
});

describe("parameters of the export endpoint", () => {
  it("takes the filters of the search and defaults to csv", () => {
    const parsed = parseExportRequest({ q: "invoice", rooms: "room-a", sort: "newest" });
    expect(parsed.format).toBe("csv");
    expect(parsed.language).toBe("en");
    expect(parsed.request.q).toBe("invoice");
    expect(parsed.request.rooms).toEqual(["room-a"]);
  });

  it("rejects an unknown format, a foreign language and a page size", () => {
    expect(() => parseExportRequest({ format: "xml" })).toThrow(HttpError);
    expect(() => parseExportRequest({ language: "fr" })).toThrow(HttpError);
    // `size` and `cursor` belong to the page display, not to the export: swallowing
    // them silently would mean delivering a different file than requested.
    expect(() => parseExportRequest({ size: "10" })).toThrow(HttpError);
    expect(() => parseExportRequest({ cursor: "abc" })).toThrow(HttpError);
  });
});

describe("Route POST /api/search/export", () => {
  const authFetch: FetchLike = async () => ({
    status: 200,
    json: async () => ({ success: true, _id: "user-1", username: "mira", roles: ["user"] }),
  });

  function buildApp(client: SearchClient) {
    const auth = new AuthService({
      rcApiUrl: "http://rc.invalid",
      subscriptions: { roomsFor: async () => new Set(["room-a"]) },
      cacheSeconds: 0,
      fetchImpl: authFetch,
    });
    const app = Fastify();
    registerSearchRoutes(app, { basePath: "/rc-search", auth, client, alias: "test", config });
    return app;
  }

  it("without login the route answers 401", async () => {
    const app = buildApp(pagedClient(oneDoc));
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/search/export",
      payload: { "q": "invoice" },
    });
    expect(response.statusCode).toBe(401);
    await app.close();
  });

  it("delivers the file as an attachment with type, name and hit count", async () => {
    const app = buildApp(pagedClient(oneDoc));
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/search/export",
      payload: { "q": "invoice", format: "csv", language: "de" },
      headers: { "x-user-id": "user-1", "x-auth-token": "good" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toMatch(/^text\/csv/);
    expect(response.headers["content-disposition"]).toMatch(/^attachment; filename="treffer-\d{8}-\d{4}\.csv"$/);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["x-export-total"]).toBe("1");
    expect(response.headers["x-export-limit"]).toBe(String(EXPORT_MAX_ROWS));
    expect(response.body).toContain("Invoice 4711");
    await app.close();
  });

  it("rejects a page pointer with 400", async () => {
    const app = buildApp(pagedClient(oneDoc));
    const response = await app.inject({
      method: "POST",
      url: "/rc-search/api/search/export",
      payload: { "q": "invoice", cursor: "abc" },
      headers: { "x-user-id": "user-1", "x-auth-token": "good" },
    });
    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it("counts as one search and has its own cap for the work", async () => {
    // 5000 rows are ten fetches at the index. For the search the export is ONE
    // request; in addition an own counter caps the work, otherwise it would be
    // a tenfold amplifier.
    const app = buildApp(pagedClient(oneDoc));
    const headers = { "x-user-id": "user-1", "x-auth-token": "good" };
    for (let index = 0; index < 6; index += 1) {
      const response = await app.inject({
        method: "POST",
        url: "/rc-search/api/search/export",
        payload: { "q": "x" },
        headers,
      });
      expect(response.statusCode, `Export ${index + 1}`).toBe(200);
    }
    const blocked = await app.inject({
      method: "POST",
      url: "/rc-search/api/search/export",
      payload: { "q": "x" },
      headers,
    });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().message).toMatch(/too many exports/i);
    await app.close();
  });

  it("consumes the search quota of the person as well", async () => {
    // The card wants the export counted as one search. After 120 searches
    // the quota of the minute is used up, so the export answers with
    // 429 as well — it has no second bucket.
    const app = buildApp(pagedClient(oneDoc));
    const headers = { "x-user-id": "user-1", "x-auth-token": "good" };
    for (let index = 0; index < 120; index += 1) {
      const response = await app.inject({
        method: "POST",
        url: "/rc-search/api/search",
        payload: { "q": "x" },
        headers,
      });
      expect(response.statusCode).toBe(200);
    }
    const blocked = await app.inject({
      method: "POST",
      url: "/rc-search/api/search/export",
      payload: { "q": "x" },
      headers,
    });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().message).toMatch(/too many search requests/i);
    await app.close();
  });
});

describe("export and nearness boost (K-051)", () => {
  const nearDocs: Doc[] = [
    { id: "a1", ts: "2026-05-02T10:00:00.000Z", rid: "room-a", u_id: "u2", u_username: "kai", msg: "invoice invoice" },
    { id: "b9", ts: "2026-05-02T10:00:00.000Z", rid: "room-a", u_id: "u2", u_username: "kai", msg: "invoice invoice" },
  ];

  it("the export query carries the same nearness boost as the list", async () => {
    const calls: Record<string, unknown>[] = [];
    const base = pagedClient(nearDocs, calls);
    // The nearness query (size 0 + aggs) gets its own answer; the
    // data page is still answered by the paged client.
    const client: SearchClient = {
      search: async ({ index, body }) => {
        if (body.aggs !== undefined) {
          calls.push(body);
          return { body: { aggregations: { rooms: { buckets: [{ key: "room-a" }] } } } };
        }
        return base.search({ index, body });
      },
    };
    const stream = await startExport(
      { client, alias: "test-export-nearness", config: { ...config, nearnessWeight: 0.1 } },
      { user: user(["room-a"]), request: { q: "invoice", sort: "relevance" }, format: "csv" },
    );
    await collect(stream);
    const data = calls.find((body) => body.aggs === undefined);
    expect(data).toBeDefined();
    const json = JSON.stringify(data);
    expect(json).toContain("constant_score");
    expect(json).toContain('"boost":0.1');
    expect(json).toContain('"u_id":"user-1"');
    expect(json).toContain('"minimum_should_match":0');
  });
});
