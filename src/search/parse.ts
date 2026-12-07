// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Search syntax for users.
 *
 * The rule that determines everything else: invalid syntax is never an error.
 * What cannot be interpreted becomes text, and the reason is in `warnings`.
 * A person who types one bracket too many should get a hit list and not a
 * server error.
 *
 * Deliberately two markers that stay in `text` instead of getting their own
 * fields: `OR` (separates alternatives) and a trailing asterisk (word prefix).
 * The query builder reads them there; that keeps `ParsedQuery` at the contract
 * from the plan.
 */

import { GERMAN_ALIASES, GERMAN_DAY_WORDS, GERMAN_SORT_VALUES, GERMAN_VALUES } from "./germanAliases.ts";
import { localDateOf } from "./time.ts";
import { type QueryWarning } from "./warnings.ts";

export type ParsedSort = "relevance" | "newest" | "oldest";

export interface ParsedQuery {
  text: string;
  phrases: string[];
  excludes: string[];
  rooms: string[];
  authors: string[];
  /**
   * `from:me` / `autor:me`: the own messages. The parser only notes the intent
   * — only the user context knows who "me" is, and only there (query.ts,
   * `authorValues`) does a username come out of it.
   */
  authorSelf?: boolean;
  /**
   * `mentions:name` / `erwaehnt:name`: messages in which the person is
   * mentioned. That is something else than `from:` — there stands the author.
   */
  mentions: string[];
  /** `mentions:me`: the own person, resolved like `from:me`. */
  mentionSelf?: boolean;
  after?: string;
  before?: string;
  has: string[];
  /**
   * Extensions from `filetype:`/`dateityp:`, lower case and without a leading
   * dot. Several separated by comma.
   */
  fileTypes: string[];
  isThread?: boolean;
  /** `is:pinned`, German spelling from `GERMAN_VALUES.pinned`. */
  pinned?: boolean;
  /** `is:edited`, German spelling from `GERMAN_VALUES.edited`: only edited messages. */
  edited?: boolean;
  /** `dateiname:`/`filename:`: words that must occur in the filename. */
  fileNames?: string[];
  /**
   * Negated filters (`-in:alpha`). The parser notes the intent as its own
   * fields; the query builder makes `must_not` clauses out of them. Only when
   * present, so that `parse("")` and the existing comparisons stay lean.
   */
  negatedRooms?: string[];
  negatedAuthors?: string[];
  negatedAuthorSelf?: boolean;
  negatedMentions?: string[];
  negatedMentionSelf?: boolean;
  /** `-has:file` / `-has:link` as "file"/"link", German spellings too. */
  negatedHas?: string[];
  negatedThread?: boolean;
  negatedPinned?: boolean;
  negatedEdited?: boolean;
  /** Sort order from the search line (order:new); a URL parameter takes precedence. */
  sort?: ParsedSort;
  warnings: QueryWarning[];
}

const ROOM_KEYS = new Set(["in", "room", ...GERMAN_ALIASES.room]);
/** `author:` is what the English syntax help shows. */
const AUTHOR_KEYS = new Set(["autor", "author", "from", "user", "u"]);
/** `mentions:` and the German `erwaehnt:`. */
const MENTION_KEYS = new Set(["mentions", ...GERMAN_ALIASES.mentions]);
const AFTER_KEYS = new Set(["after", ...GERMAN_ALIASES.after]);
const BEFORE_KEYS = new Set(["before", ...GERMAN_ALIASES.before]);
const HAS_KEYS = new Set(["has", ...GERMAN_ALIASES.has]);
/** `filetype:`/`dateityp:`: extensions of the attached files. */
const FILE_TYPE_KEYS = new Set(["filetype", ...GERMAN_ALIASES.fileType]);
/** `on:` sets start and end to the same day. */
const ON_KEYS = new Set(["on"]);
/** `is:` and its German alias in `GERMAN_ALIASES.is` share the values. */
const IS_KEYS = new Set(["is", ...GERMAN_ALIASES.is]);
/**
 * `has:file` and its German forms from `GERMAN_VALUES.file`; `anhang` and
 * `attachment` are the words the chips and the English syntax help show, so
 * they must parse as well.
 */
