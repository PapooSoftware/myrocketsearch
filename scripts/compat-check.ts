// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Compatibility check against a running Rocket.Chat instance (K-037).
 *
 * `own/reports/compat/8.9.md` records the assumptions MyRocketSearch rests on:
 * three setting ids, a few REST fields, three places in the loaded client. A new
 * Rocket.Chat version may change any of them. This script queries them on an
 * instance and writes a report — so an upgrade is a measurement and not a guess.
 *
 *   node scripts/compat-check.ts --url http://127.0.0.1:8190 \
 *     --admin mrs-admin --password-stdin  [--json] [--report <path>] [--skip-without-instance]
 *
 * The password comes from RCSEARCH_SETUP_PASSWORD or --password; on request from
 * standard input (--password-stdin), so it does not show up in the process list.
 * Without an instance and with --skip-without-instance the run ends with 0 and
 * the note "skipped" — so the CI line runs without a test system too.
 *
 * Not in the image: the script needs Playwright, and that does not belong in the
 * delivery (the Dockerfile does not copy `scripts/`).
 */

import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { chromium } from "@playwright/test";

/** The three settings an installation has to set. */
export const EXPECTED_SETTINGS = [
  "Custom_Script_Logged_In",
  "Layout_Home_Body",
  "Layout_Home_Custom_Block_Visible",
] as const;

/** Fields the service requires in `rocketchat_subscription` and `users`. */
export const SUBSCRIPTION_FIELDS = ["u._id", "rid", "t"] as const;
export const USER_FIELDS = ["_id", "username", "name", "type", "active", "roles"] as const;

/** Fields that occur only with an existing block and may therefore be absent. */
export const OPTIONAL_FIELDS = ["blocker", "blocked"] as const;

export type CheckState = "ok" | "missing" | "skipped";

export interface CompatResult {
  id: string;
  group: "settings" | "rest" | "ui";
  title: string;
  state: CheckState;
  detail: string;
}

export interface CompatReport {
  url: string;
  checkedAt: string;
  version: string | null;
  results: CompatResult[];
  /** False as soon as an assumption provably no longer holds. */
  ok: boolean;
}

