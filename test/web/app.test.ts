// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German aliases (raum:, nach:, hat:datei) and German day/period labels as data.

/**
 * Pure functions of the results page: state from the address line, serialization
 * and permalinks. Checked without a browser — the rendering is checked by Playwright.
 */

import { describe, expect, it } from "vitest";
import { createTranslator } from "../../web/app/i18n.ts";
import {
  addressSearch,
  appendPage,
  dayLabel,
  daysAgo,
  hasAnyFilter,
  hasSyntaxFilter,
  parseState,
  periodLabel,
  pickAuthor,
  permalink,
  pruneRecent,
  serializeState,
  todayIso,
  toParams,
  withoutSyntaxFilter,
} from "../../web/app/state.ts";
import { parseQuery } from "../../src/search/parse.ts";
import type { SearchHit, SearchResponse } from "../../web/app/api.ts";

describe("State from the address line", () => {
  it("reads search text, filters and display options", () => {
    const state = parseState(
      "?q=invoice&rooms=r1,r2&authors=mira,tom&after=2026-10-01&before=2026-11-01&has=file&threads=only&sort=newest&view=admin&embed=overlay",
    );
    expect(state).toEqual({
      q: "invoice",
      rooms: ["r1", "r2"],
      authors: ["mira", "tom"],
      authorsFree: [],
      after: "2026-10-01",
      before: "2026-11-01",
      hasFile: true,
      threads: "only",
      sort: "newest",
      view: "admin",
      embed: "overlay",
      back: "search",
    });
  });

  it("reads the administration's way back from the address and gives it only to the frame (K-077)", () => {
    // The marker describes the frame — the administration in the content area of
    // an administration page —, not the search: it stays in the frame's own
    // address (so that a reload of the frame does not lose it) and is taken out
    // of the state for the Rocket.Chat page.
    expect(parseState("?view=admin").back).toBe("search");
    expect(parseState("?view=admin&back=admin").back).toBe("admin");
    expect(serializeState(parseState("?view=admin&back=admin"))).toBe("view=admin&back=admin");
    expect(addressSearch(parseState("?view=admin&back=admin"))).toBe("view=admin");
  });

  it("sets sensible defaults for missing or unknown values", () => {
    const state = parseState("?threads=nonsense&sort=random");
    expect(state.threads).toBe("include");
    expect(state.sort).toBe("newest");
    expect(state.rooms).toEqual([]);
    expect(state.view).toBe("search");
  });

  it("serializes only what differs from the default and is lossless", () => {
    const minimal = serializeState(parseState(""));
    expect(minimal).toBe("");

    const full = parseState("?q=check&rooms=r1&has=file&sort=relevance&embed=home");
    expect(serializeState(full)).toBe("q=check&rooms=r1&has=file&sort=relevance&embed=home");
    expect(parseState(`?${serializeState(full)}`)).toEqual(full);
  });

  it("leaves the default sort newest out of the address", () => {
    expect(parseState("").sort).toBe("newest");
    expect(serializeState(parseState("?q=invoice"))).toBe("q=invoice");
    expect(serializeState(parseState("?q=invoice&sort=newest"))).toBe("q=invoice");
    expect(serializeState(parseState("?q=invoice&sort=relevance"))).toBe("q=invoice&sort=relevance");
  });

  it("keeps an explicit choice when the administration sets another default", () => {
    // With filters.defaultSort=relevance "newest" would be the deviation; if the
    // address left it out, relevance would stand there again after the reload.
    expect(serializeState(parseState("?q=invoice&sort=newest"), "relevance")).toBe("q=invoice&sort=newest");
    expect(serializeState(parseState("?q=invoice&sort=relevance"), "relevance")).toBe("q=invoice");
    expect(serializeState(parseState("?q=invoice&sort=oldest"), "relevance")).toBe("q=invoice&sort=oldest");
  });

  it("takes only known display modes from the address", () => {
    // The value goes to the root element as an attribute and is written back
    // into the address on every change of state; a foreign value has no
    // business there.
    for (const mode of ["home", "overlay", "standalone"]) {
      expect(parseState(`?embed=${mode}`).embed).toBe(mode);
      expect(serializeState(parseState(`?embed=${mode}`))).toBe(`embed=${mode}`);
    }
    const foreign = parseState('?embed=home" onload="alert(1)');
    expect(foreign.embed).toBe("");
    expect(serializeState(foreign)).toBe("");
  });
});

