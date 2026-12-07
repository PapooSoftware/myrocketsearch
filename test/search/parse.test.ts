// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German operators and aliases are the parser's input.

import { describe, expect, it } from "vitest";
import { warningText, type QueryWarning } from "../../src/search/warnings.ts";

/** The notes of a search line as one text: the code carries no prose. */
const notices = (query: { warnings: QueryWarning[] }): string => query.warnings.map(warningText).join(" ");
import { parseQuery, type ParsedQuery } from "../../src/search/parse.ts";

/** Short form: parser result with the fields the case really checks. */
function parse(input: string): ParsedQuery {
  return parseQuery(input);
}

describe("parseQuery — text, phrases, exclusion (Task 4.1)", () => {
  it("single words land in the text, upper and lower case stay", () => {
    const query = parse("Rechnung Oktober");
    expect(query.text).toBe("Rechnung Oktober");
    expect(query.phrases).toEqual([]);
    expect(query.warnings).toEqual([]);
  });

  it("quotation marks yield an exact word sequence", () => {
    const query = parse('"Rechnung Oktober"');
    expect(query.phrases).toEqual(["Rechnung Oktober"]);
    expect(query.text).toBe("");
  });

  it("phrase and single words can be mixed", () => {
    const query = parse('"Rechnung Oktober" Betrag');
    expect(query.phrases).toEqual(["Rechnung Oktober"]);
    expect(query.text).toBe("Betrag");
  });

  it("a leading minus excludes a word", () => {
    const query = parse("Rechnung -entwurf");
    expect(query.text).toBe("Rechnung");
    expect(query.excludes).toEqual(["entwurf"]);
  });

  it("a minus before a phrase excludes the word sequence", () => {
    const query = parse('Rechnung -"nicht senden"');
    expect(query.text).toBe("Rechnung");
    expect(query.excludes).toEqual(["nicht senden"]);
  });

  it("a star at the word end stays as a word start marker", () => {
    expect(parse("Rechn*").text).toBe("Rechn*");
  });

  it("OR stays in the text as a marker and does not become a search word", () => {
    // The query construction separates the alternatives on it; if OR went into the
    // search as a word, every message with "or" would find a hit.
    expect(parse("Rechnung OR Vertrag").text).toBe("Rechnung OR Vertrag");
  });
});

describe("parseQuery — German and English operators (Task 4.1)", () => {
  it("in: and raum: are equivalent", () => {
    expect(parse("in:marketing").rooms).toEqual(["marketing"]);
    expect(parse("raum:marketing").rooms).toEqual(["marketing"]);
    expect(parse("in:marketing")).toEqual(parse("raum:marketing"));
  });

  it("autor: and from: are equivalent", () => {
    expect(parse("autor:anna").authors).toEqual(["anna"]);
    expect(parse("from:anna").authors).toEqual(["anna"]);
  });

  it("nach: and after: set the start of the period", () => {
    expect(parse("nach:2026-10-01").after).toBe("2026-10-01");
    expect(parse("after:2026-10-01").after).toBe("2026-10-01");
  });

  it("vor: and before: set the end of the period", () => {
    expect(parse("vor:2026-10-01").before).toBe("2026-10-01");
    expect(parse("before:2026-10-01").before).toBe("2026-10-01");
  });

  it("hat:datei and has:file set the attachment filter", () => {
    expect(parse("hat:datei").has).toEqual(["file"]);
    expect(parse("has:file").has).toEqual(["file"]);
  });

  it("has:link and hat:link set the link filter, next to the attachment filter (K-059)", () => {
    expect(parse("has:link").has).toEqual(["link"]);
    expect(parse("hat:link").has).toEqual(["link"]);
    // The two do not exclude each other: a message can carry an attachment and an
    // address at the same time.
    expect(parse("has:link has:datei").has.sort()).toEqual(["file", "link"]);
  });

  it("is:thread sets the thread filter", () => {
    expect(parse("is:thread").isThread).toBe(true);
    expect(parse("is:thread").text).toBe("");
  });

  it("operators are recognised regardless of the spelling", () => {
    expect(parse("IN:marketing").rooms).toEqual(["marketing"]);
  });

  it("several values with a comma are separated", () => {
    expect(parse("in:marketing,vertrieb").rooms).toEqual(["marketing", "vertrieb"]);
  });

  it("a date in German spelling is taken over", () => {
    expect(parse("nach:31.10.2026").after).toBe("2026-10-31");
    expect(parse("vor:01.02.2026").before).toBe("2026-02-01");
  });

  it("a filter without a value is dropped and reported", () => {
    const query = parse("in: Rechnung");
    expect(query.rooms).toEqual([]);
    expect(query.text).toBe("Rechnung");
    expect(notices(query)).toMatch(/in:/);
  });
});

