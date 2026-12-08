// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The operator's self-check (K-037): one point per check, each green or red
 * with a hint of what to do when red.
 *
 * The points are deliberately separate from their sources: the check receives
 * functions that read (Rocket.Chat, MongoDB, OpenSearch, the loader) and only
 * decides. That makes every rule testable without running services
 * (test/setup/doctor.test.ts), and the same report comes out of the `doctor`
 * command, on service start and behind the button in the administration.
 *
 * Two rules are interpretation and are therefore justified here:
 *
 * - **Bind address.** `0.0.0.0` is right in the container (the image sets
 *   RCSEARCH_HOST=0.0.0.0, the port mapping keeps the service on 127.0.0.1).
 *   Reporting it red would be a false alarm in our own compose example. Red,
 *   on the other hand, is a fixed foreign address: it is almost always a
 *   mistake.
 * - **Site URL.** Only the host name is compared. Port and path may differ
 *   because the proxy sits in front and Rocket.Chat knows its own port.
 */

import type { Settings } from "../config/settings.ts";
import type { LangProfile } from "../index/language.ts";
import { resolveIndexLanguage } from "../index/language.ts";
import type { SetupSetting } from "./apply.ts";
import { firstExecutableLine, printableText } from "./apply.ts";
import { Script } from "node:vm";

/**
 * Blunts foreign errors before they enter a report: a connection string in
 * plain text carries credentials (user:pass@), and the report is retrievable
 * through the administration.
 *
 * It lives here and not in `live.ts` because `doctor.ts` catches the error of
 * the alias check itself; importing it from `live.ts` would close a circle.
 */
export function redactCredentials(text: string): string {
  // Greedy to the last `@` in the authority: a password with an unencoded `/`
  // would otherwise end the match early and print the credential.
  return text.replace(/\/\/[^\s]*@/g, "//***@");
}

export interface DoctorCheck {
  id: string;
  title: string;
  ok: boolean;
  /** What to do when red; when green, the classification of the value. */
  hint: string;
  /**
   * A hint worth reading, without anything to fix (K-096: "Rocket.Chat speaks
   * another language than the index"). `ok` stays true — a warning never turns
   * the report red, `report.ok` follows `ok` alone.
   */
  warn?: boolean;
  /** The measured value, when it carries the statement. */
  detail?: string;
}

export interface DoctorReport {
  ok: boolean;
  checkedAt: string;
  checks: DoctorCheck[];
}

/** What the administration can answer even without a report. */
export interface StoredDoctorReport {
  ok: boolean | null;
  checkedAt: string | null;
  checks: DoctorCheck[];
}

/** The administrative access to Rocket.Chat, as far as the check needs it. */
export interface DoctorRocketChat {
  getSetting(id: string): Promise<SetupSetting>;
  me(): Promise<{ ok: boolean; username?: string; roles?: string[]; error?: string }>;
}

/**
 * The script bundle Rocket.Chat builds from the `Custom_Script_*` settings and
 * serves to the browser — what arrives, not what was written.
 *
 * The setting alone says nothing: on production the entry was right and the
 * bundle was truncated, so no custom script ran at all (08.12.2026).
 */
export type ServedScripts =
  | {
      ok: true;
      /** Bytes that arrived. */
      byteLength: number;
      /** What the server announced in `Content-Length`, when it named it. */
      contentLength?: number;
      /** False when the answer ended before the body was complete. */
      complete: boolean;
      text: string;
    }
  | { ok: false; hint: string };

/**
 * Where the reverse proxy answers, when the Docker socket lets the check look:
 * a container in Rocket.Chat's network that publishes a web port to the host.
 */
export type ProxyProbe =
  | { checked: false; hint: string }
  | {
      checked: true;
      network: string;
      address?: string;
      /** Containers that publish a web port there but name themselves as no proxy. */
      unknown?: string[];
    };