describe("Contact filter: free input (K-018)", () => {
  it("marks the free entry in the author list itself", () => {
    // No address parameter of its own: in the main area of the home page the
    // loader lets only known keys through (ADDRESS_KEYS). The mark therefore
    // sits on the value; usernames never begin with "~".
    const state = parseState("?authors=~mrs-synth-inactive,anna");
    expect(state.authors).toEqual(["mrs-synth-inactive", "anna"]);
    expect(state.authorsFree).toEqual(["mrs-synth-inactive"]);
    expect(serializeState(state)).toBe("authors=%7Emrs-synth-inactive%2Canna");
  });

  it("reads no free input without a mark", () => {
    expect(parseState("?authors=anna").authorsFree).toEqual([]);
  });

  it("writes the mark only for free values", () => {
    const state = { ...parseState("?authors=anna,tom"), authorsFree: ["tom"] };
    expect(serializeState(state)).toBe("authors=anna%2C%7Etom");
  });

  it("takes only free entries that also stand in the filter", () => {
    const state = { ...parseState("?authors=anna"), authorsFree: ["anna", "gone"] };
    expect(serializeState(state)).toBe("authors=%7Eanna");
  });

  it("clears the mark of a same-named value when choosing from a list", () => {
    const state = { ...parseState("?authors=%7Emrs-synth"), authors: ["mrs-synth", "anna"], authorsFree: ["mrs-synth"] };
    expect(pickAuthor(state, "mrs-synth")).toEqual({ authors: ["mrs-synth"], authorsFree: ["mrs-synth"] });
    // Choosing another person: the old free mark drops out, because
    // authorsFree always stays a subset of authors.
    expect(pickAuthor(state, "anna")).toEqual({ authors: ["anna"], authorsFree: [] });
  });

  it("discards a mark without text", () => {
    // Otherwise the address shows an empty filter while the search filters
    // nothing.
    expect(parseState("?authors=~").authors).toEqual([]);
    expect(parseState("?authors=%7E%2C%7Emrs-synth").authors).toEqual(["mrs-synth"]);
    expect(parseState("?authors=%7E%2C%7Emrs-synth").authorsFree).toEqual(["mrs-synth"]);
  });

  it("carries a value that itself begins with the mark", () => {
    const state = parseState("?authors=%7E%7Eanna");
    expect(state).toMatchObject({ authors: ["~anna"], authorsFree: ["~anna"] });
    expect(parseState(`?${serializeState(state)}`)).toEqual(state);
  });

  it("runs the round trip without loss", () => {
    const first = parseState("?authors=%7Emrs-synth,anna");
    expect(parseState(`?${serializeState(first)}`)).toEqual(first);
  });
});

describe("Permalinks", () => {
  it("builds the address per room type", () => {
    expect(permalink({ id: "m1", rid: "r1", roomName: "general", roomType: "c" })).toBe(
      "/channel/general?msg=m1",
    );
    expect(permalink({ id: "m2", rid: "r2", roomName: "private", roomType: "p" })).toBe("/group/private?msg=m2");
    expect(permalink({ id: "m3", rid: "r3", roomType: "d" })).toBe("/direct/r3?msg=m3");
    // A direct room carries the counterpart's name; the address stays the id.
    expect(permalink({ id: "m4", rid: "r4", roomName: "Mira Beispiel", roomType: "d" })).toBe("/direct/r4?msg=m4");
  });

  it("encodes room names and ids", () => {
    expect(permalink({ id: "a b", rid: "r", roomName: "team/alpha", roomType: "c" })).toBe(
      "/channel/team%2Falpha?msg=a%20b",
    );
  });
});