describe("parseQuery — nonsensical input yields no exception (Task 4.1)", () => {
  it("an open quotation mark yields a warning and is treated as text", () => {
    const query = parse('"Rechnung Oktober');
    expect(notices(query)).toMatch(/quote/i);
    expect(query.text).toBe("Rechnung Oktober");
    expect(query.phrases).toEqual([]);
  });

  it("a single minus yields empty text without an exception", () => {
    const query = parse("-");
    expect(query.text).toBe("");
    expect(query.excludes).toEqual([]);
  });

  it("an impossible date is dropped and reported", () => {
    const query = parse("nach:2026-13-40");
    expect(query.after).toBeUndefined();
    expect(notices(query)).toMatch(/2026-13-40/);
  });

  it("an unknown filter lands as text with a warning", () => {
    const query = parse("farbe:rot");
    expect(query.text).toBe("farbe:rot");
    expect(notices(query)).toMatch(/farbe/);
  });

  it("an address is not read as a filter", () => {
    // "http://…" looks like a filter; without this exception every
    // pasted address would get a warning.
    const query = parse("https://example.invalid/path");
    expect(query.text).toBe("https://example.invalid/path");
    expect(query.warnings).toEqual([]);
  });

  it("only operators yield empty text without an exception", () => {
    const query = parse("in:marketing autor:anna nach:2026-10-01 is:thread");
    expect(query.text).toBe("");
    expect(query.rooms).toEqual(["marketing"]);
    expect(query.authors).toEqual(["anna"]);
    expect(query.after).toBe("2026-10-01");
    expect(query.isThread).toBe(true);
  });

  it("empty input yields an empty result without a warning", () => {
    expect(parse("")).toEqual({
      text: "",
      phrases: [],
      excludes: [],
      rooms: [],
      authors: [],
      mentions: [],
      has: [],
      fileTypes: [],
      warnings: [],
    });
  });
});