const FILE_VALUES = new Set(["file", "attachment", ...GERMAN_VALUES.file]);
/** `dateiname:`/`filename:` searches only in the filename. */
const FILE_NAME_KEYS = new Set(["filename", ...GERMAN_ALIASES.fileName]);
/** `has:link` / `hat:link`. */
const LINK_VALUES = new Set(["link"]);
/** `has:thread` is an alias for `is:thread`. */
const THREAD_VALUE = "thread";
/** Values of `is:edited`; the German form is in `GERMAN_VALUES.edited`. */
const EDITED_VALUES = new Set(["edited", ...GERMAN_VALUES.edited]);
/** `is:mention` is an alias for `mentions:me`. */
const MENTION_VALUE = "mention";
/** `has:bild` / `hat:bild`: extensions that are an image. */
const IMAGE_VALUES = new Set(["image", ...GERMAN_VALUES.image]);
/** `has:video` / `hat:video`. */
const VIDEO_VALUES = new Set(["video"]);
/**
 * All values `has`/`hat` knows, German and English.
 *
 * Exported because the search route and the agent tool must check the same
 * list: two transcripts drift apart on the next extension, and then one rejects
 * what the other knows.
 */
/**
 * Length of a single filter value. The free input of the person chip writes
 * arbitrary text into `authors=`; without a limit that becomes a very long
 * clause. 200 characters cover every username and display name.
 *
 * Sits here because the search route and the agent tool need the same number.
 */
export const MAX_FILTER_VALUE_LENGTH = 200;

export const HAS_VALUES: ReadonlySet<string> = new Set([
  ...FILE_VALUES,
  ...LINK_VALUES,
  ...IMAGE_VALUES,
  ...VIDEO_VALUES,
]);
const PINNED_VALUES = new Set(["pinned", ...GERMAN_VALUES.pinned]);
/** The word that makes `from:` mean "by you"; the short form `@me` stays a person. */
const SELF_VALUE = "me";

/** `sort:`/`sortierung:` are aliases for `order:`. */
const SORT_KEYS = new Set(["order", "sort", ...GERMAN_ALIASES.sort]);

const SORT_VALUES: ReadonlyMap<string, ParsedSort> = new Map<string, ParsedSort>([
  ["new", "newest"],
  ["newest", "newest"],
  ["old", "oldest"],
  ["oldest", "oldest"],
  ["relevance", "relevance"],
  ...GERMAN_SORT_VALUES,
]);

