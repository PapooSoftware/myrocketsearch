// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Agent tools (Plan Task 7.2). All read-only, all with the user context of
 * the asking person: the search gets a restricted context in which direct
 * messages are not even contained.
 */

import { describe, expect, it } from "vitest";
import type { UserContext } from "../../src/auth/user.ts";
import { HttpError } from "../../src/http/errors.ts";
import type { ContextMessage, ContextResult } from "../../src/search/context.ts";
import type { RoomHit, SearchHit, SearchRequest, SearchResponse } from "../../src/search/query.ts";
import type { QueryWarning } from "../../src/search/warnings.ts";
import { createTools, plainText, TOOL_DEFINITIONS, toolDefinitions, type ToolContext } from "../../src/agent/tools.ts";
import type { RoomInfo } from "../../src/rooms/routes.ts";

const user: UserContext = {
  userId: "u1",
  username: "mira",
  roles: ["user"],
  // The caller already passes the restricted context (without direct messages).
  allowedRoomIds: new Set(["channel"]),
};

function hit(id: string, overrides: Partial<SearchHit> = {}): SearchHit {
  return {
    id,
    rid: "channel",
    roomName: "Channel",
    roomType: "c",
    author: { username: "mira" },
    ts: "2026-11-28T10:00:00.000Z",
    snippet: "The <mark>invoice</mark> 4711 is paid.",
    hasFile: false,
    isThreadReply: false,
    ...overrides,
  };
}

function answer(
  hits: SearchHit[],
  total = hits.length,
  roomHits?: RoomHit[],
  warnings: QueryWarning[] = [],
): SearchResponse {
  return {
    total,
    hits,
    ...(roomHits !== undefined ? { roomHits } : {}),
    facets: { rooms: [], authors: [] },
    warnings,
    tookMs: 3,
  };
}

function roomHit(overrides: Partial<RoomHit> = {}): RoomHit {
  return {
    rid: "accounting-1",
    roomName: "Accounting",
    roomType: "c",
    snippet: "Topic: <mark>invoice</mark> run and annual report",
    field: "topic",
    ...overrides,
  };
}

interface Captured {
  searches: Array<{ user: UserContext; request: SearchRequest }>;
  contexts: Array<{ messageId: string; before: number; after: number }>;
  threads: Array<{ tmid: string; limit: number }>;
  rooms: Array<{ query: string; limit: number }>;
}

function engine(
  overrides: Partial<ToolContext> & { hits?: SearchHit[]; roomHits?: RoomHit[]; warnings?: QueryWarning[] } = {},
): {
  tools: ReturnType<typeof createTools>;
  captured: Captured;
} {
  const captured: Captured = { searches: [], contexts: [], threads: [], rooms: [] };
  const tools = createTools({
    user,
    perform: async (scoped, request) => {
      captured.searches.push({ user: scoped, request });
      return answer(overrides.hits ?? [], (overrides.hits ?? []).length, overrides.roomHits, overrides.warnings);
    },
    context: async (options): Promise<ContextResult> => {
      captured.contexts.push({ messageId: options.messageId, before: options.before, after: options.after });
      if (options.messageId === "foreign") throw new HttpError(404, "Message not found.", "message_not_found");
      const message: ContextMessage = { id: options.messageId, rid: "channel", ts: "2026-11-28T10:00:00.000Z", text: "Text", author: { username: "mira" } };
      return { message, before: [], after: [] };
    },
    thread: async (scoped, tmid, limit) => {
      captured.threads.push({ tmid, limit });
      if (tmid === "foreign") throw new HttpError(404, "Message not found.", "message_not_found");
      return [{ id: "m1", rid: "channel", ts: "2026-11-28T10:00:00.000Z", text: "Answer", author: { username: "mira" }, tmid }];
    },
    rooms: async (scoped, query, limit): Promise<RoomInfo[]> => {
      captured.rooms.push({ query, limit });
      return [
        { id: "channel", name: "Channel", type: "c" },
        { id: "direct", name: "Direct", type: "d" },
      ];
    },
    maxMessages: 5,
    ...overrides,
  });
  return { tools, captured };
}