describe("parseQuery — short forms and self reference (K-058)", () => {
  it("from:me notes the intent without knowing who that is", () => {
    // The parser knows no person; "me" stays a marker that becomes a name only
    // in the filter construction (with the user context).
    const query = parse("from:me Rechnung");
    expect(query.authorSelf).toBe(true);
    expect(query.authors).toEqual([]);
    expect(query.text).toBe("Rechnung");
  });

  it("autor:me is equivalent and independent of the spelling", () => {
    expect(parse("autor:me").authorSelf).toBe(true);
    expect(parse("autor:ME").authorSelf).toBe(true);
  });

  it("from:me together with a person separates both statements", () => {
    const query = parse("from:me,pia");
    expect(query.authorSelf).toBe(true);
    expect(query.authors).toEqual(["pia"]);
  });

  it("@me stays a person called me — the way out for that name", () => {
    // The short form does not know the self meaning: whoever is really called
    // "me" is found via @me (or the people filter).
    const query = parse("@me Rechnung");
    expect(query.authors).toEqual(["me"]);
    expect(query.authorSelf).toBeUndefined();
  });

  it("on: sets start and end to the same day", () => {
    const query = parse("on:2026-11-01");
    expect(query.after).toBe("2026-11-01");
    expect(query.before).toBe("2026-11-01");
    expect(parse("on:3.12.2026").after).toBe("2026-12-03");
    expect(parse("on:3.12.2026").before).toBe("2026-12-03");
  });

  it("an invalid on: date drops out and reports itself", () => {
    const query = parse("on:2026-13-40 Rechnung");
    expect(query.after).toBeUndefined();
    expect(query.before).toBeUndefined();
    expect(query.text).toBe("Rechnung");
    expect(notices(query)).toMatch(/2026-13-40/);
  });

  it("is:pinned and ist:angeheftet set the pinning filter", () => {
    expect(parse("is:pinned").pinned).toBe(true);
    expect(parse("ist:angeheftet").pinned).toBe(true);
    expect(parse("is:angeheftet").pinned).toBe(true);
    expect(parse("is:thread").isThread).toBe(true);
  });

  it("an unknown is: value stays a warning", () => {
    const query = parse("is:erledigt");
    expect(query.pinned).toBeUndefined();
    expect(notices(query)).toMatch(/erledigt/);
  });

  it("@name and #room are short forms for autor: and in:", () => {
    const query = parse("@mira #alpha");
    expect(query.authors).toEqual(["mira"]);
    expect(query.rooms).toEqual(["alpha"]);
    expect(query.text).toBe("");
    expect(query.warnings).toEqual([]);
  });

  it("the short form applies only at the word start", () => {
    // Inside a word and in an address the character stays text.
    expect(parse("an@mira").text).toBe("an@mira");
    expect(parse("an@mira").authors).toEqual([]);
    expect(parse("https://example.org/@mira").text).toBe("https://example.org/@mira");
    expect(parse("https://example.org/@mira").authors).toEqual([]);
  });

  it("a short form in quotation marks stays text", () => {
    const query = parse('"@mira bitte prüfen"');
    expect(query.phrases).toEqual(["@mira bitte prüfen"]);
    expect(query.authors).toEqual([]);
  });

  it("several short forms in one token carry the character per member", () => {
    // "@mira,@pia": the second member does not keep its character as part of the name.
    expect(parse("@mira,@pia").authors).toEqual(["mira", "pia"]);
    expect(parse("#alpha,#beta").rooms).toEqual(["alpha", "beta"]);
  });

  it("on: takes the stricter bound with other date operators", () => {
    // Otherwise the result would hang on the order of the input, and "vor" could
    // become wider instead of narrower through a later "on:".
    expect(parse("on:2026-11-01 nach:2026-10-01").after).toBe("2026-11-01");
    expect(parse("nach:2026-10-01 on:2026-11-01").after).toBe("2026-11-01");
    expect(parse("on:2026-11-01 vor:2026-10-15").before).toBe("2026-10-15");
    expect(parse("vor:2026-10-15 on:2026-11-01").before).toBe("2026-10-15");
  });

  it("two equal bounds with a different date take the stricter one", () => {
    expect(parse("nach:2026-10-01 nach:2026-10-05").after).toBe("2026-10-05");
    expect(parse("nach:2026-10-05 nach:2026-10-01").after).toBe("2026-10-05");
  });

  it("an unknown ist: value stays as text", () => {
    // The rule of the parser: what cannot be read becomes text.
    const query = parse("ist:erledigt Rechnung");
    expect(query.pinned).toBeUndefined();
    expect(query.text).toBe("ist:erledigt Rechnung");
    expect(notices(query)).toMatch(/erledigt/);
  });

  it("a pure number after the hash stays text", () => {
    // "Ticket #42 geschlossen": the analyzer splits "#42" into "42", and the
    // text search has found such messages so far. A room filter "42" would hit
    // nothing. A room number as sole identifier is the rare case.
    const query = parse("Ticket #42 geschlossen");
    expect(query.rooms).toEqual([]);
    expect(query.text).toBe("Ticket #42 geschlossen");
    // A room name with digits stays a short form.
    expect(parse("#7-it-update").rooms).toEqual(["7-it-update"]);
  });

  it("punctuation at the end of a short form does not belong to the name", () => {
    // When typing inside a sentence the character stands behind the name: "frag @mira."
    expect(parse("frag @mira.").authors).toEqual(["mira"]);
    expect(parse("siehe #alpha,").rooms).toEqual(["alpha"]);
    expect(parse("frag @mira,").authors).toEqual(["mira"]);
    // A dot INSIDE the name stays: user names may contain dots.
    expect(parse("@john.doe").authors).toEqual(["john.doe"]);
  });
});

describe("parseQuery — composed request (Task 4.1)", () => {
  it("all parts of a request land in the right place", () => {
    const query = parse('Rechnung "Oktober 2026" -entwurf in:vertrieb,marketing from:mira nach:01.10.2026 vor:31.12.2026 hat:datei is:thread');
    expect(query.text).toBe("Rechnung");
    expect(query.phrases).toEqual(["Oktober 2026"]);
    expect(query.excludes).toEqual(["entwurf"]);
    expect(query.rooms).toEqual(["vertrieb", "marketing"]);
    expect(query.authors).toEqual(["mira"]);
    expect(query.after).toBe("2026-10-01");
    expect(query.before).toBe("2026-12-31");
    expect(query.has).toEqual(["file"]);
    expect(query.isThread).toBe(true);
    expect(query.warnings).toEqual([]);
  });
});