/** Shortens a value that is mirrored back into a warning. */
function clip(value: string, maxLength = 60): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength)}…`;
}

/** Brings a date into ISO form; `undefined` when it is none. */
export function normaliseDateValue(value: string): string | undefined {
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (iso) {
    const [, year, month, day] = iso;
    return validDate(Number(year), Number(month), Number(day)) ? `${year}-${month}-${day}` : undefined;
  }
  const german = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(value);
  if (german) {
    const [, day, month, year] = german;
    if (!validDate(Number(year), Number(month), Number(day))) return undefined;
    return `${year}-${pad(Number(month))}-${pad(Number(day))}`;
  }
  return undefined;
}

function pad(value: number): string {
  return value.toString().padStart(2, "0");
}

function validDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day <= daysInMonth;
}

/** Words that name a date boundary relative to today. */
const RELATIVE_DAYS: ReadonlyMap<string, number> = new Map([
  ["today", 0],
  ["yesterday", -1],
  ...GERMAN_DAY_WORDS,
]);

/** The last day of a month; month length including leap year. */
function lastDayOfMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Shifts an ISO date by calendar days (`YYYY-MM-DD`).
 *
 * `Date.UTC` maps years 0–99 onto 1900–1999; hence the setter. If the result
 * lies outside four-digit years, there is no form and `undefined`.
 */
function shiftIsoDate(date: string, days: number): string | undefined {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  const shifted = new Date(0);
  shifted.setUTCFullYear(year, month - 1, day + days);
  const resultYear = shifted.getUTCFullYear();
  if (resultYear < 0 || resultYear > 9999) return undefined;
  return `${String(resultYear).padStart(4, "0")}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`;
}

/**
 * A date boundary from an operand of the search line.
 *
 * A full day stays as it is. A month (`YYYY-MM`) is the first or last day of the
 * month, a year (`YYYY`) the 1.1. or 31.12. — which of the two is decided by
 * the direction of the operator (`boundary`). `heute`, `gestern`,
 * `vorgestern` become a calendar day at the reference time in the local time of
 * the person.
 */
type Boundary = "start" | "end";

function boundaryDate(
  value: string,
  boundary: Boundary,
  timeZone: string | undefined,
  now: Date,
): string | undefined {
  const relative = RELATIVE_DAYS.get(value.toLowerCase());
  if (relative !== undefined) {
    const today = localDateOf(now, timeZone);
    return relative === 0 ? today : shiftIsoDate(today, relative);
  }
  const month = /^(\d{4})-(\d{1,2})$/.exec(value);
  if (month) {
    const year = Number(month[1]);
    const monthNumber = Number(month[2]);
    if (monthNumber < 1 || monthNumber > 12) return undefined;
    return boundary === "start"
      ? `${month[1]}-${pad(monthNumber)}-01`
      : `${month[1]}-${pad(monthNumber)}-${pad(lastDayOfMonth(year, monthNumber))}`;
  }
  const yearOnly = /^(\d{4})$/.exec(value);
  if (yearOnly) {
    return boundary === "start" ? `${value}-01-01` : `${value}-12-31`;
  }
  return normaliseDateValue(value);
}

/** Splits the input into words and phrases; quotation marks remain markers. */
interface Token {
  value: string;
  phrase: boolean;
  negated: boolean;
}

function tokenise(input: string, warnings: QueryWarning[]): Token[] {
  const tokens: Token[] = [];
  let current = "";
  let inQuote = false;
  let negated = false;

  const push = (value: string, phrase: boolean): void => {
    const trimmed = value.trim();
    if (trimmed.length === 0) return;
    if (!phrase && trimmed.startsWith("-")) {
      // "word -excluded": the minus is an exclusion, not part of the word.
      const rest = trimmed.slice(1).trim();
      if (rest.length === 0) return; // a single minus: no statement
      tokens.push({ value: rest, phrase: false, negated: true });
      return;
    }
    tokens.push({ value: trimmed, phrase, negated });
  };

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index] as string;
    if (char === '"') {
      if (inQuote) {
        push(current, true);
        current = "";
        negated = false;
        inQuote = false;
      } else {
        if (current.trim() === "-") {
          // -"Wortfolge": the minus belongs to the phrase.
          current = "";
          negated = true;
        } else if (current.trim().length > 0) {
          push(current, false);
          current = "";
          negated = false;
        }
        inQuote = true;
      }
      continue;
    }
    if (!inQuote && /\s/.test(char)) {
      push(current, false);
      current = "";
      negated = false;
      continue;
    }
    current += char;
  }

  if (inQuote) {
    warnings.push({ code: "quotes_unclosed", params: {} });
  }
  push(current, false);
  return tokens;
}

function splitValues(value: string): string[] {
  return value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/**
 * The short forms `@name` and `#room`.
 *
 * Only a token that BEGINS with the character is a short form: `an@mira` and
 * `https://example.org/@mira` stay text, and quotation marks and minus are
 * decided by the caller beforehand. Values are split at commas as with
 * `autor:`/`in:`; every segment carries the character itself
 * (`@mira,@pia`), which is why it drops per part and not only at the start.
 * Punctuation at the end belongs to the sentence, not to the name
 * ("frag @mira."); a dot INSIDE the name stays, because usernames may contain
 * it.
 *
 * A bare number after the hash stays text: `#42` is a ticket number in a chat.
 * The analyzer splits it into `42`, the text search found such messages until
 * now — a room filter "42", however, would hit nothing (measured on the node:
 * the analyzer splits `#123` into `123` and `@mira` into `mira`). A room name
 * in practice begins with a character that is not a digit (`#7-it-update` stays
 * a short form).
 */