function parse(content: string): Array<{ n: number; id: string; text: string; room?: string }> {
  return (JSON.parse(content) as { messages: Array<{ n: number; id: string; text: string; room?: string }> }).messages;
}

describe("Tools: search", () => {
  it("searches with the restricted context and numbers the hits", async () => {
    const { tools, captured } = engine({ hits: [hit("m1"), hit("m2")] });
    const result = await tools.execute("search_messages", JSON.stringify({ q: "Invoice" }));
    expect(result.ok).toBe(true);
    expect(captured.searches).toHaveLength(1);
    expect([...(captured.searches[0]?.user.allowedRoomIds ?? [])]).toEqual(["channel"]);
    expect(captured.searches[0]?.request.q).toBe("Invoice");
    const messages = parse(result.content);
    expect(messages.map((entry) => [entry.n, entry.id])).toEqual([
      [1, "m1"],
      [2, "m2"],
    ]);
  });

  it("delivers plain text, no HTML marks from the snippet", async () => {
    const { tools } = engine({ hits: [hit("m1")] });
    const result = await tools.execute("search_messages", JSON.stringify({ q: "Invoice" }));
    const text = parse(result.content)[0]?.text ?? "";
    expect(text).toBe("The invoice 4711 is paid.");
    expect(result.content).not.toContain("<mark>");
  });

  it("maps room names onto the search syntax instead of guessing room IDs", async () => {
    const { tools, captured } = engine();
    await tools.execute("search_messages", JSON.stringify({ q: "Invoice", rooms: ["Accounting"] }));
    expect(captured.searches[0]?.request.q).toBe('Invoice in:Accounting');
  });

  it("rejects a search query that is too long instead of giving it to OpenSearch", async () => {
    const { tools, captured } = engine();
    const result = await tools.execute("search_messages", JSON.stringify({ q: "x".repeat(513) }));
    expect(result.ok).toBe(false);
    expect(result.content).toMatch(/512|too long/i);
    expect(captured.searches).toHaveLength(0);
  });

  it("rejects more than 50 room names instead of building 50 clauses from them", async () => {
    const { tools, captured } = engine();
    const rooms = Array.from({ length: 51 }, (_, index) => `room-${index}`);
    const result = await tools.execute("search_messages", JSON.stringify({ q: "Invoice", rooms }));
    expect(result.ok).toBe(false);
    expect(result.content).toMatch(/50/);
    expect(captured.searches).toHaveLength(0);
  });

  it("has narrows the search to messages with an attachment", async () => {
    const { tools, captured } = engine();
    await tools.execute("search_messages", JSON.stringify({ q: "Invoice", has: ["file"] }));
    expect(captured.searches[0]?.request.has).toEqual(["file"]);
  });

  it("limits the number of hits to the context budget", async () => {
    const { tools, captured } = engine();
    await tools.execute("search_messages", JSON.stringify({ q: "Invoice", limit: 100 }));
    expect(captured.searches[0]?.request.size).toBeLessThanOrEqual(5);
  });

  it("names in the status line what was searched for", async () => {
    const { tools } = engine({ hits: [hit("m1")] });
    const result = await tools.execute("search_messages", JSON.stringify({ q: "Invoice" }));
    expect(result.summary).toContain("Invoice");
    expect(result.summary).toContain("1");
  });

  it("counts messages and rooms separately in the status line, not as hits", async () => {
    // Since K-070 the search also delivers room rows; "hits" read like a
    // joint number although it only counts messages (K-079).
    const { tools } = engine({ hits: [hit("m1"), hit("m2")], roomHits: [roomHit()] });
    const result = await tools.execute("search_messages", JSON.stringify({ q: "Invoice" }));
    expect(result.summary).toBe('Search for "Invoice": 2 messages · 1 room');
  });

  it("says 'no messages' instead of '0 hits' for a search that only hits rooms", async () => {
    const { tools } = engine({ roomHits: [roomHit(), roomHit({ rid: "accounting-2" })] });
    const result = await tools.execute("search_messages", JSON.stringify({ q: "annual report" }));
    expect(result.summary).toBe('Search for "annual report": no messages · 2 rooms');
    expect(parse(result.content)).toEqual([]);
    expect(JSON.parse(result.content).rooms).toHaveLength(2);
  });

  it("counts the same message only once, even if two searches deliver it", async () => {
    const { tools } = engine({ hits: [hit("m1")] });
    await tools.execute("search_messages", JSON.stringify({ q: "Invoice" }));
    const second = await tools.execute("search_messages", JSON.stringify({ q: "paid" }));
    expect(parse(second.content)[0]?.n).toBe(1);
    expect(tools.delivered).toHaveLength(1);
  });
});

