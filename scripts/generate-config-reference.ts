// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Generates the configuration reference from the settings schema
 * (task 8.1: "generate the configuration reference from the settings schema
 * instead of maintaining it by hand"; K-026: the same texts in English too).
 *
 *   node scripts/generate-config-reference.ts          # write files
 *   node scripts/generate-config-reference.ts --check  # check only (CI)
 *
 * The only source is `SETTINGS` from src/config/schema.ts; the English texts are
 * in `web/i18n/en.json`. A key that is missing there does not appear in
 * the reference either — and the other way round: a new setting in the schema
 * without a new run of this script makes `test/config-reference.test.mjs` fail.
 *
 * Grouping follows the key's prefix, in the order of first occurrence in the
 * schema. That keeps the reference in the same order as the table in the plan
 * (section 9) without maintaining a second order.
 */

import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { INFRA_KEYS, SETTINGS, type SettingSpec } from "../src/config/schema.ts";
/**
 * The English texts come from the interface's own book: one key per part
 * (`settings.<key>.effect` and so on) and one per option value. Reading them
 * here keeps a single source — the same file the interface uses.
 */
let cachedEnglishBook: Record<string, string> | undefined;

function englishBook(): Record<string, string> {
  if (cachedEnglishBook === undefined) {
    cachedEnglishBook = JSON.parse(readFileSync(join(ROOT, "web", "i18n", "en.json"), "utf8")) as Record<string, string>;
  }
  return cachedEnglishBook;
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export type ReferenceLanguage = "en";

const TARGETS: Readonly<Record<ReferenceLanguage, string>> = {
  en: join(ROOT, "docs", "config.md"),
};

/** Headings of the groups; prefixes without an entry appear with the prefix. */
const GROUP_TITLES: Readonly<Record<string, string>> = {
  mongo: "MongoDB",
  opensearch: "OpenSearch",
  server: "Service",
  auth: "Login and rights",
  rocketchat: "Rocket.Chat",
  search: "Search",
  service: "Roles of the process",
  log: "Log",
  metrics: "Operations and metrics",
  index: "Index",
  reconcile: "Reconcile",
  ui: "Interface and loader",
  filters: "Filters",
  agent: "Agent",
  saved: "Saved searches",
  privacy: "Privacy",
};

const KIND_LABELS: Readonly<Record<ReferenceLanguage, Readonly<Record<SettingSpec["kind"], string>>>> = {
  en: {
    string: "Text",
    number: "Integer",
    decimal: "Decimal",
    boolean: "on/off",
    list: "List, comma-separated",
    secret: "secret",
  },
};

/**
 * Environment variables the service reads directly and that therefore do not
 * appear in the settings schema (values from src/server.ts and src/cli/rcsearch.ts).
 */
const UNSCOPED: Readonly<Record<ReferenceLanguage, readonly { env: string; description: string }[]>> = {
  en: [
    { env: "RCSEARCH_DATA_DIR", description: "Directory of data.sqlite with settings and stream token; default `/data`." },
    {
      env: "RCSEARCH_SECRET_KEY",
      description:
        "Key to encrypt and decrypt stored provider credentials (AES-256-GCM, key derivation with scrypt). Without it no provider key can be stored.",
    },
  ],
};

/** The text before the table: two sources, precedence of the environment, meaning of the column. */
const PREAMBLE: Readonly<Record<ReferenceLanguage, readonly string[]>> = {
  en: [
    "<!-- SPDX-License-Identifier: AGPL-3.0-only -->",
    "",
    "# Configuration",
    "",
    "<!-- Generated from src/config/schema.ts and web/i18n/en.json:" +
      " node scripts/generate-config-reference.ts. Do not edit by hand; changes belong in the schema. -->",
    "",
    "Every setting has two sources: an environment variable at start and the field in the",
    "search page's administration area. A set environment variable takes precedence and appears",
    "locked in the administration area, so a GitOps configuration stays authoritative. Remove",
    "the variable and restart the service to fall back to the value stored in the",
    "administration area.",
    "",
    "The default column names the value that applies without an environment variable and",
    "without a stored value. Secrets are never shown, not even as a default. A write with",
    "`null` resets a value to that default (the provider profiles work the same way); `null`",
    "is rejected for secrets. An emptied multi-line field (`agent.systemPrompt`) counts as",
    "`null`.",
    "",
    "Every meaning has four parts: what the setting does, when a change takes effect,",
    "which values are typical and which side effects it has. The timing comes from the code",
    "that reads the setting; \"immediately\" means without a restart, \"after a restart\" means",
    "with the service's next start. For enumerations the stored token is followed by the word",
    "for it, for example `c` (Channel).",
    "",
  ],
};

/** The text after the table: variables outside the schema and pitfalls. */
const FOOTER: Readonly<Record<ReferenceLanguage, readonly string[]>> = {
  en: [
    "## Further environment variables",
    "",
    "The service reads these variables itself; they are not part of the settings schema because",
    "they concern the store or the encryption and are not changed at runtime.",
    "",
    "| Variable | Meaning |",
    "|---|---|",
    ...UNSCOPED.en.map((entry) => `| \`${entry.env}\` | ${escapeCell(entry.description)} |`),
    "",
    "## Notes that are easy to get wrong",
    "",
    "- **Values are strings from the environment.** A boolean is `true` or `false`,",
    "  a list is comma-separated (`c,p`), a decimal uses a dot (`0.2`).",
    "- **Environment variables win permanently.** Once set, the administration area",
    "  shows the field as locked; changing it there returns 409.",
    "- **Many settings are read once at start.** The meaning tells you which: request-bound",
    "  settings such as the interface, the filters and the agent take effect immediately,",
    "  while for example the page size, the recency weighting and the index settings wait",
    "  for the next start. A restart is always the safe choice after changing an",
    "  environment variable.",
    "- **Secrets are never shown.** Provider credentials are stored encrypted and",
    "  appear as \"set\" only; they are never part of the JavaScript delivered to the",
    "  browser.",
    "",
  ],
};

function escapeCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

/**
 * A multi-line default does not belong in the cell: the line break splits the
 * table row. It appears verbatim below the table.
 */
function isMultiline(spec: SettingSpec): boolean {
  return spec.fallback !== undefined && spec.fallback.includes("\n");
}

function groupOf(spec: SettingSpec): string {
  const dot = spec.key.indexOf(".");
  return dot === -1 ? spec.key : spec.key.slice(0, dot);
}

function defaultCell(spec: SettingSpec, language: ReferenceLanguage): string {
  if (spec.kind === "secret") return "— (secret)";
  if (spec.fallback === undefined || spec.fallback === "") return "— (empty)";
  if (isMultiline(spec)) return "multi-line, see below";
  if (spec.kind === "boolean") {
    return spec.fallback === "true" ? "on" : "off";
  }
  return `\`${spec.fallback}\``;
}

/** The stored value with the word for it, in the language of the reference. */
function optionText(spec: SettingSpec, value: string, language: ReferenceLanguage): string {
  const word = englishBook()[`settings.${spec.key}.option.${value}`];
  if (word === undefined) {
    throw new Error(`web/i18n/en.json lacks the option label for ${spec.key}.${value}`);
  }
  return `${value} = ${word}`;
}

function optionsLine(spec: SettingSpec, language: ReferenceLanguage): string {
  if (!spec.options || spec.options.length === 0) return "";
  const values = spec.options.map((option) => optionText(spec, option.value, language));
  return ` Allowed: ${values.join(", ")}.`;
}

function descriptionOf(spec: SettingSpec, language: ReferenceLanguage): string {
  // The four labels are the same the interface puts in front of each part.
  const labels = ["admin.desc.effect", "admin.desc.when", "admin.desc.typical", "admin.desc.limits"].map((key) => {
    const label = englishBook()[key];
    if (label === undefined) throw new Error(`web/i18n/en.json lacks ${key}`);
    return label;
  });
  const parts = ["effect", "when", "typical", "limits"].map((part) => {
    const value = englishBook()[`settings.${spec.key}.${part}`];
    // A silent fallback would write an empty cell into the reference and the
    // --check would stay green because it compares against the same output.
    if (value === undefined) {
      throw new Error(`web/i18n/en.json lacks the description for ${spec.key} (${part})`);
    }
    return value;
  });
  return parts.map((part, index) => `${labels[index]}: ${part}`).join(" ");
}

/**
 * The section "Environment only" (K-029).
 *
 * The connection to the infrastructure is not a form in the administration: it is
 * set through Compose or the environment variable and read at start. The list
 * comes from `INFRA_KEYS`, so documentation and lock do not drift apart.
 */const INFRA_SECTION: Readonly<Record<ReferenceLanguage, { heading: string; paragraphs: readonly string[]; setting: string; env: string; notes: readonly string[] }>> = {
  en: {
    heading: "Environment only",
    paragraphs: [
      "These settings connect the service to MongoDB, OpenSearch and Rocket.Chat or decide",
      "how it runs itself. In the administration area they appear read-only as the table",
      "\"Connection to the infrastructure\"; a write to one of these keys answers 400",
      "(\"belongs to the connection to the infrastructure\"). They are set through Compose or",
      "the environment variable, and the service reads them at start — a change takes",
      "effect only after a restart.",
    ],
    setting: "Setting",
    env: "Environment variable",
    notes: [
      "`metrics.token` is deliberately not in this list: the metrics endpoint reads the token on every request, so it can be replaced in the administration area without restarting the service. `log.level` stays a product setting for the same reason: it connects the service to nothing and only decides what the service writes about itself.",
      "A password inside an address (in `mongo.url` for example) appears as a mask in the table: user, host and path stay visible, the password does not.",
      "Every row of the table names where the value in effect comes from. A value stored earlier through the administration area stays in the store and applies again once the environment variable is gone; it can no longer be deleted here.",
    ],
  },
};

function infraLines(specs: readonly SettingSpec[], language: ReferenceLanguage): string[] {
  const text = INFRA_SECTION[language];
  // The same list src/admin/settingsView.ts locks against: a second derivation
  // (spec.infra) would be a second truth.
  const infra = specs.filter((spec) => INFRA_KEYS.includes(spec.key));
  if (infra.length === 0) return [];
  const lines = [`## ${text.heading}`, "", ...text.paragraphs, ""];
  lines.push(`| ${text.setting} | ${text.env} |`);
  lines.push("|---|---|");
  for (const spec of infra) lines.push(`| \`${spec.key}\` | \`${spec.env}\` |`);
  lines.push("");
  for (const note of text.notes) lines.push(note, "");
  return lines;
}

/** The complete text of one reference. */
export function renderReference(specs: readonly SettingSpec[], language: ReferenceLanguage = "en"): string {
  const groups: string[] = [];
  for (const spec of specs) {
    const group = groupOf(spec);
    if (!groups.includes(group)) groups.push(group);
  }

  const parts: string[] = [...PREAMBLE[language], ...infraLines(specs, language)];
  const headings = {
    setting: "Setting",
    env: "Environment variable",
    kind: "Type",
    fallback: "Default",
    meaning: "Meaning",
  };

  for (const group of groups) {
    const rows = specs.filter((spec) => groupOf(spec) === group);
    parts.push(`## ${GROUP_TITLES[group] ?? group}`);
    parts.push("");
    parts.push(`| ${headings.setting} | ${headings.env} | ${headings.kind} | ${headings.fallback} | ${headings.meaning} |`);
    parts.push("|---|---|---|---|---|");
    for (const spec of rows) {
      const description = escapeCell(`${descriptionOf(spec, language)}${optionsLine(spec, language)}`);
      parts.push(
        `| \`${spec.key}\` | \`${spec.env}\` | ${KIND_LABELS[language][spec.kind]} | ${defaultCell(spec, language)} | ${description} |`,
      );
    }
    for (const spec of rows) {
      // Secrets stay hidden, even when a default is multi-line.
      if (!isMultiline(spec) || spec.kind === "secret") continue;
      parts.push("", `**Default of \`${spec.key}\`, verbatim:**`, "", "```text", String(spec.fallback), "```");
    }
    parts.push("");
  }


  parts.push(...FOOTER[language]);
  return parts.join("\n");
}

async function main(): Promise<void> {
  if (process.argv.includes("--check")) {
    let stale = false;
    for (const language of ["en"] as const) {
      const text = renderReference(SETTINGS, language);
      let current: string;
      try {
        current = await readFile(TARGETS[language], "utf8");
      } catch {
        process.stderr.write(`${TARGETS[language]} is missing — run node scripts/generate-config-reference.ts.\n`);
        stale = true;
        continue;
      }
      if (current !== text) {
        process.stderr.write(`${TARGETS[language]} is not current — run node scripts/generate-config-reference.ts.\n`);
        stale = true;
      }
    }
    if (stale) {
      process.exitCode = 1;
      return;
    }
    process.stdout.write(`Configuration reference is current: ${SETTINGS.length} settings, English.\n`);
    return;
  }
  for (const language of ["en"] as const) {
    await writeFile(TARGETS[language], renderReference(SETTINGS, language), "utf8");
  }
  process.stdout.write(
    `Configuration reference written: ${SETTINGS.length} settings in ${new Set(SETTINGS.map(groupOf)).size} groups, English.\n`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