export interface DoctorInput {
  settings: Settings;
  env: NodeJS.ProcessEnv;
  /** Address of the loader, as the browser sees it. */
  loaderUrl: string;
  /** `null` when no administrative access came about. */
  rocketchat: DoctorRocketChat | null;
  rocketchatError?: string;
  mongoReadable(): Promise<{ ok: boolean; detail?: string }>;
  openSearchReachable(): Promise<{ ok: boolean; detail?: string }>;
  aliasHolders(): Promise<string[]>;
  /** The profile name the index was built with under the alias (K-096). */
  builtLanguage(): Promise<LangProfile | undefined>;
  loaderFetch(): Promise<{ status: number; body: string }>;
  servedScripts(): Promise<ServedScripts>;
  proxyAddress(): Promise<ProxyProbe>;
  now?: () => Date;
}

/** The text of a read setting, or `undefined` when the id is missing. */
function text(setting: SetupSetting | undefined): string | undefined {
  if (!setting || setting.found !== true) return undefined;
  return typeof setting.value === "string" ? setting.value : undefined;
}

/**
 * Whether the loader call is the first executable line of the field.
 *
 * Rocket.Chat runs the field as one function, so only the order decides whether
 * an error in the operator's script can keep the loader from running. Comments
 * and a directive prologue cannot throw and do not count.
 */
function loaderFirst(script: string, loaderPath: string): boolean {
  const first = firstExecutableLine(script);
  return first === undefined || first.includes(loaderPath);
}