describe("Tools: context, thread, rooms", () => {
  it("a context for a foreign message becomes a tool error, not an exception", async () => {
    const { tools } = engine();
    const result = await tools.execute("get_context", JSON.stringify({ message_id: "foreign" }));
    expect(result.ok).toBe(false);
    expect(result.content).toMatch(/not found/i);
  });

  it("get_context passes the range bounds on and delivers the neighbours", async () => {
    const { tools, captured } = engine();
    const result = await tools.execute("get_context", JSON.stringify({ message_id: "m1", before: 3, after: 7 }));
    expect(result.ok).toBe(true);
    expect(captured.contexts[0]).toEqual({ messageId: "m1", before: 3, after: 7 });
    expect(parse(result.content).map((entry) => entry.id)).toContain("m1");
  });

  it("get_thread asks for at most the context budget", async () => {
    const { tools, captured } = engine();
    const result = await tools.execute("get_thread", JSON.stringify({ tmid: "m1", limit: 500 }));
    expect(result.ok).toBe(true);
    expect(captured.threads[0]?.tmid).toBe("m1");
    expect(captured.threads[0]?.limit).toBeLessThanOrEqual(5);
  });

  it("get_thread of a foreign message becomes a tool error", async () => {
    const { tools } = engine();
    const result = await tools.execute("get_thread", JSON.stringify({ tmid: "foreign" }));
    expect(result.ok).toBe(false);
    expect(result.content).toMatch(/not found/i);
  });

  it("list_rooms delivers only rooms the agent may see", async () => {
    const { tools } = engine();
    const result = await tools.execute("list_rooms", JSON.stringify({ q: "" }));
    expect(result.ok).toBe(true);
    const rooms = (JSON.parse(result.content) as { rooms: Array<{ id: string }> }).rooms;
    expect(rooms.map((room) => room.id)).toEqual(["channel"]);
  });

  it("a failure of the room list becomes a tool error, not an abort", async () => {
    const { tools } = engine({
      rooms: async () => {
        throw new Error("MongoDB gone");
      },
    });
    const result = await tools.execute("list_rooms", JSON.stringify({ q: "" }));
    expect(result.ok).toBe(false);
    expect(result.content).toMatch(/not available/i);
  });
});

describe("Tools: inputs", () => {
  it("an unknown tool is rejected, not executed", async () => {
    const { tools } = engine();
    const result = await tools.execute("delete_messages", JSON.stringify({}));
    expect(result.ok).toBe(false);
    expect(result.content).toMatch(/unknown/i);
  });

  it("unreadable arguments yield a tool error with a hint", async () => {
    const { tools } = engine();
    const result = await tools.execute("search_messages", "{no json");
    expect(result.ok).toBe(false);
    expect(result.content).toMatch(/JSON|arguments/i);
  });

  it("a missing required field yields a tool error", async () => {
    const { tools } = engine();
    const result = await tools.execute("search_messages", JSON.stringify({}));
    expect(result.ok).toBe(false);
    expect(result.content).toMatch(/q/);
  });

  it("describes the four tools as read-only functions", () => {
    const { tools } = engine();
    expect(tools.definitions.map((tool) => tool.name).sort()).toEqual([
      "get_context",
      "get_thread",
      "list_rooms",
      "search_messages",
    ]);
    for (const tool of tools.definitions) {
      expect(tool.description.length).toBeGreaterThan(10);
      expect(tool.parameters.type).toBe("object");
    }
  });
});