function shortcutOf(token: string): { room: boolean; values: string[] } | undefined {
  if (token.length < 2) return undefined;
  const head = token[0];
  if (head !== "@" && head !== "#") return undefined;
  const values = splitValues(token)
    .map((part) => (part.startsWith(head) ? part.slice(1) : part))
    .map((part) => part.replace(/[.,;:!?)\]]+$/, ""))
    .filter((part) => part.length > 0);
  if (values.length === 0) return undefined;
  if (head === "#" && values.every((value) => /^\d+$/.test(value))) return undefined;
  return { room: head === "#", values };
}

/**
 * The later of the two day boundaries. Two date operators in one line must not
 * follow the order they were typed: `on:` beside a lower-bound operator must
 * become tighter, never wider — the same rule as in the filter builder
 * (`stricterAfter`), here without the detour through query.ts (that module
 * imports this parser).
 */
function laterDay(one: string | undefined, other: string): string {
  return one === undefined || other > one ? other : one;
}

/** The earlier of the two day boundaries. */
function earlierDay(one: string | undefined, other: string): string {
  return one === undefined || other < one ? other : one;
}

/** Options for evaluating a search line. */
export interface ParseOptions {
  /**
   * Time zone of the person for `heute`/`gestern`/`vorgestern`. If it is
   * missing, UTC applies.
   */
  timeZone?: string;
  /** Reference time; only for tests and reproducible evaluation. */
  now?: Date;
}