describe("Display helpers of the hit list", () => {
  it("names today and yesterday by name, otherwise the date", () => {
    const now = new Date(2026, 11, 2, 12, 0, 0);
    expect(dayLabel(new Date(2026, 11, 2, 8, 0, 0).toISOString(), "de", now)).toBe("Heute");
    expect(dayLabel(new Date(2026, 11, 1, 23, 0, 0).toISOString(), "de", now)).toBe("Gestern");
    const older = dayLabel(new Date(2026, 10, 27, 12, 0, 0).toISOString(), "de", now);
    expect(older).toContain("27.");
    expect(older).toContain("2026");
  });

  it("labels the period chip with plain text", () => {
    const both = periodLabel("2026-09-01", "2026-11-30", "de", createTranslator("de"));
    expect(both).toContain("–");
    expect(both).toContain("2026");
    expect(periodLabel("2026-09-01", "", "de", createTranslator("de")).startsWith("ab ")).toBe(true);
    expect(periodLabel("", "2026-11-30", "de", createTranslator("de")).startsWith("bis ")).toBe(true);
    expect(periodLabel("", "", "de", createTranslator("de"))).toBe("");
  });

  it("names today's day 'Heute' instead of 'ab month year' (K-042)", () => {
    const now = new Date(2026, 11, 3, 8, 0, 0);
    const today = todayIso(now);
    expect(periodLabel(today, "", "de", createTranslator("de"), now)).toBe("Heute");
    expect(periodLabel(today, "", "en", createTranslator("en"), now)).toBe("Today");
    // The current day alone: with an end it stays a period.
    expect(periodLabel(today, today, "de", createTranslator("de"), now)).toContain("–");
    expect(periodLabel("2026-12-02", "", "de", createTranslator("de"), now).startsWith("ab ")).toBe(true);
  });

  it("recognises whether any filter is set", () => {
    expect(hasAnyFilter(parseState(""))).toBe(false);
    expect(hasAnyFilter(parseState("?rooms=r1"))).toBe(true);
    expect(hasAnyFilter(parseState("?after=2026-10-01"))).toBe(true);
    expect(hasAnyFilter(parseState("?has=file"))).toBe(true);
    expect(hasAnyFilter(parseState("?threads=only"))).toBe(true);
  });

  it("recognises filters that stand in the search line, the way the parser reads them", () => {
    // The empty state hangs on this answer: "selection too narrow" instead of
    // "term does not occur". The list may not differ from the parser.
    const cases = [
      "invoice",
      "invoice in:kanal",
      "invoice raum:kanal",
      "invoice autor:person",
      "invoice from:person",
      "invoice nach:2026-10-01",
      "invoice after:2026-10-01",
      "invoice vor:2026-11-30",
      "invoice before:2026-11-30",
      "invoice hat:datei",
      "invoice has:file",
      "invoice is:thread",
      "invoice order:new",
      // K-058
      "invoice from:me",
      "invoice on:2026-11-01",
      "invoice is:pinned",
      "invoice ist:angeheftet",
      "invoice @person",
      "invoice #kanal",
      // K-059
      "invoice mentions:mira",
      "invoice erwaehnt:mira",
      "invoice mentions:me",
      "invoice has:link",
      "invoice hat:link",
      // K-072
      "invoice room:kanal",
      "invoice user:person",
      "invoice u:person",
      "invoice dateiname:receipt",
      "invoice filename:receipt",
      "invoice is:edited",
      "invoice ist:bearbeitet",
      "invoice is:mention",
      "invoice has:thread",
      "invoice -in:kanal",
      "invoice -hat:datei",
      "invoice -is:pinned",
      "photo has:bild",
      "offer filetype:pdf",
      "offer dateityp:pdf,docx",
      // K-096: the words the English help and the chips show.
      "invoice author:person",
      "invoice has:attachment",
      "invoice hat:anhang",
      "in:kanal",
      "invoice",
    ];
    for (const q of cases) {
      const parsed = parseQuery(q);
      const parsedHasFilter =
        parsed.rooms.length > 0 ||
        parsed.authors.length > 0 ||
        parsed.authorSelf === true ||
        parsed.mentions.length > 0 ||
        parsed.mentionSelf === true ||
        (parsed.fileNames?.length ?? 0) > 0 ||
        parsed.edited === true ||
        parsed.after !== undefined ||
        parsed.before !== undefined ||
        parsed.has.length > 0 ||
        parsed.fileTypes.length > 0 ||
        parsed.isThread === true ||
        parsed.pinned === true ||
        (parsed.negatedRooms?.length ?? 0) > 0 ||
        (parsed.negatedAuthors?.length ?? 0) > 0 ||
        parsed.negatedAuthorSelf === true ||
        (parsed.negatedMentions?.length ?? 0) > 0 ||
        parsed.negatedMentionSelf === true ||
        (parsed.negatedHas?.length ?? 0) > 0 ||
        parsed.negatedThread === true ||
        parsed.negatedPinned === true ||
        parsed.negatedEdited === true;
      expect(hasSyntaxFilter(q), `${q} agrees with the parser`).toBe(parsedHasFilter);
    }
  });

  it("takes a filter's mark out of the search line when the chip removes it (K-058)", () => {
    // Otherwise the hint "without this filter" showed a button that changes
    // nothing: the filter stands in the search line, not in the address.
    expect(withoutSyntaxFilter("invoice in:marketing open", "in")).toBe("invoice open");
    expect(withoutSyntaxFilter("invoice is:pinned open", "pinned")).toBe("invoice open");
    expect(withoutSyntaxFilter("invoice ist:angeheftet open", "pinned")).toBe("invoice open");
    // Foreign marks stay standing; a filter without a mark leaves the line alone.
    expect(withoutSyntaxFilter("invoice in:marketing", "pinned")).toBe("invoice in:marketing");
    // K-071: images, videos and file type stand in the search line; the button in
    // the empty state has to take them out there, otherwise it appears without effect.
    expect(withoutSyntaxFilter("photo has:bild open", "image")).toBe("photo open");
    expect(withoutSyntaxFilter("photo hat:bild open", "image")).toBe("photo open");
    expect(withoutSyntaxFilter("clip has:video open", "video")).toBe("clip open");
    expect(withoutSyntaxFilter("offer filetype:pdf open", "filetype")).toBe("offer open");
    expect(withoutSyntaxFilter("offer dateityp:pdf,docx open", "filetype")).toBe("offer open");
    expect(hasSyntaxFilter("offer filetype:pdf")).toBe(true);
    expect(hasSyntaxFilter("photo has:bild")).toBe(true);
  });

  it("takes the attachment filter out of the search line too (K-104)", () => {
    // `hat:anhang`/`has:attachment` sit in the search line, the chip reads the
    // answer's clause name `has`. Without this mark the empty state offered a
    // button that cleared only the address and left the token standing.
    expect(withoutSyntaxFilter("invoice hat:anhang open", "has")).toBe("invoice open");
    expect(withoutSyntaxFilter("invoice has:attachment open", "has")).toBe("invoice open");
    expect(withoutSyntaxFilter("invoice hat:datei open", "has")).toBe("invoice open");
    expect(withoutSyntaxFilter("invoice has:file open", "has")).toBe("invoice open");
    // The sibling clauses keep their own chips: removing `has` must not take
    // a link, image or video filter with it.
    expect(withoutSyntaxFilter("invoice has:link open", "has")).toBe("invoice has:link open");
    expect(withoutSyntaxFilter("photo has:bild open", "has")).toBe("photo has:bild open");
  });

  it("knows all spellings the parser accepts for room and pinning (K-058)", () => {
    // The parser accepts is:, ist:, raum: and #room; the interface may not
    // overlook any of these forms, otherwise it shows the wrong empty state or
    // a button without effect.
    expect(hasSyntaxFilter("invoice is:angeheftet")).toBe(hasSyntaxFilter("invoice is:pinned"));
    expect(hasSyntaxFilter("invoice ist:angeheftet")).toBe(true);
    expect(hasSyntaxFilter("invoice ist:pinned")).toBe(true);
    expect(hasSyntaxFilter("invoice raum:marketing")).toBe(true);
    expect(withoutSyntaxFilter("invoice ist:pinned open", "pinned")).toBe("invoice open");
    expect(withoutSyntaxFilter("invoice is:angeheftet open", "pinned")).toBe("invoice open");
    expect(withoutSyntaxFilter("invoice raum:marketing open", "in")).toBe("invoice open");
    expect(withoutSyntaxFilter("invoice #alpha open", "in")).toBe("invoice open");
    // K-072: aliases and new operators behave like their counterparts.
    expect(withoutSyntaxFilter("invoice room:marketing open", "in")).toBe("invoice open");
    expect(withoutSyntaxFilter("invoice is:edited open", "edited")).toBe("invoice open");
    expect(withoutSyntaxFilter("invoice ist:bearbeitet open", "edited")).toBe("invoice open");
    expect(withoutSyntaxFilter("invoice is:mention open", "mentions")).toBe("invoice open");
  });

  it("takes the day out of the field too when the period chip falls (K-058)", () => {
    // `on:` stands exclusively in the search line; without this case the
    // button "without period" changed nothing.
    expect(withoutSyntaxFilter("daymarker on:2026-11-01", "after")).toBe("daymarker");
    expect(withoutSyntaxFilter("daymarker on:2026-11-01", "before")).toBe("daymarker");
    expect(withoutSyntaxFilter("daymarker nach:2026-10-01", "after")).toBe("daymarker");
    expect(withoutSyntaxFilter("daymarker vor:2026-10-01", "before")).toBe("daymarker");
    // The other bound stays standing.
    expect(withoutSyntaxFilter("daymarker nach:2026-10-01", "before")).toBe("daymarker nach:2026-10-01");
  });

  it("takes has:link out of the search line when the link chip falls (K-059)", () => {
    // The filter stands only in the search line; without this mark the hint
    // "without this filter" showed a button that changes nothing (as with K-058).
    expect(withoutSyntaxFilter("protocol has:link open", "link")).toBe("protocol open");
    expect(withoutSyntaxFilter("protocol hat:link open", "link")).toBe("protocol open");
    // The attachment filter is called differently in the address and keeps its mark.
    expect(withoutSyntaxFilter("protocol has:datei open", "link")).toBe("protocol has:datei open");
  });

  it("takes mentions: out of the search line when the mentioned chip falls (K-059)", () => {
    expect(withoutSyntaxFilter("invoice mentions:mira open", "mentions")).toBe("invoice open");
    expect(withoutSyntaxFilter("invoice erwaehnt:mira open", "mentions")).toBe("invoice open");
    // Another mark stays standing.
    expect(withoutSyntaxFilter("invoice mentions:mira", "link")).toBe("invoice mentions:mira");
  });

  it("names the search state and the view for the client page's address", () => {
    // `embed` describes only the frame and does not belong in the address of the
    // Rocket.Chat page. `view` on the other hand has to travel along, otherwise a
    // reload loses the administration view (orchestrator, 02.12.2026).
    const state = parseState("?q=invoice&rooms=r1&sort=relevance&embed=home&view=admin");
    expect(addressSearch(state)).toBe("q=invoice&rooms=r1&sort=relevance&view=admin");
    expect(addressSearch(parseState("?embed=home"))).toBe("");
    expect(addressSearch(parseState("?q=x&view=admin")), "view alone").toBe("q=x&view=admin");
  });
});