describe("plainText", () => {
  it("removes highlights and resolves masking", () => {
    expect(plainText("a &lt;b&gt; <mark>c</mark> &amp; &quot;d&quot;")).toBe('a <b> c & "d"');
  });

  it("also resolves the numeric entities of the highlighter (K-055)", () => {
    // The snippet now comes from OpenSearch, and its masking writes quotes
    // and slash numerically (&#x27;, &#x2F;). An agent that reads "&#x27;"
    // sees an artefact instead of the message.
    expect(plainText("here is &#x27;quoted&#x27; &amp; a path a&#x2F;b")).toBe("here is 'quoted' & a path a/b");
    expect(plainText("number &#38; character &#x3C;")).toBe("number & character <");
  });

  it("a string that looks like an entity stays text", () => {
    // The highlighter masks the ampersand itself, which is why the snippet
    // says "&amp;#x110000;" — no character may come out of that.
    expect(plainText("that is how &amp;#x110000; stands there")).toBe("that is how &#x110000; stands there");
  });
});

describe("Tools: context of the current search (K-031)", () => {
  it("numbers given messages from 1 and counts them as delivered", async () => {
    const { tools } = engine();
    const seeded = tools.seed([
      { id: "ctx-1", rid: "channel", author: "mira", ts: "2026-11-28T10:00:00.000Z", text: "From the context" },
      { id: "ctx-2", rid: "channel", text: "Another one" },
    ]);

    expect(seeded.map((message) => message.n)).toEqual([1, 2]);
    expect(tools.delivered.map((message) => message.id)).toEqual(["ctx-1", "ctx-2"]);
  });

  it("a later search hit gets the next number", async () => {
    const { tools } = engine({ hits: [hit("m1")] });
    tools.seed([{ id: "ctx-1", rid: "channel", text: "From the context" }]);
    const result = await tools.execute("search_messages", JSON.stringify({ q: "Invoice" }));

    expect(parse(result.content).map((entry) => [entry.n, entry.id])).toEqual([[2, "m1"]]);
    expect(tools.delivered.map((message) => message.id)).toEqual(["ctx-1", "m1"]);
  });

  it("the same message keeps its number, also as context", async () => {
    const { tools } = engine({ hits: [hit("m1")] });
    tools.seed([{ id: "m1", rid: "channel", text: "From the context" }]);
    const result = await tools.execute("search_messages", JSON.stringify({ q: "Invoice" }));

    expect(parse(result.content).map((entry) => [entry.n, entry.id])).toEqual([[1, "m1"]]);
    expect(tools.delivered).toHaveLength(1);
  });
});

/**
 * Citation name (K-044).
 *
 * The citation line used to carry the username at all times. It now follows
 * the same rule as the hit line: the name the service decided on.
 */
describe("Citation names the decided name (K-044)", () => {
  function authorOf(content: string): unknown {
    return (JSON.parse(content) as { messages: Array<{ author?: string }> }).messages[0]?.author;
  }

  it("a hit with a name yields a citation with that name", async () => {
    const { tools } = engine({ hits: [hit("m1", { author: { username: "mira", name: "Mira Muster" } })] });
    const result = await tools.execute("search_messages", JSON.stringify({ q: "Invoice" }));
    expect(authorOf(result.content)).toBe("Mira Muster");
  });

  it("a hit without a name yields a citation with the username", async () => {
    const { tools } = engine({ hits: [hit("m1", { author: { username: "mira" } })] });
    const result = await tools.execute("search_messages", JSON.stringify({ q: "Invoice" }));
    expect(authorOf(result.content)).toBe("mira");
  });

  it("a context message with a name yields a citation with that name", async () => {
    const { tools } = engine({
      context: async () => ({
        message: {
          id: "m1",
          rid: "channel",
          ts: "2026-11-28T10:00:00.000Z",
          text: "Text",
          author: { username: "tom", name: "Tom Beispiel" },
        },
        before: [],
        after: [],
      }),
    });
    const result = await tools.execute("get_context", JSON.stringify({ message_id: "m1" }));
    expect(authorOf(result.content)).toBe("Tom Beispiel");
  });
});

/**
 * The filterable username stays on the citation (finding of the follow-up review,
 * K-044).
 *
 * `author` carries the displayed name; `author_username` carries the exact
 * value the `authors` filter expects. Without it the model would have to return
 * a displayed name, and the follow-up search would hit
 * possibly foreign accounts via `u_name`.
 */