/** The syntax error of a script, or `undefined` when it compiles. */
function parseError(text: string): string | undefined {
  try {
    // Compiles without running: exactly what the browser does before it starts
    // the bundle.
    new Script(text);
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

/**
 * Whether a configured trust entry covers the proxy's address.
 *
 * The entry may be the address itself (`172.18.0.2`, also with `/32` as 1.0.2's
 * guide suggested) or a range the operator named on purpose (`10.0.0.0/8` for the
 * own network, docs/config.md). A range is a match — but a wide one is reported
 * as such, because the check exists to catch a trust list that is wider than the
 * proxy.
 */
function trustsAddress(entry: string, address: string): { matches: boolean; wide?: number; invalid?: boolean } {
  const [raw, prefix] = entry.split("/");
  if (prefix === undefined) {
    if (raw !== address) return { matches: false };
    // `loopback` and the keywords are no addresses: `normaliseTrustProxy` resolves
    // them, and a bare match is what the operator wrote.
    return { matches: true };
  }
  const width = Number(prefix);
  const isV6 = address.includes(":");
  const limit = isV6 ? 128 : 32;
  // A prefix that cannot exist is no address either: say so instead of matching or
  // calling the proxy "another address".
  if (!Number.isInteger(width) || width < 0 || width > limit) return { matches: false, invalid: true };
  const base = ipv4ToInt(raw ?? "");
  const probe = ipv4ToInt(address);
  if (base !== undefined && probe !== undefined && !isV6) {
    const mask = width === 0 ? 0 : (0xffffffff << (32 - width)) >>> 0;
    if (((base & mask) >>> 0) !== ((probe & mask) >>> 0)) return { matches: false };
    return width < 24 ? { matches: true, wide: width } : { matches: true };
  }
  if (raw !== address) return { matches: false };
  return width < 64 ? { matches: true, wide: width } : { matches: true };
}

/** An IPv4 address as a number, `undefined` when it is no IPv4 address. */
function ipv4ToInt(address: string): number | undefined {
  const parts = address.split(".");
  if (parts.length !== 4) return undefined;
  let value = 0;
  for (const part of parts) {
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return undefined;
    value = value * 256 + octet;
  }
  return value;
}

/** The profile an instance language resolves to, or `undefined` when it is no language code. */
function profileOf(language: string): LangProfile | undefined {
  try {
    return resolveIndexLanguage(language);
  } catch {
    // An instance language that is no language code says nothing about the
    // language of the messages — it triggers no hint.
    return undefined;
  }
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}

export async function runDoctor(input: DoctorInput): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const settings = input.settings;
  const basePath = settings.server.basePath;

  const loaderPath = `${basePath}/static/loader.js`;
  const missingAccess = input.rocketchatError ?? "no access to the administration account";

  /** Reads a setting and turns an error into a red point. */
  const read = async (id: string): Promise<{ setting?: SetupSetting; error?: string }> => {
    if (input.rocketchat === null) return { error: missingAccess };
    try {
      return { setting: await input.rocketchat.getSetting(id) };
    } catch (error) {
      return { error: (error as Error).message };
    }
  };

  // 1. Loader script registered in Rocket.Chat.
  // P3/P4: the field is one of the three the bundle is built from, so its own
  // bytes are read here and reused by the bundle check.
  const SCRIPT_FIELDS = ["Custom_Script_Logged_In", "Custom_Script_Logged_Out", "Custom_Script_On_Logout"];
  const scripts: Array<{ id: string; value: string }> = [];
  {
    const { setting, error } = await read("Custom_Script_Logged_In");
    const script = text(setting);
    const ok = script !== undefined && script.includes(loaderPath);
    // Registered is not reachable: the loader must stand FIRST in the field.
    // Behind the operator's script it only runs if none of their statements
    // throws — the production case was a ReferenceError in their line 34.
    const first = ok && script !== undefined ? loaderFirst(script, loaderPath) : true;
    checks.push({
      id: "rocketchat.script",
      title: "Loader script registered in Rocket.Chat",
      ok,
      ...(ok && !first ? { warn: true } : {}),
      hint: ok
        ? first
          ? `Custom_Script_Logged_In loads ${loaderPath}`
          : `Custom_Script_Logged_In loads ${loaderPath}, but not as its first statement. Rocket.Chat runs the field as one function: an error in a statement above the loader keeps the magnifier from starting. Run "npm run setup" (or init) once — the loader moves to the front (docs/install.md).`
        : (error ?? `Custom_Script_Logged_In does not name ${loaderPath}. Set it with "npm run setup" or enter it by hand (docs/install.md).`),
      ...(script === undefined ? {} : { detail: script }),
    });
    if (script !== undefined) scripts.push({ id: "Custom_Script_Logged_In", value: script });
  }
  const unread: string[] = [];
  for (const id of SCRIPT_FIELDS.slice(1)) {
    const { setting, error } = await read(id);
    const value = text(setting);
    if (value !== undefined) scripts.push({ id, value });
    // A field that could not be read may carry the characters that cut the
    // bundle: saying nothing about it would be a green report on a guess.
    else if (error !== undefined || setting === undefined) unread.push(id);
  }

  // 2. The bundle the browser actually receives.
  {
    // 8.9 announces `Content-Length` as the number of UTF-16 code units of the
    // field content and writes the UTF-8 bytes, so every character outside ASCII
    // makes the served file shorter than announced — the browser cuts it and drops
    // it. The field itself names the exact loss, without depending on how the
    // client copes with the mismatch.
    const short = scripts
      .map((entry) => ({ id: entry.id, bytes: Buffer.byteLength(entry.value, "utf8") - entry.value.length }))
      .filter((entry) => entry.bytes > 0);
    const served = await input.servedScripts();
    if (!served.ok) {
      checks.push({
        id: "rocketchat.bundle",
        title: "The script bundle the browser receives is complete",
        ok: false,
        hint: served.hint,
      });
    } else {
      const announced = served.contentLength;
      const cut = announced !== undefined && announced !== served.byteLength;
      const broken = parseError(served.text);
      const carries = served.text.includes(loaderPath);
      // What the served file itself shows. A field with characters outside ASCII
      // that is not yet served (edit without the restart) must not read as if the
      // browser were already failing.
      const damaged = cut || !served.complete || broken !== undefined || !carries;
      const noticeable = short.length > 0 || unread.length > 0;
      checks.push({
        id: "rocketchat.bundle",
        title: "The script bundle the browser receives is complete",
        ok: !damaged,
        ...(!damaged && noticeable ? { warn: true } : {}),
        detail: `${served.byteLength} bytes`,
        hint:
          short.length > 0
            ? `${short.map((entry) => `${entry.id} (${entry.bytes} bytes outside ASCII)`).join(", ")}. Rocket.Chat announces the bundle's length in UTF-16 code units, so each of those bytes is missing from the served file and the browser drops the whole bundle. ` +
              (damaged
                ? `Run "npm run setup" (or init) once for \\uXXXX escapes; characters in Custom_Script_Logged_Out and _On_Logout are the operator's — write them by hand (docs/install.md, troubleshooting).`
                : `The served bundle is complete right now, so the entry is newer than what Rocket.Chat serves — it reads its settings on start. Restart Rocket.Chat, and write the characters as \\uXXXX (setup does that for Custom_Script_Logged_In).`)
            : unread.length > 0
              ? `${unread.join(", ")} could not be read, so it is unknown whether a character outside ASCII cuts the bundle. Check the read-only account's access (docs/operations.md, "Self check").`
              : cut
                ? `Rocket.Chat announced ${announced} bytes but ${served.byteLength} arrived — a difference of ${Math.abs((announced ?? 0) - served.byteLength)} bytes, so the browser drops the file. A proxy that rewrites or shortens responses is the usual cause (docs/install.md, troubleshooting).`
                : !served.complete
                  ? `The answer ended before the body was complete (${served.byteLength} bytes arrived, no Content-Length to compare), so what the browser receives is incomplete. Check the proxy between the service and Rocket.Chat (docs/install.md, step 4).`
                  : broken !== undefined
                    ? `The bundle does not parse (${broken}), so the browser drops it and no custom script runs. A truncated or hand-edited Custom_Script_* field is the usual cause (docs/install.md, troubleshooting).`
                    : !carries
                      ? `The bundle answers ${served.byteLength} bytes but does not name ${loaderPath}. Either Custom_Script_Logged_In does not carry it, or Rocket.Chat has not been restarted since it was written — it reads its settings on start.`
                      : `The bundle answers ${served.byteLength} bytes, it parses and it carries ${loaderPath}`,
      });
    }
  }

  // 3. Anchor set on the home page.
  {
    const { setting, error } = await read("Layout_Home_Body");
    const body = text(setting);
    const ok = body !== undefined && body.includes('id="rc-search-root"');
    checks.push({
      id: "rocketchat.anchor",
      title: "Anchor #rc-search-root on the home page",
      ok,
      hint: ok
        ? "Layout_Home_Body carries the anchor"
        : (error ?? 'Layout_Home_Body carries no <div id="rc-search-root">. Set it with "npm run setup" (docs/install.md).'),
    });
  }

  // 4. Anchor visible to everyone.
  {
    const { setting, error } = await read("Layout_Home_Custom_Block_Visible");
    const value = setting?.found === true ? setting.value : undefined;
    const ok = value === true;
    checks.push({
      id: "rocketchat.blockVisible",
      title: "Anchor visible to non-administrators too",
      ok,
      hint: ok
        ? "Layout_Home_Custom_Block_Visible is on"
        : (error ?? "Without Layout_Home_Custom_Block_Visible=true, 8.9 renders the block for administrators only (see compatibility, docs/compatibility.md). Set it with \"npm run setup\"."),
    });
  }

  // 5. Admin roles of the instance readable (the example query from the card).
  {
    if (input.rocketchat === null) {
      checks.push({
        id: "rocketchat.admin",
        title: "Admin roles of the instance readable",
        ok: false,
        hint: missingAccess,
      });
    } else {
      const me = await input.rocketchat.me();
      checks.push({
        id: "rocketchat.admin",
        title: "Admin roles of the instance readable",
        ok: me.ok,
        hint: me.ok
          ? `GET /api/v1/me answers as ${me.username ?? "?"} with roles ${(me.roles ?? []).join(", ")}`
          : (me.error ?? "GET /api/v1/me names no roles"),
      });
    }
  }

  // 6. Language of the instance.
  {
    const { setting, error } = await read("Language");
    const language = text(setting);
    // What is readable is the statement, not the value: 8.9 returns an empty
    // value as long as nobody has set an instance language, and the interface
    // then follows the account setting. That is no defect.
    //
    // K-096: a recognised instance language that resolves to another profile
    // than the configuration is a hint in yellow, not a defect — the service
    // cannot know whether the messages are actually German.
    const configured = settings.index.language;
    // An empty instance language is the normal case on 8.9 and no statement
    // about the language of the messages — it may not trigger a hint.
    const instanceProfile =
      language === undefined || language.length === 0 ? undefined : profileOf(language);
    const differs = instanceProfile !== undefined && instanceProfile !== configured;
    checks.push({
      id: "rocketchat.language",
      title: "Instance language read",
      ok: language !== undefined,
      ...(differs ? { warn: true } : {}),
      hint:
        language === undefined
          ? (error ?? "Language could not be read")
          : language.length === 0
            ? "Language is empty: the interface follows the account setting (language per person)"
            : differs
              ? `Rocket.Chat is set to "${language}"; the index uses the profile "${configured}" — set RCSEARCH_INDEX_LANGUAGE=${language} and rebuild if the messages are in that language.`
              : `Language is "${language}"; it matches the index language profile (${configured})`,
    });
  }

  // 7. Where a fresh login lands (P8).
  {
    const { setting, error } = await read("First_Channel_After_Login");
    const raw = text(setting);
    const channel = raw === undefined ? undefined : printableText(raw);
    const taken = channel !== undefined && channel.trim().length > 0;
    checks.push({
      id: "rocketchat.firstChannel",
      title: "A fresh login lands on the home page",
      ok: channel !== undefined,
      ...(taken ? { warn: true } : {}),
      hint:
        channel === undefined
          ? (error ?? "First_Channel_After_Login could not be read")
          : taken
            ? `First_Channel_After_Login sends a fresh login to "${channel}" instead of the home page; with display mode "home" the search is then not on the start page after login. Clear the setting if the start page should show it (docs/install.md, troubleshooting).`
            : "First_Channel_After_Login is empty: a fresh login lands on the home page",
    });
  }

  // 8. Language of the index against the setting (K-096).
  {
    const configured = settings.index.language;
    let built: LangProfile | undefined;
    let readFailed = false;
    let several = false;
    try {
      // An alias can carry several indices (added by hand). Then "the language
      // of the index" is no safe statement — a hint instead of red.
      several = (await input.aliasHolders()).length > 1;
      built = await input.builtLanguage();
    } catch {
      // The error text stays outside: a connection string carries credentials,
      // and the report is retrievable through the administration. The
      // reachability of OpenSearch is a check of its own.
      readFailed = true;
    }
    if (readFailed) {
      checks.push({
        id: "index.language",
        title: "Index language matches the setting",
        ok: true,
        warn: true,
        hint: `The language of the index could not be read (OpenSearch did not answer the mapping request); the configured profile is "${configured}".`,
      });
    } else if (built === undefined) {
      // No analyzer means no finding: red here would be an alarm without a
      // statement.
      checks.push({
        id: "index.language",
        title: "Index language matches the setting",
        ok: true,
        warn: true,
        hint: `The language of the index could not be read (no index under ${settings.index.alias} yet, or its mapping carries no language analyzer); a rebuild creates one with the profile "${configured}".`,
      });
    } else if (several) {
      checks.push({
        id: "index.language",
        title: "Index language matches the setting",
        ok: true,
        warn: true,
        hint: `The alias ${settings.index.alias} serves several indices; the language of the first one is "${built}", the configured profile is "${configured}". A rebuild leaves a single index under the alias.`,
      });
    } else if (built === configured) {
      checks.push({
        id: "index.language",
        title: "Index language matches the setting",
        ok: true,
        hint: `The index was built with the profile "${built}"; the setting names the same.`,
      });
    } else {
      // A change of language never happens silently: the index would otherwise
      // stay in the old chain, and nobody would see a reason for the rebuild.
      // Both ways are in the hint: whoever has a German archive wants to keep
      // the built chain, not the configured one.
      checks.push({
        id: "index.language",
        title: "Index language matches the setting",
        ok: false,
        hint: `The index was built with the profile "${built}"; RCSEARCH_INDEX_LANGUAGE asks for "${configured}" — set RCSEARCH_INDEX_LANGUAGE=${built} to keep the built profile, or rebuild (npm run index:rebuild) to switch to ${configured}.`,
      });
    }
  }

  // 9. Site URL matches the access (only the host counts).
  {
    const { setting, error } = await read("Site_Url");
    const siteUrl = text(setting);
    const siteHost = siteUrl === undefined ? undefined : hostOf(siteUrl);
    const loaderHost = input.loaderUrl.length > 0 ? hostOf(input.loaderUrl) : undefined;
    // Without the browser's address the check would compare the instance
    // address with itself and report green — a tautology (finding of the cold
    // review). The line is therefore red until the operator names it.
    const ok = siteHost !== undefined && loaderHost !== undefined && siteHost === loaderHost;
    checks.push({
      id: "server.siteUrl",
      title: "Site URL matches the address of the access",
      ok,
      hint:
        loaderHost === undefined
          ? "RCSEARCH_LOADER_URL is not set. Without the address under which the browser loads the loader, Rocket.Chat's Site_Url cannot be compared — please set it (deploy/env.example)."
          : ok
            ? `Site_Url and the access name the same host (${siteHost})`
            : (error ??
              `Site_Url (${siteUrl ?? "unknown"}) and the access (${input.loaderUrl}) name different hosts. Behind a proxy Rocket.Chat's Site_Url stays on its own address; if the host differs, login and permalinks break.`),
    });
  }

  // 10. Trusted proxy address against the proxy container in front (P7).
  //
  // A proxy in its own container arrives from that network, so `loopback` names
  // no proxy at all; such an installation had to set the address by hand. The
  // lookup needs the Docker socket, which the service container usually does not
  // have — then this stays a hint, never a red point.
  {
    const configured = (input.env.RCSEARCH_TRUST_PROXY ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    const named = configured.length === 0 ? "not set" : configured.join(", ");
    const probe = await input.proxyAddress();
    if (!probe.checked) {
      checks.push({
        id: "server.trustProxy",
        title: "Forwarded address of the proxy trusted",
        ok: true,
        warn: true,
        hint: `RCSEARCH_TRUST_PROXY is ${named}; whether it still names the proxy could not be checked (${probe.hint}).`,
      });
    } else if (probe.address === undefined) {
      const loopback = configured.length === 0 || configured.includes("loopback");
      // A container that publishes a web port but names itself as no proxy must
      // not be reported as "none publishes one".
      const unknown = probe.unknown ?? [];
      checks.push({
        id: "server.trustProxy",
        title: "Forwarded address of the proxy trusted",
        ok: true,
        ...(loopback && unknown.length === 0 ? {} : { warn: true }),
        hint:
          unknown.length > 0
            ? `${unknown.join(", ")} publishes a web port in ${probe.network} but does not look like a proxy, so the check cannot name it; RCSEARCH_TRUST_PROXY is ${named}. If that container is the proxy, set the variable to its address by hand.`
            : loopback
              ? `No container in ${probe.network} publishes port 80 or 443: the proxy runs on this host, and RCSEARCH_TRUST_PROXY is ${named}.`
              : `RCSEARCH_TRUST_PROXY is ${named}, but no container in ${probe.network} publishes port 80 or 443 — check that the address is still the proxy's.`,
      });
    } else {
      const verdicts = configured.map((entry) => trustsAddress(entry, probe.address ?? ""));
      const matching = verdicts.filter((verdict) => verdict.matches);
      const matches = matching.length > 0;
      const invalid = verdicts.some((verdict) => verdict.invalid === true);
      // The narrowest entry decides: naming a wide range beside the address is
      // no reason to complain about the range. An entry without a prefix is as
      // narrow as it gets.
      const full = (probe.address ?? "").includes(":") ? 128 : 32;
      const narrowest = Math.max(...matching.map((verdict) => verdict.wide ?? full));
      const wide = matching.length > 0 && narrowest < (full === 128 ? 64 : 24) ? narrowest : undefined;
      checks.push({
        id: "server.trustProxy",
        title: "Forwarded address of the proxy trusted",
        ok: true,
        ...(matches && wide === undefined ? {} : { warn: true }),
        detail: probe.address,
        hint: !matches
          ? invalid
            ? `RCSEARCH_TRUST_PROXY is ${named} — that is no address or network (a prefix from /0 to /32 for IPv4, /0 to /128 for IPv6). A container that publishes a web port answers at ${probe.address} in ${probe.network}; if it is the proxy, set RCSEARCH_TRUST_PROXY=${probe.address}.`
            : `A container that publishes a web port answers at ${probe.address} in ${probe.network}, but RCSEARCH_TRUST_PROXY is ${named} — the proxy got another address, or that address belongs to another application. If it is the proxy, set RCSEARCH_TRUST_PROXY=${probe.address} and restart the service.`
          : wide === undefined
            ? `A container that publishes a web port answers at ${probe.address} in ${probe.network}; RCSEARCH_TRUST_PROXY names it`
            : `RCSEARCH_TRUST_PROXY covers the proxy at ${probe.address} in ${probe.network}, but the range is wider than /${wide} — every client in it counts as one connection. Narrow it to the proxy's address (docs/config.md).`,
      });
    }
  }

  // 11. MongoDB reachable and readable.
  {
    const result = await input.mongoReadable();
    checks.push({
      id: "mongo.readable",
      title: "MongoDB reachable and readable",
      ok: result.ok,
      hint: result.ok ? (result.detail ?? "connection is up") : "MongoDB does not answer or the account may not read (RCSEARCH_MONGO_URL, docs/install.md, step 1).",
    });
  }

  // 12. OpenSearch reachable.
  {
    const result = await input.openSearchReachable();
    checks.push({
      id: "opensearch.reachable",
      title: "OpenSearch reachable",
      ok: result.ok,
      hint: result.ok ? (result.detail ?? "connection is up") : "OpenSearch does not answer (RCSEARCH_OPENSEARCH_URL, login).",
    });
  }

  // 13. Alias present.
  {
    let holders: string[] = [];
    let error: string | undefined;
    try {
      holders = await input.aliasHolders();
    } catch (caught) {
      error = redactCredentials((caught as Error).message);
    }
    const alias = settings.index.alias;
    checks.push({
      id: "opensearch.alias",
      title: "Index alias present",
      ok: holders.length > 0,
      hint:
        holders.length > 0
          ? `${alias} points at ${holders.join(", ")}`
          : (error ??
            `The alias ${alias} points at no index; the indexer builds it on start, the status card shows the progress.`),
    });
  }

  // 14. Loader reachable behind the proxy.
  {
    try {
      const response = await input.loaderFetch();
      const ok = response.status === 200 && response.body.includes("rc-search-nav");
      checks.push({
        id: "loader.reachable",
        title: "The service serves the loader",
        ok,
        hint: ok
          ? `The service serves the loader under ${loaderPath} (rc-search-nav included); the way through the proxy is checked by the browser (docs/install.md, step 5)`
          : `${input.loaderUrl} answers ${response.status}${response.body.includes("rc-search-nav") ? "" : " without rc-search-nav"}. Check the path in the proxy (deploy/proxy/, docs/install.md, step 4).`,
      });
    } catch (error) {
      checks.push({
        id: "loader.reachable",
        title: "The service serves the loader",
        ok: false,
        hint: `The service does not serve ${loaderPath}: ${(error as Error).message}`,
      });
    }
  }

  // 15. Key for stored secrets.
  {
    const key = input.env.RCSEARCH_SECRET_KEY ?? "";
    const ok = key.trim().length >= 32;
    checks.push({
      id: "secret.key",
      title: "Key for stored secrets set",
      ok,
      hint: ok
        ? "RCSEARCH_SECRET_KEY is set"
        : "RCSEARCH_SECRET_KEY is missing or shorter than 32 characters. Create it once: openssl rand -base64 48 (deploy/env.example).",
    });
  }

  // 16. Bind address.
  {
    const host = settings.server.host;
    const loopback = host === "127.0.0.1" || host === "::1" || host === "localhost";
    const allInterfaces = host === "0.0.0.0" || host === "::";
    const knownProxy = (input.env.RCSEARCH_TRUST_PROXY ?? "").trim().length > 0;
    // `0.0.0.0` is right in the container — but it is shielded by the port
    // mapping, which this process does not see. So it only counts as green with
    // a known proxy; otherwise the all-clear would be a claim (finding of the
    // cold review).
    const ok = loopback || (allInterfaces && knownProxy);
    checks.push({
      id: "server.bind",
      title: "Bind address not public",
      ok,
      hint: ok
        ? allInterfaces
          ? "Binds to all interfaces; RCSEARCH_TRUST_PROXY names the proxy, the port mapping must read 127.0.0.1 (deploy/compose.example.yml)."
          : `Binds only to the local loopback (${host}).`
        : allInterfaces
          ? "Binds to all interfaces without a known proxy. Either set RCSEARCH_TRUST_PROXY (then the proxy shields it) or bind the port mapping to 127.0.0.1."
          : `Binds to ${host}. For a proxy on the same machine use 127.0.0.1, in the container 0.0.0.0 with the port mapping bound to 127.0.0.1.`,
      detail: host,
    });
  }

  const now = input.now?.() ?? new Date();
  return { ok: checks.every((entry) => entry.ok), checkedAt: now.toISOString(), checks };
}