describe("Reloading a page (K-036)", () => {
  const page = (ids: string[], nextCursor?: string): SearchResponse => ({
    total: 60,
    hits: ids.map((id) => ({ id }) as SearchHit),
    facets: { rooms: [], authors: [] },
    warnings: [],
    tookMs: 1,
    ...(nextCursor === undefined ? {} : { nextCursor }),
  });

  it("appends the page when the cursor belongs to the shown list", () => {
    const shown = page(["a", "b"], "cursor-2");
    const grown = appendPage(shown, "cursor-2", page(["c", "d"], "cursor-3"));
    expect(grown?.hits.map((hit) => hit.id)).toEqual(["a", "b", "c", "d"]);
    expect(grown?.nextCursor).toBe("cursor-3");
  });

  it("discards a page whose cursor no longer fits the list", () => {
    // After a change of filter the late answer belongs to the old list.
    const fresh = page(["x", "y"], "cursor-new");
    expect(appendPage(fresh, "cursor-2", page(["c"], "cursor-3"))).toBe(fresh);
  });

  it("discards a page when no list stands any more", () => {
    expect(appendPage(undefined, "cursor-2", page(["c"]))).toBeUndefined();
  });

  it("takes the end of the list when the service gives no further cursor", () => {
    const grown = appendPage(page(["a"], "cursor-2"), "cursor-2", page(["b"]));
    expect(grown?.hits.map((hit) => hit.id)).toEqual(["a", "b"]);
    expect(grown?.nextCursor).toBeUndefined();
  });
});