export function parseQuery(input: string, options: ParseOptions = {}): ParsedQuery {
  const now = options.now ?? new Date();
  const warnings: QueryWarning[] = [];
  const phrases: string[] = [];
  const excludes: string[] = [];
  const rooms: string[] = [];
  const authors: string[] = [];
  const mentions: string[] = [];
  const has: string[] = [];
  const fileNames: string[] = [];
  const negatedRooms: string[] = [];
  const negatedAuthors: string[] = [];
  const negatedMentions: string[] = [];
  const negatedHas: string[] = [];
  const fileTypes: string[] = [];
  const textParts: string[] = [];
  let after: string | undefined;
  let before: string | undefined;
  let authorSelf: boolean | undefined;
  let mentionSelf: boolean | undefined;
  let isThread: boolean | undefined;
  let pinned: boolean | undefined;
  let edited: boolean | undefined;
  let negatedAuthorSelf: boolean | undefined;
  let negatedMentionSelf: boolean | undefined;
  let negatedThread: boolean | undefined;
  let negatedPinned: boolean | undefined;
  let negatedEdited: boolean | undefined;
  let sortValue: ParsedSort | undefined;

  for (const token of tokenise(input, warnings)) {
    if (token.phrase) {
      if (token.negated) excludes.push(token.value);
      else phrases.push(token.value);
      continue;
    }

    if (token.value === "-") continue;

    const operator = /^([^\s:]+):(.*)$/.exec(token.value);
    // "http://…" looks like a filter but is an address.
    if (operator && !token.value.includes("://")) {
      const key = (operator[1] as string).toLowerCase();
      const value = (operator[2] as string).trim();

      if (token.negated) {
        // Filter negation: with a minus, the operator is recognised first. Only
        // the filter operators have a negated form; everything else (such as
        // `-heute:`) stays a text exclusion. A known but non-negatable operator
        // (`-after:2026`) is reported by the parser instead of being silently
        // reinterpreted.
        if (value.length === 0) {
          warnings.push({ code: "filter_without_value", params: { key: clip(key, 30) } });
          continue;
        }
        if (ROOM_KEYS.has(key)) {
          negatedRooms.push(...splitValues(value));
          continue;
        }
        if (AUTHOR_KEYS.has(key)) {
          for (const part of splitValues(value)) {
            if (part.toLowerCase() === SELF_VALUE) negatedAuthorSelf = true;
            else negatedAuthors.push(part);
          }
          continue;
        }
        if (MENTION_KEYS.has(key)) {
          for (const part of splitValues(value)) {
            if (part.toLowerCase() === SELF_VALUE) negatedMentionSelf = true;
            else {
              const name = part.replace(/^@+/, "");
              if (name.length > 0) negatedMentions.push(name);
            }
          }
          continue;
        }
        if (HAS_KEYS.has(key)) {
          const wanted = value.toLowerCase();
          if (FILE_VALUES.has(wanted)) negatedHas.push("file");
          else if (LINK_VALUES.has(wanted)) negatedHas.push("link");
          else if (wanted === THREAD_VALUE) negatedThread = true;
          else warnings.push({ code: "unknown_value", params: { value: clip(value), key } });
          continue;
        }
        if (IS_KEYS.has(key)) {
          const wanted = value.toLowerCase();
          if (wanted === THREAD_VALUE) negatedThread = true;
          else if (PINNED_VALUES.has(wanted)) negatedPinned = true;
          else if (EDITED_VALUES.has(wanted)) negatedEdited = true;
          else if (wanted === MENTION_VALUE) negatedMentionSelf = true;
          else warnings.push({ code: "unknown_value", params: { value: clip(value), key } });
          continue;
        }
        // A known operator that cannot be negated (date, `on:`, `order:`,
        // `dateiname:`) is not silently treated as a word (requirement 6 of the
        // card: no silent reinterpretation).
        if (
          ON_KEYS.has(key) ||
          AFTER_KEYS.has(key) ||
          BEFORE_KEYS.has(key) ||
          FILE_NAME_KEYS.has(key) ||
          SORT_KEYS.has(key)
        ) {
          warnings.push({ code: "not_negatable", params: { key, value: clip(token.value) } });
        }
        excludes.push(token.value);
        continue;
      }

      if (value.length === 0) {
        warnings.push({ code: "filter_without_value", params: { key: clip(key, 30) } });
        continue;
      }

      if (ROOM_KEYS.has(key)) {
        rooms.push(...splitValues(value));
        continue;
      }
      if (AUTHOR_KEYS.has(key)) {
        // `from:me` means "by you"; everything else stays a name.
        for (const part of splitValues(value)) {
          if (part.toLowerCase() === SELF_VALUE) authorSelf = true;
          else authors.push(part);
        }
        continue;
      }
      if (MENTION_KEYS.has(key)) {
        // As with `from:me`: `mentions:me` is the own person, everything else a
        // name. A typed at sign (`mentions:@mira`) belongs to the name, not to
        // the identifier — otherwise the input would silently find nothing.
        for (const part of splitValues(value)) {
          if (part.toLowerCase() === SELF_VALUE) mentionSelf = true;
          else {
            const name = part.replace(/^@+/, "");
            if (name.length > 0) mentions.push(name);
          }
        }
        continue;
      }
      if (FILE_NAME_KEYS.has(key)) {
        // Every word must occur in the filename; the query builder joins them
        // with AND.
        for (const word of value.split(/\s+/).filter((word) => word.length > 0)) fileNames.push(word);
        continue;
      }
      if (ON_KEYS.has(key)) {
        const date = normaliseDateValue(value);
        if (date === undefined) {
          warnings.push({ code: "invalid_date", params: { value: clip(value), key } });
          continue;
        }
        // A day is start and end at once; the day boundaries are computed by the
        // filter builder in the zone of the person. Against an already named
        // boundary the stricter one wins, not the one typed last.
        after = laterDay(after, date);
        before = earlierDay(before, date);
        continue;
      }
      if (AFTER_KEYS.has(key) || BEFORE_KEYS.has(key)) {
        // Month (YYYY-MM), year (YYYY) and heute/gestern/vorgestern; the
        // direction decides whether it is the first or the last boundary.
        const boundary: Boundary = AFTER_KEYS.has(key) ? "start" : "end";
        const date = boundaryDate(value, boundary, options.timeZone, now);
        if (date === undefined) {
          warnings.push({ code: "invalid_date", params: { value: clip(value), key } });
          continue;
        }
        if (AFTER_KEYS.has(key)) after = laterDay(after, date);
        else before = earlierDay(before, date);
        continue;
      }
      if (HAS_KEYS.has(key)) {
        const wanted = value.toLowerCase();
        if (FILE_VALUES.has(wanted)) has.push("file");
        else if (LINK_VALUES.has(wanted)) has.push("link");
        // `has:thread` is an alias for `is:thread`.
        else if (wanted === THREAD_VALUE) isThread = true;
        // `has:bild` / `has:video`.
        else if (IMAGE_VALUES.has(wanted)) has.push("image");
        else if (VIDEO_VALUES.has(wanted)) has.push("video");
        else warnings.push({ code: "unknown_value", params: { value: clip(value), key } });
        continue;
      }
      if (FILE_TYPE_KEYS.has(key)) {
        // Extension with or without a dot, in any spelling: `.PDF` is `pdf`. The
        // index always holds only one extension; `tar.gz` is `gz` there.
        const before = fileTypes.length;
        for (const part of splitValues(value)) {
          const extension = (part.split(".").filter(Boolean).pop() ?? "").toLowerCase();
          if (extension.length > 0) fileTypes.push(extension);
        }
        // Without a warning the operator would silently disappear, and the search
        // would deliver the unfiltered set — the person believed they had
        // filtered.
        if (fileTypes.length === before) {
          warnings.push({ code: "no_extension", params: { value: clip(value), key } });
        }
        continue;
      }
      if (SORT_KEYS.has(key)) {
        const sort = SORT_VALUES.get(value.toLowerCase());
        if (sort === undefined)
          warnings.push({ code: "unknown_value", params: { value: clip(value), key } });
        else sortValue = sort;
        continue;
      }
      if (IS_KEYS.has(key)) {
        const wanted = value.toLowerCase();
        if (wanted === THREAD_VALUE) isThread = true;
        else if (PINNED_VALUES.has(wanted)) pinned = true;
        else if (EDITED_VALUES.has(wanted)) edited = true;
        // `is:mention` is an alias for `mentions:me`.
        else if (wanted === MENTION_VALUE) mentionSelf = true;
        else {
          // The rule of the module: what cannot be interpreted becomes text.
          warnings.push({ code: "unknown_value_as_text", params: { value: clip(value), key, token: clip(token.value) } });
          textParts.push(token.value);
        }
        continue;
      }
      warnings.push({ code: "unknown_filter", params: { key: clip(key, 30), value: clip(token.value) } });
      textParts.push(token.value);
      continue;
    }

    if (token.negated) {
      // "-" alone is no statement; it drops silently.
      if (token.value.length > 0) excludes.push(token.value);
      continue;
    }

    // Short forms only here: behind operator, phrase and minus, so that "@mira"
    // in quotation marks stays text.
    const shortcut = shortcutOf(token.value);
    if (shortcut !== undefined) {
      if (shortcut.room) rooms.push(...shortcut.values);
      else authors.push(...shortcut.values);
      continue;
    }

    textParts.push(token.value);
  }

  const parsed: ParsedQuery = {
    text: textParts.join(" "),
    phrases,
    excludes,
    rooms,
    authors,
    mentions,
    has,
    fileTypes,
    warnings,
  };
  if (after !== undefined) parsed.after = after;
  if (before !== undefined) parsed.before = before;
  if (authorSelf !== undefined) parsed.authorSelf = authorSelf;
  if (mentionSelf !== undefined) parsed.mentionSelf = mentionSelf;
  if (isThread !== undefined) parsed.isThread = isThread;
  if (pinned !== undefined) parsed.pinned = pinned;
  if (edited !== undefined) parsed.edited = edited;
  if (fileNames.length > 0) parsed.fileNames = fileNames;
  if (negatedRooms.length > 0) parsed.negatedRooms = negatedRooms;
  if (negatedAuthors.length > 0) parsed.negatedAuthors = negatedAuthors;
  if (negatedAuthorSelf !== undefined) parsed.negatedAuthorSelf = negatedAuthorSelf;
  if (negatedMentions.length > 0) parsed.negatedMentions = negatedMentions;
  if (negatedMentionSelf !== undefined) parsed.negatedMentionSelf = negatedMentionSelf;
  if (negatedHas.length > 0) parsed.negatedHas = negatedHas;
  if (negatedThread !== undefined) parsed.negatedThread = negatedThread;
  if (negatedPinned !== undefined) parsed.negatedPinned = negatedPinned;
  if (negatedEdited !== undefined) parsed.negatedEdited = negatedEdited;
  if (sortValue !== undefined) parsed.sort = sortValue;
  return parsed;
}