describe("Citation carries the filterable username (K-044)", () => {
  function first(content: string): { author?: string; author_username?: string } {
    return (JSON.parse(content) as { messages: Array<{ author?: string; author_username?: string }> }).messages[0] ?? {};
  }

  it("names the display name and the username separately", async () => {
    const { tools } = engine({ hits: [hit("m1", { author: { username: "mira", name: "Mira Muster" } })] });
    const result = await tools.execute("search_messages", JSON.stringify({ q: "Invoice" }));
    expect(first(result.content)).toMatchObject({ author: "Mira Muster", author_username: "mira" });
  });

  it("also from the context", async () => {
    const { tools } = engine({
      context: async () => ({
        message: {
          id: "m1",
          rid: "channel",
          ts: "2026-11-28T10:00:00.000Z",
          text: "Text",
          author: { username: "tom", name: "Tom Beispiel" },
        },
        before: [],
        after: [],
      }),
    });
    const result = await tools.execute("get_context", JSON.stringify({ message_id: "m1" }));
    expect(first(result.content)).toMatchObject({ author: "Tom Beispiel", author_username: "tom" });
  });
});

/**
 * The full search capability (K-075).
 *
 * The card wants ONE tool with all possibilities: the missing parameters go to
 * the same search the UI uses, and the room rows (K-047) come along as their own
 * section. The operators are not interpreted a second time — `parseQuery` stays
 * the only place, as it already is with `rooms` → its `in` operator.
 */
