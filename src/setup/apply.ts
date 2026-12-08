// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Sets, backs up and reverts the three settings an installation needs in
 * Rocket.Chat (K-037).
 *
 * Before this card every step was a copy-and-paste from the guide:
 * `Custom_Script_Logged_In` (loader), `Layout_Home_Body` (anchor) and
 * `Layout_Home_Custom_Block_Visible` (visibility of the anchor). This file
 * holds the rule which values apply; the call into Rocket.Chat lives in
 * `rocketchat.ts`, the environment variables in `config.ts`.
 *
 * Deliberately without knowledge of files and networks: both come from outside
 * so that the rule stays testable without Rocket.Chat
 * (test/setup/apply.test.ts).
 */

/** The block the loader renders the search page into (card K-015). */
export const ANCHOR_HTML = '<div id="rc-search-root"></div>';

/** The ids of the three settings, in the order they are written. */
export const SETTING_SCRIPT = "Custom_Script_Logged_In";
export const SETTING_ANCHOR = "Layout_Home_Body";
export const SETTING_VISIBLE = "Layout_Home_Custom_Block_Visible";

/**
 * The loader call as JavaScript. `Custom_Script_Logged_In` executes its content
 * as a script, not as HTML (own/reports/compat/8.9.md) — a `<script>` tag fails
 * there silently.
 *
 * The path is deliberately protocol- and host-relative: the script runs in
 * Rocket.Chat's client, and there the proxy origin is already the right one.
 */
export function loaderScript(basePath: string): string {
  return `var s=document.createElement('script');s.src='${basePath}/static/loader.js';s.defer=true;document.head.appendChild(s);`;
}

/**
 * A line this setup wrote into `Custom_Script_Logged_In`: the bare loader call
 * (a field that held nothing else) or the same call in its own function (appended
 * to the operator's script). Any base path counts, so that a changed path
 * replaces the old line instead of adding a second loader.
 */