describe("parseQuery — mentions (K-059)", () => {
  it("mentions: and erwaehnt: name the mentioned people", () => {
    expect(parse("mentions:mira").mentions).toEqual(["mira"]);
    expect(parse("erwaehnt:mira").mentions).toEqual(["mira"]);
    expect(parse("mentions:mira,tom").mentions).toEqual(["mira", "tom"]);
  });

  it("mentions:me is the own person and not a person called me", () => {
    // As with from:me: the parser notes the intent, only the user
    // context knows who "me" is (query.ts, mentionValues).
    const query = parse("mentions:me");
    expect(query.mentionSelf).toBe(true);
    expect(query.mentions).toEqual([]);
    // Whoever is really called me is reached via the name.
    expect(parse("mentions:me,mira").mentions).toEqual(["mira"]);
  });

  it("accepts the at sign before the name", () => {
    // In the chat "@mira" is typed; "mentions:@mira" should not silently find
    // nothing.
    expect(parse("mentions:@mira").mentions).toEqual(["mira"]);
    expect(parse("erwaehnt:@mira,@tom").mentions).toEqual(["mira", "tom"]);
  });

  it("recognises the operator regardless of the spelling", () => {
    expect(parse("MENTIONS:Mira").mentions).toEqual(["Mira"]);
    expect(parse("Erwaehnt:tom").mentions).toEqual(["tom"]);
  });

  it("a mentions: without a value is dropped and reported", () => {
    const query = parse("mentions: Rechnung");
    expect(query.mentions).toEqual([]);
    expect(query.text).toBe("Rechnung");
    expect(notices(query)).toMatch(/mentions:/);
  });

  it("mentions: is no author filter", () => {
    // The difference is the whole purpose of the card: from: asks for the
    // author, mentions: for the mentioned person.
    const query = parse("mentions:mira");
    expect(query.authors).toEqual([]);
    expect(query.authorSelf).toBeUndefined();
  });
});

describe("parseQuery — filter negation (K-072)", () => {
  it("a negated room filter does not become a text exclusion", () => {
    const query = parse("-in:alpha");
    expect(query.negatedRooms).toEqual(["alpha"]);
    expect(query.rooms).toEqual([]);
    expect(query.excludes).toEqual([]);
    expect(query.text).toBe("");
  });

  it("raum: and room: negate like in:", () => {
    expect(parse("-raum:alpha").negatedRooms).toEqual(["alpha"]);
    expect(parse("-room:alpha").negatedRooms).toEqual(["alpha"]);
  });

  it("a negated room next to text leaves the text standing", () => {
    const query = parse("Fehler -in:alpha");
    expect(query.text).toBe("Fehler");
    expect(query.negatedRooms).toEqual(["alpha"]);
    expect(query.excludes).toEqual([]);
  });

  it("negated authors and the own person", () => {
    expect(parse("-autor:mira").negatedAuthors).toEqual(["mira"]);
    expect(parse("-from:mira").negatedAuthors).toEqual(["mira"]);
    expect(parse("-user:mira").negatedAuthors).toEqual(["mira"]);
    expect(parse("-u:mira").negatedAuthors).toEqual(["mira"]);
    expect(parse("-autor:me").negatedAuthorSelf).toBe(true);
    expect(parse("-from:me").negatedAuthors).toBeUndefined();
  });

  it("negated mentions and the own person as the mentioned one", () => {
    expect(parse("-mentions:mira").negatedMentions).toEqual(["mira"]);
    expect(parse("-erwaehnt:mira").negatedMentions).toEqual(["mira"]);
    expect(parse("-mentions:me").negatedMentionSelf).toBe(true);
    expect(parse("-mentions:@mira").negatedMentions).toEqual(["mira"]);
  });

  it("negated attachments and addresses", () => {
    expect(parse("-hat:datei").negatedHas).toEqual(["file"]);
    expect(parse("-has:file").negatedHas).toEqual(["file"]);
    expect(parse("-has:link").negatedHas).toEqual(["link"]);
  });

  it("negated is: values (pinned, thread, edited, mention)", () => {
    expect(parse("-is:pinned").negatedPinned).toBe(true);
    expect(parse("-ist:angeheftet").negatedPinned).toBe(true);
    expect(parse("-is:thread").negatedThread).toBe(true);
    expect(parse("-is:edited").negatedEdited).toBe(true);
    expect(parse("-is:mention").negatedMentionSelf).toBe(true);
  });

  it("a minus before an ordinary word stays a text exclusion", () => {
    const query = parse("-entwurf");
    expect(query.excludes).toEqual(["entwurf"]);
    expect(query.negatedRooms).toBeUndefined();
  });

  it("a negated date operator stays a text exclusion and warns", () => {
    // The card negates filters, not time bounds; -nach: stays text as today,
    // but not silently.
    const query = parse("-nach:2026");
    expect(query.excludes).toEqual(["nach:2026"]);
    expect(query.after).toBeUndefined();
    expect(notices(query)).toMatch(/nach:/);
  });

  it("a negated dateiname: operator warns instead of silently becoming text", () => {
    const query = parse("-dateiname:quartal");
    expect(query.fileNames).toBeUndefined();
    expect(query.excludes).toEqual(["dateiname:quartal"]);
    expect(notices(query)).toMatch(/dateiname:/);
  });

  it("a negated has:thread operator takes threads away", () => {
    expect(parse("-has:thread").negatedThread).toBe(true);
    expect(parse("-hat:thread").negatedThread).toBe(true);
  });

  it("an unknown negated operator stays a text exclusion", () => {
    const query = parse("-heute:morgen");
    expect(query.excludes).toEqual(["heute:morgen"]);
    expect(query.warnings).toEqual([]);
  });

  it("a known operator with an unknown value warns and is ignored", () => {
    const query = parse("-is:erledigt");
    expect(query.negatedPinned).toBeUndefined();
    expect(query.negatedEdited).toBeUndefined();
    expect(query.negatedMentionSelf).toBeUndefined();
    expect(query.excludes).toEqual([]);
    expect(notices(query)).toMatch(/is:/);
  });

  it("a negated filter without a value warns and does not become text", () => {
    const query = parse("-in: Rechnung");
    expect(query.negatedRooms).toBeUndefined();
    expect(query.text).toBe("Rechnung");
    expect(notices(query)).toMatch(/in:/);
  });

  it("several negated filters stand next to each other", () => {
    const query = parse("Rechnung -in:alpha -hat:datei");
    expect(query.text).toBe("Rechnung");
    expect(query.negatedRooms).toEqual(["alpha"]);
    expect(query.negatedHas).toEqual(["file"]);
  });
});