/** Value under a dot path, or `undefined` when a link is missing. */
export function pick(doc: Record<string, unknown>, path: string): unknown {
  let current: unknown = doc;
  for (const part of path.split(".")) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

/**
 * How often a field occurs in the documents read.
 *
 * A required field that stands in no document is a finding (`missing`). A field
 * that occurs only in a special state (`blocker`/`blocked`, for example only with
 * a block) counts as `skipped` — not as a finding. A false red would be more
 * expensive here than an honest "not observed".
 *
 * The same holds when no documents were read at all: `subscriptions.get` returns
 * the subscriptions of the requesting person, and an administrator account is
 * often in no room. "Nothing read" yields no finding.
 */
export function evaluateFields(
  docs: ReadonlyArray<Record<string, unknown>>,
  fields: readonly string[],
  options: { optional?: boolean } = {},
): CompatResult[] {
  return fields.map((field) => {
    const present = docs.filter((doc) => pick(doc, field) !== undefined).length;
    const state: CheckState =
      present > 0
        ? "ok"
        : docs.length === 0 || options.optional === true
          ? "skipped"
          : "missing";
    return {
      id: `rest.feld.${field}`,
      group: "rest" as const,
      title: `Field ${field}`,
      state,
      detail:
        docs.length === 0
          ? "no documents read"
          : `${present} of ${docs.length} documents carry the field`,
    };
  });
}

/**
 * The verdict in the header of the report. "All assumptions confirmed" would be
 * a release the artifact does not cover as long as points could not be observed
 * (finding of the cold review on the report of 03.12.2026).
 */
export function verdict(report: CompatReport): string {
  const skipped = report.results.filter((entry) => entry.state === "skipped").length;
  const missing = report.results.filter((entry) => entry.state === "missing").length;
  const skippedText =
    skipped === 0 ? "" : `; ${skipped} ${skipped === 1 ? "assumption" : "assumptions"} not observable`;
  if (missing > 0) return `${missing} ${missing === 1 ? "assumption no longer holds" : "assumptions no longer hold"}${skippedText}`;
  return `no assumption disproved${skippedText}`;
}

export function renderMarkdown(report: CompatReport): string {
  const lines = [
    `# Compatibility check ${report.checkedAt.slice(0, 10)}`,
    "",
    `- Instance: ${report.url}`,
    `- Version: ${report.version ?? "(not reported)"}`,
    `- Checked: ${report.checkedAt}`,
    `- Result: ${verdict(report)}`,
    "",
    "| Group | Assumption | State | Finding |",
    "|---|---|---|---|",
  ];
  for (const result of report.results) {
    lines.push(`| ${result.group} | ${result.title} | ${result.state} | ${result.detail.replace(/\|/g, "/")} |`);
  }
  lines.push("");
  lines.push("State: `ok` means confirmed, `missing` means the assumption no longer holds (finding),");
  lines.push("`skipped` means not observable on this instance (no finding).");
  lines.push("");
  return lines.join("\n");
}

interface Args {
  url?: string;
  admin?: string;
  password?: string;
  passwordStdin: boolean;
  json: boolean;
  report?: string;
  skipWithoutInstance: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { passwordStdin: false, json: false, skipWithoutInstance: false };
  for (let index = 0; index < argv.length; index += 1) {
    const entry = argv[index];
    const next = (): string => {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${entry} needs a value.`);
      index += 1;
      return value;
    };
    switch (entry) {
      case "--url":
        args.url = next();
        break;
      case "--admin":
        args.admin = next();
        break;
      case "--password":
        args.password = next();
        break;
      case "--password-stdin":
        args.passwordStdin = true;
        break;
      case "--json":
        args.json = true;
        break;
      case "--report":
        args.report = next();
        break;
      case "--skip-without-instance":
        args.skipWithoutInstance = true;
        break;
      default:
        throw new Error(`unknown switch "${entry}"`);
    }
  }
  return args;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8").trim();
}

interface Session {
  userId: string;
  authToken: string;
  password: string;
}

async function call(
  baseUrl: string,
  path: string,
  options: { method?: string; body?: unknown; session?: Session; confirm?: boolean } = {},
): Promise<{ status: number; text: string }> {
  const headers: Record<string, string> = {};
  if (options.session) {
    headers["X-User-Id"] = options.session.userId;
    headers["X-Auth-Token"] = options.session.authToken;
  }
  if (options.confirm && options.session) {
    headers["x-2fa-method"] = "password";
    headers["x-2fa-code"] = createHash("sha256").update(options.session.password, "utf8").digest("hex");
  }
  let body: string | undefined;
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  const response = await fetch(new URL(path, baseUrl), {
    method: options.method ?? "GET",
    headers,
    ...(body === undefined ? {} : { body }),
    signal: AbortSignal.timeout(20_000),
  });
  return { status: response.status, text: await response.text() };
}

async function login(baseUrl: string, admin: string, password: string): Promise<Session> {
  const { status, text } = await call(baseUrl, "/api/v1/login", { method: "POST", body: { user: admin, password } });
  if (status !== 200) throw new Error(`Login as ${admin} failed (${status}).`);
  const parsed = JSON.parse(text) as { data?: { userId?: string; authToken?: string } };
  const userId = parsed.data?.userId;
  const authToken = parsed.data?.authToken;
  if (typeof userId !== "string" || typeof authToken !== "string") throw new Error("Login returned no token.");
  return { userId, authToken, password };
}

/** REST part: settings, subscription and user fields, version. */
async function restChecks(baseUrl: string, session: Session): Promise<{ results: CompatResult[]; version: string | null }> {
  const results: CompatResult[] = [];

  for (const id of EXPECTED_SETTINGS) {
    const { status } = await call(baseUrl, `/api/v1/settings/${encodeURIComponent(id)}`, { session });
    results.push({
      id: `einstellung.${id}`,
      group: "settings",
      title: `Setting ${id} present`,
      state: status === 200 ? "ok" : "missing",
      detail: status === 200 ? "GET answers 200" : `GET answers ${status}`,
    });
  }

  // Users: the fields roles, type and language are read from.
  const users = await call(baseUrl, "/api/v1/users.list?count=50", { session });
  if (users.status !== 200) {
    results.push({
      id: "rest.users",
      group: "rest",
      title: "GET /api/v1/users.list",
      state: "missing",
      detail: `answers ${users.status}; without this call /users is not checkable`,
    });
  } else {
    const docs = ((JSON.parse(users.text) as { users?: Array<Record<string, unknown>> }).users ?? []).slice(0, 50);
    results.push(...evaluateFields(docs, USER_FIELDS));
    // `language` sits in the client profile and is absent for accounts without a choice of their own.
    results.push(...evaluateFields(docs, ["language"], { optional: true }));
  }

  // Subscriptions: the fields room access and blocks are read from.
  const subs = await call(baseUrl, "/api/v1/subscriptions.get", { session });
  if (subs.status !== 200) {
    results.push({
      id: "rest.subscriptions",
      group: "rest",
      title: "GET /api/v1/subscriptions.get",
      state: "missing",
      detail: `answers ${subs.status}`,
    });
  } else {
    const docs = ((JSON.parse(subs.text) as { update?: Array<Record<string, unknown>> }).update ?? []) as Array<
      Record<string, unknown>
    >;
    results.push(...evaluateFields(docs, SUBSCRIPTION_FIELDS));
    results.push(...evaluateFields(docs, OPTIONAL_FIELDS, { optional: true }));
    if (docs.length === 0) {
      // `subscriptions.get` reads the subscriptions of the requesting person. An
      // administrative account is often in no room; then the fields are not
      // observable on this instance, and the report says so with the reason.
      results.push({
        id: "rest.subscriptions.leer",
        group: "rest",
        title: "Subscription fields observable",
        state: "skipped",
        detail: "the administrative account is in no room; for the field check use an account with rooms",
      });
    }
  }

  const info = await call(baseUrl, "/api/info");
  let version: string | null = null;
  if (info.status === 200) {
    const parsed = JSON.parse(info.text) as { version?: unknown };
    version = typeof parsed.version === "string" ? parsed.version : null;
  }
  return { results, version };
}

/**
 * Interface: the three places in the loaded client that MyRocketSearch depends
 * on. `[role=search]` may be absent — Rocket.Chat hides the header field, then
 * the floating button applies (own/reports/compat/8.9.md).
 */
async function domChecks(baseUrl: string, session: Session): Promise<CompatResult[]> {
  const results: CompatResult[] = [];
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext();
    await context.addInitScript(
      (values: { userId: string; authToken: string }) => {
        // The callback runs in the browser, not in Node: `window` is not available
        // to this script's tsconfig, globalThis is.
        const storage = (globalThis as unknown as { localStorage: { setItem(key: string, value: string): void } }).localStorage;
        storage.setItem("Meteor.userId", values.userId);
        storage.setItem("Meteor.loginToken", values.authToken);
        storage.setItem("Meteor.loginTokenExpires", new Date(Date.now() + 86_400_000).toISOString());
      },
      { userId: session.userId, authToken: session.authToken },
    );
    const page = await context.newPage();
    await page.goto(new URL("/home", baseUrl).toString(), { waitUntil: "domcontentloaded", timeout: 60_000 });
    await page.waitForSelector("a.rcx-sidebar-item, nav a[href='/home']", { timeout: 60_000 }).catch(() => undefined);

    const nav = await page.locator("a[href='/home']").count();
    results.push({
      id: "dom.navigation",
      group: "ui",
      title: "Navigation bar with a[href=\"/home\"]",
      state: nav > 0 ? "ok" : "missing",
      detail: `${nav} matches`,
    });

    const search = await page.locator("[role='search']").count();
    results.push({
      id: "dom.kopfsuche",
      group: "ui",
      title: "Header search field [role=\"search\"]",
      state: search > 0 ? "ok" : "skipped",
      detail: search > 0 ? `${search} matches` : "not present — the floating button carries the search",
    });

    await page.goto(new URL("/admin/workspace", baseUrl).toString(), { waitUntil: "domcontentloaded", timeout: 60_000 });
    const admin = await page
      .waitForSelector("nav[aria-label='Administration']", { timeout: 30_000 })
      .then(() => 1)
      .catch(() => 0);
    results.push({
      id: "dom.verwaltung", // lang-de
      group: "ui",
      title: "Administration sidebar nav[aria-label=Administration]",
      state: admin > 0 ? "ok" : "missing",
      detail: admin > 0 ? "found under /admin/workspace" : "not found under /admin/workspace",
    });
  } finally {
    await browser.close();
  }
  return results;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const url = (args.url ?? process.env.RCSEARCH_COMPAT_URL ?? "").replace(/\/+$/, "");
  if (url.length === 0) {
    if (args.skipWithoutInstance) {
      process.stdout.write("Compatibility check skipped: no instance given (--url or RCSEARCH_COMPAT_URL).\n");
      return;
    }
    throw new Error("No instance: set --url <address> or RCSEARCH_COMPAT_URL (or --skip-without-instance).");
  }
  const admin = args.admin ?? process.env.RCSEARCH_SETUP_ADMIN;
  if (!admin) throw new Error("Set --admin <account> or RCSEARCH_SETUP_ADMIN.");
  const password = args.passwordStdin ? await readStdin() : (args.password ?? process.env.RCSEARCH_SETUP_PASSWORD);
  if (!password) throw new Error("Password missing: --password, --password-stdin or RCSEARCH_SETUP_PASSWORD.");

  const session = await login(url, admin, password);
  const rest = await restChecks(url, session);
  const dom = await domChecks(url, session);
  const report: CompatReport = {
    url,
    checkedAt: new Date().toISOString(),
    version: rest.version,
    results: [...rest.results, ...dom],
    ok: ![...rest.results, ...dom].some((entry) => entry.state === "missing"),
  };

  if (args.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(renderMarkdown(report));
  }
  if (args.report !== undefined) {
    const path = args.report;
    // The JSON report sits next to the Markdown. If the path does not end in .md,
    // both would have the same name and the second write would overwrite the
    // first.
    const jsonPath = path.endsWith(".md") ? `${path.slice(0, -3)}.json` : `${path}.json`;
    const directory = dirname(path);
    if (directory.length > 0) await mkdir(directory, { recursive: true });
    await writeFile(path, renderMarkdown(report), { encoding: "utf8" });
    await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, { encoding: "utf8" });
    process.stderr.write(`Report: ${path} and ${jsonPath}\n`);
  }
  process.exitCode = report.ok ? 0 : 1;
}

if (import.meta.main === true) {
  main().catch((error: unknown) => {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = 2;
  });
}

/** The default location of the reports: working material, next to the 8.9 report. */
export function defaultReportPath(date: Date): string {
  return join("own", "reports", "compat", "berichte", `${date.toISOString().slice(0, 10)}.md`);
}
