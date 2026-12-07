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
  /^[ \t]*(?:\(function\(\)\{)?var s=document\.createElement\('script'\);s\.src='[^'\n]*\/static\/loader\.js';s\.defer=true;document\.head\.appendChild\(s\);(?:\}\)\(\);)?[ \t]*$/;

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
 * The script with the loader. A field without content of its own gets the bare
 * call, exactly as before; a field with the operator's script keeps it in front,
 * unchanged, and gets the call appended inside its own function — its `var s`
 * then cannot overwrite a variable of the operator's script that shares the scope.
 */
export function mergeLoader(current: string, loader: string): string {
  const own = withoutLoader(current).trimEnd();
  if (own.trim().length === 0) return loader;
  return `${own}\n(function(){${loader}})();`;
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
    [SETTING_SCRIPT, mergeLoader(textValue(current[SETTING_SCRIPT]), target.loaderScript)],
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
    // after the setup — stays. A field that holds nothing but our part was
    // replaced by an earlier version of this setup; there the copy is the way back.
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
