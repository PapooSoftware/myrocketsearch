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
  now?: () => Date;
}

/** The text of a read setting, or `undefined` when the id is missing. */
function text(setting: SetupSetting | undefined): string | undefined {
  if (!setting || setting.found !== true) return undefined;
  return typeof setting.value === "string" ? setting.value : undefined;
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
  {
    const { setting, error } = await read("Custom_Script_Logged_In");
    const script = text(setting);
    const ok = script !== undefined && script.includes(loaderPath);
    checks.push({
      id: "rocketchat.script",
      title: "Loader script registered in Rocket.Chat",
      ok,
      hint: ok
        ? `Custom_Script_Logged_In loads ${loaderPath}`
        : (error ?? `Custom_Script_Logged_In does not name ${loaderPath}. Set it with "npm run setup" or enter it by hand (docs/install.md).`),
      ...(script === undefined ? {} : { detail: script }),
    });
  }

  // 2. Anchor set on the home page.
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

  // 3. Anchor visible to everyone.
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

  // 4. Admin roles of the instance readable (the example query from the card).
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

  // 5. Language of the instance.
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

  // 6. Language of the index against the setting (K-096).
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

  // 7. Site URL matches the access (only the host counts).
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

  // 8. MongoDB reachable and readable.
  {
    const result = await input.mongoReadable();
    checks.push({
      id: "mongo.readable",
      title: "MongoDB reachable and readable",
      ok: result.ok,
      hint: result.ok ? (result.detail ?? "connection is up") : "MongoDB does not answer or the account may not read (RCSEARCH_MONGO_URL, docs/install.md, step 1).",
    });
  }

  // 9. OpenSearch reachable.
  {
    const result = await input.openSearchReachable();
    checks.push({
      id: "opensearch.reachable",
      title: "OpenSearch reachable",
      ok: result.ok,
      hint: result.ok ? (result.detail ?? "connection is up") : "OpenSearch does not answer (RCSEARCH_OPENSEARCH_URL, login).",
    });
  }

  // 10. Alias present.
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

  // 11. Loader reachable behind the proxy.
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

  // 12. Key for stored secrets.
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

  // 13. Bind address.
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