const OWN_LOADER_LINE =
  /^[ \t]*(?:\(function\(\)\{)?var s=document\.createElement\('script'\);s\.src='[^'\n]*\/static\/loader\.js';s\.defer=true;document\.head\.appendChild\(s\);(?:\}\)\(\);)?[ \t]*\r?$/;

/** Whether a home body already carries the anchor, in whatever markup. */
function hasAnchor(body: string): boolean {
  return /\bid\s*=\s*["']rc-search-root["']/.test(body);
}

function textValue(setting: SetupSetting | undefined): string {
  return setting?.found === true && typeof setting.value === "string" ? setting.value : "";
}

/** The script without the lines this setup wrote. */
function withoutLoader(script: string): string {
  return script
    .split("\n")
    .filter((line) => !OWN_LOADER_LINE.test(line))
    .join("\n");
}

/**
 * A statement that has to stay the first of the field: a directive prologue
 * (`"use strict";`). It is no executable line, so the loader may stand behind it —
 * and must, or the operator's whole script would run non-strict.
 */
export function isDirective(line: string): boolean {
  // A directive prologue is a run of string-literal statements — `"use strict"`
  // is the one with an effect, `"use asm"`, `"use client"` and its kin are the
  // same shape and must not end the run. A trailing line comment does not end it.
  return /^[ \t]*(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`[^`]*`)[ \t]*;?[ \t]*(?:\/\/[^\n]*)?\r?$/.test(line);
}

/**
 * The field split into what must stay in front of the loader and the rest.
 *
 * In front stay blank lines, comments and directive prologues: none of them can
 * throw, and `"use strict";` loses its meaning as soon as a statement precedes it
 * — a comment above it does not count as a statement, so the directive stays one.
 *
 * A block comment spanning several lines is tracked as such; a line that merely
 * *contains* code is the rest.
 */
function splitPrologue(script: string): { prologue: string[]; rest: string } {
  const lines = script.split("\n");
  const prologue: string[] = [];
  let inBlock = false;
  let index = 0;
  for (; index < lines.length; index += 1) {
    const line = lines[index] as string;
    // `trim()` also drops a byte order mark, so a directive behind one is still
    // recognised — and the second run returns the same text.
    const trimmed = line.trim();
    if (inBlock) {
      const end = trimmed.indexOf("*/");
      if (end === -1) {
        prologue.push(line);
        continue;
      }
      inBlock = false;
      // `*/ code` on one line: the line carries a statement.
      if (trimmed.slice(end + 2).trim().length > 0) break;
      prologue.push(line);
      continue;
    }
    if (trimmed.length === 0 || trimmed.startsWith("//") || isDirective(trimmed)) {
      prologue.push(line);
      continue;
    }
    if (trimmed.startsWith("/*")) {
      const end = trimmed.indexOf("*/", 2);
      if (end === -1) {
        prologue.push(line);
        inBlock = true;
        continue;
      }
      // `/* banner */ code` on one line is a statement, not a prologue.
      if (trimmed.slice(end + 2).trim().length > 0) break;
      prologue.push(line);
      continue;
    }
    break;
  }
  // A comment that never closes swallows everything after it; the loader must not
  // land inside it.
  if (inBlock) return { prologue: [], rest: script };
  return { prologue, rest: lines.slice(index).join("\n") };
}

/**
 * The first line of the field that actually runs — comments and a directive
 * prologue skipped. `undefined` when nothing runs.
 */
export function firstExecutableLine(script: string): string | undefined {
  const { rest } = splitPrologue(script);
  const line = rest.split("\n").find((entry) => entry.trim().length > 0);
  return line === undefined ? undefined : line.trim();
}

/**
 * The script with the loader. A field without content of its own gets the bare
 * call, exactly as before.
 *
 * The loader stands FIRST, the operator's script follows unchanged. Rocket.Chat
 * wraps the whole field in one function (measured on 8.9.1:
 * `window.addEventListener('Custom_Script_Logged_In', function() { <field> })`),
 * so a statement that throws in the operator's script stops everything after it —
 * on production a `ReferenceError` in the operator's line 34 kept the magnifier
 * from ever starting. Standing in front, the loader survives their error; inside
 * its own function its `var s` cannot overwrite a variable of their script.
 *
 * Comments and a directive prologue stay in front of the loader: they cannot
 * throw, and moving `"use strict";` down would silently change how the whole
 * field runs.
 *
 * A loader that an earlier version appended behind the script is moved to the
 * front (it is removed wherever it stands and put back at the top), and the
 * result is fixed: a second run returns the same text.
 */
export function mergeLoader(current: string, loader: string): string {
  const own = withoutLoader(current).trimEnd();
  if (own.trim().length === 0) return loader;
  const { prologue, rest } = splitPrologue(own);
  const call = `(function(){${loader}})();`;
  const head = prologue.join("\n").trimEnd();
  const tail = rest.trim();
  const parts = [head, call, tail].filter((part) => part.length > 0);
  return parts.join("\n");
}

/**
 * Every character outside ASCII as a `\uXXXX` escape, astral characters as their
 * surrogate pair.
 *
 * Rocket.Chat 8.9.1 announces `Content-Length` as `content.length` for the script
 * bundle it builds from the `Custom_Script_*` settings — UTF-16 code units, not
 * bytes (apps/meteor/server/lib/ui-master/inject.ts:48). Every character outside
 * ASCII makes the response shorter than announced by its extra UTF-8 bytes, the
 * browser drops the truncated file and no custom script runs at all (production,
 * 08.12.2026: 24 such characters, no magnifier).
 *
 * In a JavaScript string, comment, template or regular expression the escape
 * means the same as the character itself, so the script does not change. Only
 * `Custom_Script_Logged_In` is escaped, not `Layout_Home_Body`: that one is HTML
 * and is not part of the bundle — there the escape would be printed literally.
 *
 * Two edges are handled on purpose:
 * - A single backslash directly before the character is JavaScript's
 *   NonEscapeCharacter (`"\q"` has the value `q`: the backslash is dropped). It
 *   would join the escaping backslash and change the value, so it is consumed.
 *   An even number of backslashes is a real backslash and stays.
 * - U+2028 and U+2029 are line terminators: raw inside a `//` comment they end
 *   it, escaped they do not. A comment that swallowed code stays a comment.
 */
export function escapeNonAscii(text: string): string {
  const escape = (code: number): string => `\\u${code.toString(16).padStart(4, "0")}`;
  let out = "";
  let backslashes = 0;
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (code > 0x7f && !SPACE_OUTSIDE_ASCII.has(code)) {
      if (backslashes % 2 === 1) {
        out = out.slice(0, -1);
        backslashes -= 1;
      }
      if (code <= 0xffff) {
        out += escape(code);
      } else {
        const high = Math.floor((code - 0x10000) / 0x400) + 0xd800;
        const low = ((code - 0x10000) % 0x400) + 0xdc00;
        out += `${escape(high)}${escape(low)}`;
      }
      backslashes = 0;
      continue;
    }
    out += character;
    backslashes = character === "\\" ? backslashes + 1 : 0;
  }
  return out;
}

/** The home body with the anchor; an anchor already there stays as it is. */
export function mergeAnchor(current: string, anchor: string): string {
  if (hasAnchor(current)) return current;
  const own = current.trimEnd();
  return own.trim().length === 0 ? anchor : `${own}\n${anchor}`;
}

/** The home body without the anchor this setup wrote. */
function withoutAnchor(body: string, anchor: string): string {
  return body
    .split("\n")
    .filter((line) => line.trim() !== anchor)
    .join("\n")
    .split(anchor)
    .join("")
    .trimEnd();
}

/** A read setting: `found: false` means the id is missing. */
export interface SetupSetting {
  found: boolean;
  value?: unknown;
}

/**
 * A value as a report or a terminal may show it: without control characters.
 *
 * The report is printed to a terminal and stored in the administration (`doctor`
 * hints), and init's summary goes to the operator's shell. A CR or ESC in a
 * Rocket.Chat setting would rewrite the line it appears on.
 */
/**
 * Whitespace outside ASCII cannot be escaped safely: `\\u00a0` is a string escape,
 * but outside a string it is a syntax error, and the field is code. These
 * characters stay as they are — they cost the bundle a byte or two, which the
 * self check reports.
 */
const SPACE_OUTSIDE_ASCII = new Set([0x00a0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x202f, 0x205f, 0x3000, 0xfeff]);

export function printableText(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
}

/** The access to Rocket.Chat that this file needs. */
export interface SetupClient {
  getSetting(id: string): Promise<SetupSetting>;
  setSetting(id: string, value: unknown): Promise<void>;
}

/** The values a setup establishes. */
export interface SetupTarget {
  anchorHtml: string;
  loaderScript: string;
  blockVisible: boolean;
}

/** The state before the first change, per id. */
export interface SetupBackup {
  version: 1;
  createdAt: string;
  /** Address of the instance, so that a way back does not point at a foreign one. */
  url: string;
  settings: Record<string, SetupSetting>;
}

/** The store of the backup (`setup-backup.json` in the data directory). */
export interface BackupStore {
  read(): Promise<SetupBackup | null>;
  write(backup: SetupBackup): Promise<void>;
}

export interface SetupRun {
  client: SetupClient;
  backup: BackupStore;
  target: SetupTarget;
  url: string;
  log?: (line: string) => void;
  now?: () => Date;
}

/**
 * The value each setting gets. The two text fields are merged with what is in
 * them: an operator's own script or home page stays, only the loader and the
 * anchor are added (a replaced field would silently remove the operator's own
 * features — found on an instance with a 7 KB script of its own).
 */
function targets(target: SetupTarget, current: Record<string, SetupSetting>): Array<[string, unknown]> {
  return [
    [SETTING_ANCHOR, mergeAnchor(textValue(current[SETTING_ANCHOR]), target.anchorHtml)],
    [SETTING_VISIBLE, target.blockVisible],
    [SETTING_SCRIPT, escapeNonAscii(mergeLoader(textValue(current[SETTING_SCRIPT]), target.loaderScript))],
  ];
}

/** The ids in the order in which they are written. */
const SETUP_IDS = [SETTING_ANCHOR, SETTING_VISIBLE, SETTING_SCRIPT] as const;

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export interface ApplyResult {
  /** Ids that were written. */
  changed: string[];
  /** Ids that already carried the target value. */
  unchanged: string[];
}

/**
 * Sets the three settings and backs up the state found beforehand.
 *
 * Repeatable: if a setting already carries the target value, it is not written.
 * The backup is created on the first run and not overwritten afterwards — else
 * the way back would later hold our own intermediate state instead of the
 * original.
 */
export async function applySetup(run: SetupRun): Promise<ApplyResult> {
  const log = run.log ?? ((): void => undefined);
  const current: Record<string, SetupSetting> = {};
  for (const id of SETUP_IDS) current[id] = await run.client.getSetting(id);

  const existing = await run.backup.read();
  if (existing !== null && existing.url !== run.url) {
    // A backup from another instance is no way back for this one: whoever let
    // it pass as "already backed up" would write into a second installation
    // without any backup (finding of the cold review).
    throw new Error(
      `The data directory holds a backup from ${existing.url}, but the setup is meant for ${run.url}. Please move the backup away (it belongs to the other instance) or run against ${existing.url}.`,
    );
  }
  if (existing === null) {
    const now = run.now?.() ?? new Date();
    const settings: Record<string, SetupSetting> = {};
    for (const id of SETUP_IDS) settings[id] = current[id] ?? { found: false };
    await run.backup.write({ version: 1, createdAt: now.toISOString(), url: run.url, settings });
    log(`Saved the values found beforehand (${Object.keys(settings).length} settings)`);
  } else {
    log("Previous values are already backed up; the backup stays at the original");
  }

  const changed: string[] = [];
  const unchanged: string[] = [];
  for (const [id, value] of targets(run.target, current)) {
    const before = current[id] ?? { found: false };
    if (before.found && same(before.value, value)) {
      unchanged.push(id);
      log(`unchanged: ${id}`);
      continue;
    }
    await run.client.setSetting(id, value);
    changed.push(id);
    log(`set: ${id} (before ${before.found ? "present" : "absent"})`);
  }
  return { changed, unchanged };
}

export interface RestoreResult {
  /** Ids that were put back to the backed-up value. */
  restored: string[];
  /** Ids that did not exist before: nothing is written there. */
  untouched: string[];
}

/** The three ids a setup establishes. */
function isSetupSetting(id: string): boolean {
  return id === SETTING_SCRIPT || id === SETTING_ANCHOR || id === SETTING_VISIBLE;
}

/**
 * Reverts the setup. The two text fields lose only what this setup added (the
 * loader line, the anchor); a switch that did not exist before stays as it is —
 * it cannot be deleted through this interface, and a guessed value would be worse
 * than the current one.
 *
 * With `url` it also checks that the backup comes from this instance: a way back
 * onto another server would write foreign values. And only the three ids of this
 * setup go back: whoever can write the file may not set arbitrary settings with
 * the caller's administrative session (such as `Accounts_…`).
 */
export async function restoreSetup(options: {
  client: SetupClient;
  backup: BackupStore;
  url?: string;
  log?: (line: string) => void;
}): Promise<RestoreResult> {
  const log = options.log ?? ((): void => undefined);
  const backup = await options.backup.read();
  if (backup === null) {
    throw new Error(
      "No backup found: setup-backup.json is missing in the data directory. Without it there is no way back; please set the value by hand.",
    );
  }
  if (options.url !== undefined && backup.url !== options.url) {
    throw new Error(
      `The backup comes from ${backup.url}, but the setup is meant for ${options.url}. A way back onto another instance would write foreign values; please point --restore at the instance that was set up.`,
    );
  }
  const foreign = Object.keys(backup.settings).filter((id) => !isSetupSetting(id));
  if (foreign.length > 0) {
    throw new Error(
      `The backup names settings this setup does not set: ${foreign.join(", ")}. Please check the file; a way back sets only ${SETTING_ANCHOR}, ${SETTING_VISIBLE} and ${SETTING_SCRIPT}.`,
    );
  }
  for (const [id, setting] of Object.entries(backup.settings)) {
    if (setting.found !== true) continue;
    if (typeof setting.value !== "string" && typeof setting.value !== "boolean") {
      throw new Error(
        `The backup names neither text nor a switch for ${id}. Please check the file; a way back writes only values it knows.`,
      );
    }
  }
  const restored: string[] = [];
  const untouched: string[] = [];
  for (const id of SETUP_IDS) {
    const saved = backup.settings[id];
    if (id === SETTING_VISIBLE) {
      if (saved === undefined || saved.found !== true) {
        untouched.push(id);
        log(`untouched: ${id} (did not exist before)`);
        continue;
      }
      await options.client.setSetting(id, saved.value);
      restored.push(id);
      log(`restored: ${id}`);
      continue;
    }
    // The text fields come back from their current value, not from the copy: only
    // the loader and the anchor go, and whatever the operator wrote — before or
    // after the setup — stays. A field that held nothing but our part was
    // replaced by an earlier version of this setup; there the copy is the way back
    // and comes back exactly as it was saved — a character outside ASCII in the
    // backup is written raw again, which is the state before the setup, truncation
    // and all.
    const now = textValue(await options.client.getSetting(id));
    const own = id === SETTING_SCRIPT ? withoutLoader(now).trimEnd() : withoutAnchor(now, ANCHOR_HTML);
    if (own === now) {
      untouched.push(id);
      log(`untouched: ${id} (carries nothing of this setup)`);
      continue;
    }
    const previous = saved?.found === true && typeof saved.value === "string" ? saved.value : "";
    const value = own.trim().length === 0 ? previous : own;
    await options.client.setSetting(id, value);
    restored.push(id);
    log(`restored: ${id}`);
  }
  return { restored, untouched };
}