describe("Recently searched", () => {
  it("expires after thirty days and keeps the order", () => {
    const now = Date.parse("2026-12-02T12:00:00Z");
    const day = 86_400_000;
    const kept = pruneRecent(
      [
        { q: "invoice", at: now - 1 * day },
        { q: "contract", at: now - 29 * day },
        { q: "old", at: now - 31 * day },
      ],
      now,
    );
    expect(kept.map((entry) => entry.q)).toEqual(["invoice", "contract"]);
  });

  it("no longer takes on old entries without a timestamp", () => {
    const now = Date.parse("2026-12-02T12:00:00Z");
    expect(pruneRecent([{ q: "without", at: 0 }], now)).toEqual([]);
  });
});

describe("Days in the browser's time zone (K-042)", () => {
  it("todayIso names the day of local time, not the day in UTC", () => {
    // The local constructor means local time; the comparison runs over the
    // local getters and therefore holds in every zone.
    const lateEvening = new Date(2026, 11, 3, 23, 30, 0);
    expect(todayIso(lateEvening)).toBe("2026-12-03");
    expect(todayIso(new Date(2026, 11, 3, 0, 0, 0))).toBe("2026-12-03");
    expect(todayIso(new Date(2026, 0, 1, 12, 0, 0))).toBe("2026-01-01");
  });

  it("daysAgo counts calendar days in local time, across month and year turns", () => {
    const now = new Date(2026, 11, 3, 23, 30, 0);
    expect(daysAgo(0, now)).toBe("2026-12-03");
    expect(daysAgo(1, now)).toBe("2026-12-02");
    expect(daysAgo(30, now)).toBe("2026-11-03");
    expect(daysAgo(3, new Date(2026, 0, 1, 0, 30, 0))).toBe("2025-12-29");
  });
});

describe("toParams: sort of the search line (K-072)", () => {
  it("does not send the default sort so that order: can take effect", () => {
    // Otherwise the always-sent filter bar sort would overwrite the
    // `order:`/`sort:` of the search line in every web call.
    const state = parseState("");
    expect(toParams(state, "newest")).not.toHaveProperty("sort");
    // An explicitly chosen sort travels along and takes precedence.
    const oldest = parseState("?sort=oldest");
    expect(toParams(oldest, "newest")).toHaveProperty("sort", "oldest");
  });
});