describe("parseQuery — aliases (K-072)", () => {
  it("room: is in:", () => {
    expect(parse("room:alpha").rooms).toEqual(["alpha"]);
    expect(parse("room:alpha")).toEqual(parse("in:alpha"));
  });

  it("user: and u: are autor:", () => {
    expect(parse("user:mira").authors).toEqual(["mira"]);
    expect(parse("u:mira").authors).toEqual(["mira"]);
    expect(parse("u:mira")).toEqual(parse("autor:mira"));
  });

  it("sort: and sortierung: are order:", () => {
    expect(parse("sort:alt").sort).toBe("oldest");
    expect(parse("sortierung:alt").sort).toBe("oldest");
    expect(parse("sortierung:alt")).toEqual(parse("order:oldest"));
    expect(parse("sort:neu").sort).toBeUndefined();
  });

  it("has:thread is is:thread", () => {
    expect(parse("has:thread").isThread).toBe(true);
    expect(parse("has:thread")).toEqual(parse("is:thread"));
  });

  it("is:mention ist mentions:me", () => {
    expect(parse("is:mention").mentionSelf).toBe(true);
    expect(parse("is:mention")).toEqual(parse("mentions:me"));
  });
});

describe("parseQuery — is:edited (K-072)", () => {
  it("is:edited and ist:bearbeitet set the edit filter", () => {
    expect(parse("is:edited").edited).toBe(true);
    expect(parse("ist:bearbeitet").edited).toBe(true);
  });

  it("stays next to other is: values", () => {
    const query = parse("is:pinned is:edited");
    expect(query.pinned).toBe(true);
    expect(query.edited).toBe(true);
  });
});

describe("parseQuery — dateiname: (K-072)", () => {
  it("dateiname: collects the words and leaves the text empty", () => {
    const query = parse("dateiname:quartalsbericht");
    expect(query.fileNames).toEqual(["quartalsbericht"]);
    expect(query.text).toBe("");
    expect(query.warnings).toEqual([]);
  });

  it("filename: is equivalent and several occurrences collect", () => {
    expect(parse("filename:quartalsbericht").fileNames).toEqual(["quartalsbericht"]);
    expect(parse("dateiname:quartalsbericht dateiname:2026").fileNames).toEqual(["quartalsbericht", "2026"]);
  });

  it("dateiname: stands next to free text", () => {
    const query = parse("dateiname:quartalsbericht Rechnung");
    expect(query.fileNames).toEqual(["quartalsbericht"]);
    expect(query.text).toBe("Rechnung");
  });
});

