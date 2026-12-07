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

/** The targets in the order in which they are written. */
function targets(target: SetupTarget): Array<[string, unknown]> {
  return [
    [SETTING_ANCHOR, target.anchorHtml],
    [SETTING_VISIBLE, target.blockVisible],
    [SETTING_SCRIPT, target.loaderScript],
  ];
}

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
  for (const [id] of targets(run.target)) current[id] = await run.client.getSetting(id);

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
    for (const [id] of targets(run.target)) settings[id] = current[id] ?? { found: false };
    await run.backup.write({ version: 1, createdAt: now.toISOString(), url: run.url, settings });
    log(`Saved the values found beforehand (${Object.keys(settings).length} settings)`);
  } else {
    log("Previous values are already backed up; the backup stays at the original");
  }

  const changed: string[] = [];
  const unchanged: string[] = [];
  for (const [id, value] of targets(run.target)) {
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
 * Reverts the setup. A setting that did not exist before stays as it is — it
 * cannot be deleted through this interface, and a guessed value would be worse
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
  for (const [id, setting] of Object.entries(backup.settings)) {
    if (setting.found !== true) {
      untouched.push(id);
      log(`untouched: ${id} (did not exist before)`);
      continue;
    }
    await options.client.setSetting(id, setting.value);
    restored.push(id);
    log(`restored: ${id}`);
  }
  return { restored, untouched };
}