describe("Tools: full search capability (K-075)", () => {
  function body(content: string): Record<string, unknown> {
    return JSON.parse(content) as Record<string, unknown>;
  }

  it("has passes the kind of attachment to the search unchanged", async () => {
    const { tools, captured } = engine();
    const result = await tools.execute("search_messages", JSON.stringify({ q: "Invoice", has: ["image"] }));
    expect(result.ok).toBe(true);
    expect(captured.searches[0]?.request.has).toEqual(["image"]);
  });

  it("has also takes the German values of the search line", async () => {
    const { tools, captured } = engine();
    await tools.execute("search_messages", JSON.stringify({ q: "Invoice", has: ["bild", "datei"] })); // lang-de
    expect(captured.searches[0]?.request.has).toEqual(["bild", "datei"]); // lang-de
  });

  it("rejects an unknown kind in has instead of searching unfiltered", async () => {
    const { tools, captured } = engine();
    const result = await tools.execute("search_messages", JSON.stringify({ q: "Invoice", has: ["bogus"] }));
    expect(result.ok).toBe(false);
    expect(result.content).toMatch(/file|link|image|video/);
    expect(captured.searches).toHaveLength(0);
  });

  it("mentions goes to the search as an operator of the search line", async () => {
    const { tools, captured } = engine();
    await tools.execute("search_messages", JSON.stringify({ q: "Invoice", mentions: ["mira"] }));
    expect(captured.searches[0]?.request.q).toBe("Invoice mentions:mira");
  });

  it("rejects a mentions value that would split the search line", async () => {
    const { tools, captured } = engine();
    const result = await tools.execute("search_messages", JSON.stringify({ q: "Invoice", mentions: ["mira tom"] }));
    expect(result.ok).toBe(false);
    expect(captured.searches).toHaveLength(0);
  });

  it("pinned goes to the search as is:pinned", async () => {
    const { tools, captured } = engine();
    await tools.execute("search_messages", JSON.stringify({ q: "Invoice", pinned: true }));
    expect(captured.searches[0]?.request.q).toBe("Invoice is:pinned");
  });

  it("on sets the single day as an operator and also takes the German notation", async () => {
    const { tools, captured } = engine();
    await tools.execute("search_messages", JSON.stringify({ q: "Invoice", on: "15.03.2026" }));
    expect(captured.searches[0]?.request.q).toBe("Invoice on:2026-03-15");
  });

  it("rejects an invalid on instead of silently losing the filter", async () => {
    const { tools, captured } = engine();
    const result = await tools.execute("search_messages", JSON.stringify({ q: "Invoice", on: "sometime" }));
    expect(result.ok).toBe(false);
    expect(result.content).toMatch(/on|date/i);
    expect(captured.searches).toHaveLength(0);
  });

  it("sort goes to the search as a sorting", async () => {
    const { tools, captured } = engine();
    await tools.execute("search_messages", JSON.stringify({ q: "Invoice", sort: "oldest" }));
    expect(captured.searches[0]?.request.sort).toBe("oldest");
  });

  it("rejects an unknown sorting", async () => {
    const { tools, captured } = engine();
    const result = await tools.execute("search_messages", JSON.stringify({ q: "Invoice", sort: "random" }));
    expect(result.ok).toBe(false);
    expect(result.content).toMatch(/relevance|newest|oldest/);
    expect(captured.searches).toHaveLength(0);
  });

  it("timeZone goes to the search so that day boundaries apply in the person's zone", async () => {
    const { tools, captured } = engine();
    await tools.execute("search_messages", JSON.stringify({ q: "Invoice", timeZone: "Europe/Berlin" }));
    expect(captured.searches[0]?.request.timeZone).toBe("Europe/Berlin");
  });

  it("an unknown zone is no error but the fallback to UTC", async () => {
    const { tools, captured } = engine();
    const result = await tools.execute("search_messages", JSON.stringify({ q: "Invoice", timeZone: "Mars/Olympus" }));
    expect(result.ok).toBe(true);
    expect(captured.searches[0]?.request.timeZone).toBeUndefined();
  });

  it("all new filters stand in ONE call, not in several searches", async () => {
    const { tools, captured } = engine();
    await tools.execute(
      "search_messages",
      JSON.stringify({
        q: "Invoice",
        mentions: ["mira"],
        pinned: true,
        on: "2026-03-15",
        has: ["link"],
        sort: "newest",
        timeZone: "Europe/Berlin",
        rooms: ["Accounting"],
      }),
    );
    expect(captured.searches).toHaveLength(1);
    const request = captured.searches[0]?.request;
    expect(request?.q).toBe("Invoice mentions:mira is:pinned on:2026-03-15 in:Accounting");
    expect(request?.has).toEqual(["link"]);
    expect(request?.sort).toBe("newest");
    expect(request?.timeZone).toBe("Europe/Berlin");
  });

  it("delivers room hits as their own section next to the messages", async () => {
    const { tools } = engine({ hits: [hit("m1")], roomHits: [roomHit()] });
    const result = await tools.execute("search_messages", JSON.stringify({ q: "Invoice" }));
    expect(result.ok).toBe(true);
    const parsed = body(result.content);
    expect(parsed.messages).toHaveLength(1);
    expect(parsed.rooms).toEqual([
      {
        id: "accounting-1",
        name: "Accounting",
        type: "c",
        text: "Topic: invoice run and annual report",
        field: "topic",
      },
    ]);
    // The snippet comes as plain text, not as the highlighter's HTML.
    expect(result.content).not.toContain("<mark>");
  });

  it("no empty field arises without room hits", async () => {
    const { tools } = engine({ hits: [hit("m1")] });
    const result = await tools.execute("search_messages", JSON.stringify({ q: "Invoice" }));
    expect("rooms" in body(result.content)).toBe(false);
  });

  it("a question about a channel names the room in the result and in the status line", async () => {
    const { tools, captured } = engine({ hits: [], roomHits: [roomHit()] });
    const result = await tools.execute("search_messages", JSON.stringify({ q: "campaigns" }));
    expect(captured.searches).toHaveLength(1);
    expect(result.content).toContain("Accounting");
    expect(result.summary).toContain("room");
  });

  it("permission probe: the search receives the restricted user context unchanged", async () => {
    // The tool opens no room: it passes on exactly the context the caller has
    // already shrunk to the permitted rooms. The room rows arise in the same
    // search and thus inherit its cut.
    const { tools, captured } = engine({ roomHits: [roomHit()] });
    await tools.execute(
      "search_messages",
      JSON.stringify({ q: "Invoice", mentions: ["mira"], has: ["link"], pinned: true, on: "2026-03-15" }),
    );
    expect(captured.searches).toHaveLength(1);
    expect(captured.searches[0]?.user).toBe(user);
    expect([...(captured.searches[0]?.user.allowedRoomIds ?? [])]).toEqual(["channel"]);
  });

  it("has_file from an older prompt still filters for attachments", async () => {
    // The field is no longer in the tool description; a stored system prompt
    // may still name it. Without this path the tool would silently deliver the
    // unfiltered set, and the model would take it for attachments.
    const { tools, captured } = engine();
    const result = await tools.execute("search_messages", JSON.stringify({ q: "Invoice", has_file: true }));
    expect(result.ok).toBe(true);
    expect(captured.searches[0]?.request.has).toEqual(["file"]);
  });

  it("warnings of the search line go to the model instead of silently disappearing", async () => {
    // The description now names eleven operators; a typo in one of them is
    // turned into text by parseQuery and the search finds nothing. Without the
    // warning the model only sees "no messages" and tells that there was nothing.
    const { tools } = engine({
      warnings: [{ code: "unknown_value_as_text", params: { value: "pinnd", key: "is", token: "is:pinnd" } }],
    });
    const result = await tools.execute("search_messages", JSON.stringify({ q: "Invoice is:pinnd" }));
    expect(result.ok).toBe(true);
    expect(result.content).toContain("is:pinnd");
  });

  it("no empty field arises without warnings", async () => {
    const { tools } = engine();
    const result = await tools.execute("search_messages", JSON.stringify({ q: "Invoice" }));
    expect("warnings" in body(result.content)).toBe(false);
  });

  it("a room name with a space or a quotation mark is rejected", async () => {
    // Both split the search line: `in:Accounting Team` would become the room
    // `Accounting` and the search word `Team` — a silent filter loss.
    const { tools, captured } = engine();
    for (const room of ["Accounting Team", 'Accounting"']) {
      const result = await tools.execute("search_messages", JSON.stringify({ q: "Invoice", rooms: [room] }));
      expect(result.ok, room).toBe(false);
      expect(result.content).toMatch(/room/i);
    }
    expect(captured.searches).toHaveLength(0);
  });

  it("mentions takes usernames with an umlaut", async () => {
    const { tools, captured } = engine();
    const result = await tools.execute("search_messages", JSON.stringify({ q: "Invoice", mentions: ["müller"] })); // lang-de
    expect(result.ok).toBe(true);
    expect(captured.searches[0]?.request.q).toBe("Invoice mentions:müller"); // lang-de
  });

  it("rejects a mentions value over 200 characters", async () => {
    const { tools, captured } = engine();
    const result = await tools.execute("search_messages", JSON.stringify({ q: "Invoice", mentions: ["x".repeat(201)] }));
    expect(result.ok).toBe(false);
    expect(captured.searches).toHaveLength(0);
  });

  it("a pure filter search without q is allowed, as in the UI", async () => {
    // "which pinned messages are there?" has no search word. Before, the model
    // had to invent one, and that cut the list additionally.
    const { tools, captured } = engine();
    const result = await tools.execute("search_messages", JSON.stringify({ pinned: true }));
    expect(result.ok).toBe(true);
    expect(captured.searches).toHaveLength(1);
    expect(captured.searches[0]?.request.q).toBe("is:pinned");
  });

  it("without q and without a filter it is rejected", async () => {
    const { tools, captured } = engine();
    const result = await tools.execute("search_messages", JSON.stringify({}));
    expect(result.ok).toBe(false);
    expect(captured.searches).toHaveLength(0);
  });

  it("room identifiers from the rooms section are usable as a filter", async () => {
    // Card requirement 3: the identifier of a room hit is good for the second
    // call. It goes as a room ID to the same search, which cuts it against the
    // permitted ones — also for rooms whose name carries a space.
    const { tools, captured } = engine({ roomHits: [roomHit()] });
    const result = await tools.execute(
      "search_messages",
      JSON.stringify({ q: "Invoice", roomIds: ["accounting-1"] }),
    );
    expect(result.ok).toBe(true);
    expect(captured.searches[0]?.request.rooms).toEqual(["accounting-1"]);
  });

  it("the description names the operators of the merged search", () => {
    const search = TOOL_DEFINITIONS.find((tool) => tool.name === "search_messages");
    for (const token of ["dateiname:", "is:edited", "heute"]) {
      expect(search?.description, `Operator ${token} missing from the description`).toContain(token);
    }
    // The three-character limit applies to the automatic partial search, not to
    // the star: `wort*` checks no length (query.ts, prefixQuery).
    expect(search?.description ?? "").not.toContain("ab 3 Zeichen");
  });

  it("reports a room identifier that is not permitted instead of silently finding nothing", async () => {
    // The search discards unknown or foreign identifiers without a message; the
    // model would only see "no messages". The identifiers come from our own
    // result, so the tool can check them against the permitted ones.
    const { tools } = engine();
    const result = await tools.execute("search_messages", JSON.stringify({ q: "Invoice", roomIds: ["foreign-1"] }));
    expect(result.ok).toBe(true);
    expect(result.content).toContain("foreign-1");
  });

  it("pinned and has_file take only real truth values", async () => {
    // A model occasionally sends "true" as text. Silently ignoring it would mean:
    // unfiltered hits the model takes for pinned.
    const { tools, captured } = engine();
    for (const args of [{ q: "x", pinned: "true" }, { q: "x", has_file: "true" }]) {
      const result = await tools.execute("search_messages", JSON.stringify(args));
      expect(result.ok).toBe(false);
    }
    expect(captured.searches).toHaveLength(0);
  });

  it("mentions takes the at sign along", async () => {
    const { tools, captured } = engine();
    await tools.execute("search_messages", JSON.stringify({ q: "Invoice", mentions: ["@mira"] }));
    expect(captured.searches[0]?.request.q).toBe("Invoice mentions:mira");
  });

  it("a room row without a name and type leaves the fields out", async () => {
    const { tools } = engine({ roomHits: [{ rid: "r-1", snippet: "Topic", field: "topic" }] });
    const result = await tools.execute("search_messages", JSON.stringify({ q: "Topic" }));
    expect(body(result.content).rooms).toEqual([{ id: "r-1", text: "Topic", field: "topic" }]);
  });

  it("keeps the syntax description under 1200 characters and names every operator", () => {
    const search = TOOL_DEFINITIONS.find((tool) => tool.name === "search_messages");
    expect(search).toBeDefined();
    expect(search?.description.length).toBeLessThanOrEqual(1200);
    for (const token of [
      '"',
      "-",
      "*",
      "in:",
      "autor:",
      "@",
      "#",
      "mentions:",
      "hat:",
      "nach:", // lang-de
      "vor:", // lang-de
      "on:",
      "is:pinned",
      "filetype:",
      "OR",
    ]) {
      expect(search?.description, `Operator ${token} missing from the description`).toContain(token);
    }
  });

  it("keeps the whole tool definition slim (input tokens per question)", () => {
    const search = TOOL_DEFINITIONS.find((tool) => tool.name === "search_messages");
    // Before K-075 it was 2142 characters for all four definitions. The limit
    // keeps the extension in bounds: the descriptions go into the prompt with
    // EVERY question, not only that one.
    const size = JSON.stringify(search).length;
    expect(size).toBeLessThanOrEqual(2400);
    expect(JSON.stringify(TOOL_DEFINITIONS).length).toBeLessThanOrEqual(4200);
  });

  it("names the search words of the person's interface language (K-096)", () => {
    const german = toolDefinitions("de").find((tool) => tool.name === "search_messages");
    const english = toolDefinitions("en").find((tool) => tool.name === "search_messages");

    expect(german?.description).toContain("autor:");
    expect(german?.description).toContain("heute");
    expect(english?.description).toContain("author:");
    expect(english?.description).toContain("today");
    expect(english?.description).not.toContain("autor:");
    // The other tools have no syntax in them and stay as they are.
    expect(toolDefinitions("en").map((tool) => tool.name)).toEqual(toolDefinitions("de").map((tool) => tool.name));
  });

  it("keeps the size limits for the English description too (input tokens)", () => {
    const english = toolDefinitions("en").find((tool) => tool.name === "search_messages");
    expect(english?.description.length).toBeLessThanOrEqual(1200);
    expect(JSON.stringify(toolDefinitions("en")).length).toBeLessThanOrEqual(4200);
  });
});