describe("parseQuery — date bounds (K-072)", () => {
  it("a month is the month bound, depending on the direction", () => {
    expect(parse("nach:2026-11").after).toBe("2026-11-01");
    expect(parse("vor:2026-11").before).toBe("2026-11-30");
  });

  it("the last day of the month follows the calendar (leap year)", () => {
    expect(parse("vor:2026-02").before).toBe("2026-02-28");
    expect(parse("vor:2028-02").before).toBe("2028-02-29");
  });

  it("a year is the year bound, depending on the direction", () => {
    expect(parse("nach:2026").after).toBe("2026-01-01");
    expect(parse("vor:2026").before).toBe("2026-12-31");
  });

  it("nach:gestern begins yesterday in the zone of the person", () => {
    const query = parseQuery("nach:gestern", {
      timeZone: "Europe/Berlin",
      now: new Date("2026-12-04T10:00:00Z"),
    });
    expect(query.after).toBe("2026-12-03");
  });

  it("heute and vorgestern follow the zone, not UTC", () => {
    // 02:00 UTC on 4.12. is still the 3.12. in Los Angeles (PST, UTC-8).
    const now = new Date("2026-12-04T02:00:00Z");
    expect(parseQuery("nach:heute", { timeZone: "America/Los_Angeles", now }).after).toBe("2026-12-03");
    expect(parseQuery("nach:vorgestern", { timeZone: "America/Los_Angeles", now }).after).toBe("2026-12-01");
  });

  it("the stricter bound applies to month and year bounds too", () => {
    expect(parse("nach:2026-11 nach:2026-10-15").after).toBe("2026-11-01");
    expect(parse("vor:2026 vor:2026-06-30").before).toBe("2026-06-30");
  });

  it("a nonsensical value warns and is dropped", () => {
    const query = parse("nach:unsinn");
    expect(query.after).toBeUndefined();
    expect(notices(query)).toMatch(/nach:/);
  });

  it("an impossible month warns and is dropped", () => {
    const query = parse("nach:2026-13");
    expect(query.after).toBeUndefined();
    expect(notices(query)).toMatch(/nach:/);
  });
});

describe("parseQuery — the words the interface shows (K-096)", () => {
  // Chips, syntax help and the agent prompt show one set of words per interface
  // language. Whatever they show must parse in both languages, or the help
  // inserts a token that only becomes text.
  it("accepts the German and the English author operator", () => {
    expect(parse("autor:mira").authors).toEqual(["mira"]);
    expect(parse("author:mira").authors).toEqual(["mira"]);
    expect(parse("-author:mira").negatedAuthors).toEqual(["mira"]);
  });

  it("accepts the German and the English word for an attachment", () => {
    // The chip inserts `hat:anhang` and the English help promises
    // `has:attachment`; both were unknown values before.
    expect(parse("hat:anhang").has).toEqual(["file"]);
    expect(parse("has:attachment").has).toEqual(["file"]);
    expect(parse("has:attachment").warnings).toEqual([]);
    expect(parse("-hat:anhang").negatedHas).toEqual(["file"]);
  });

  it("accepts today and yesterday as date boundaries", () => {
    const now = new Date("2026-12-05T09:00:00.000Z");
    expect(parseQuery("nach:today", { timeZone: "Europe/Berlin", now }).after).toBe("2026-12-05");
    expect(parseQuery("nach:yesterday", { timeZone: "Europe/Berlin", now }).after).toBe("2026-12-04");
    expect(parseQuery("vor:today", { timeZone: "Europe/Berlin", now }).before).toBe("2026-12-05");
  });

  it("keeps the file name operator in both spellings", () => {
    expect(parse("dateiname:bericht").fileNames).toEqual(["bericht"]);
    expect(parse("filename:report").fileNames).toEqual(["report"]);
  });

  it("keeps the mention operator in both spellings", () => {
    expect(parse("erwaehnt:mira").mentions).toEqual(["mira"]);
    expect(parse("mentions:mira").mentions).toEqual(["mira"]);
  });
});
