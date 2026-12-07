// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Builds the word list for the compound decomposition of the German analyzer:
 *
 *   opensearch/resources/de/de_DE.words
 *
 * The file is not versioned (origin and licenses: NOTICE, section "Analyzer
 * resources"). Sources are the locally installed Debian packages hyphen-de and
 * hunspell-de-de-frami; the script downloads nothing from the net.
 *
 * Deliberately only a word list, no hyphenation patterns: Lucene puts the
 * patterns into a TernaryTree, which for German pattern sets of this size aborts
 * with ArrayIndexOutOfBoundsException (TernaryTree.java:146) or
 * StackOverflowError — measured in phase 0, see eval/REPORT.md. The decomposition
 * through a plain word list (dictionary_decompounder) does not have that limit.
 *
 *   node scripts/fetch-analyzer-resources.mjs [--hyphen-file <path>] [--hunspell-file <path>]
 *   node scripts/fetch-analyzer-resources.mjs --if-needed
 *
 * `--if-needed` creates nothing, it only decides whether the word list is needed
 * and present: exit 0 means "nothing to do", exit 11 means "create". The call
 * stands at the beginning of the setup service in deploy/compose.example.yml
 * (K-100): the distribution's packages are fetched only when the language
 * profile `de` is chosen and the file is missing; every further start does
 * nothing.
 */

import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveIndexLanguage } from "../src/index/language.ts";

const HYPHEN_FILE = "/usr/share/hyphen/hyph_de_DE.dic";
const HUNSPELL_FILE = "/usr/share/hunspell/de_DE_frami.dic";
// Anchored to the module, not to the working directory: the script deletes an old
// file there, and relative to the cwd that would be an access to foreign paths.
const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "opensearch", "resources", "de");

function argValue(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

/** Exit code of the check run: the word list still has to be created. */
const NEEDED = 11;

/**
 * Check run for the setup service: says whether something has to be done without
 * doing it. The decision depends on the language profile (only `de` decomposes
 * compounds) and on the file, not on the time of day — so the second start does
 * nothing.
 */
function reportIfNeeded() {
  const profile = resolveIndexLanguage(process.env.RCSEARCH_INDEX_LANGUAGE ?? "");
  if (profile !== "de") {
    console.log(`analyzer-resources: the profile "${profile}" needs no word list; nothing to do.`);
    process.exit(0);
  }
  const target = join(OUT_DIR, "de_DE.words");
  if (existsSync(target)) {
    console.log("analyzer-resources: the word list is present; nothing to do.");
    process.exit(0);
  }
  console.log(`analyzer-resources: the word list for profile "de" is missing; creating ${target}.`);
  process.exit(NEEDED);
}

/** Plain words, as hyph_de_DE.dic brings them for the COMPOUND feature. */
const WORD = /^[\p{L}][\p{L}\-.']*$/u;

/** FNV-1a over the characters, so the order is reproducibly scattered. */
function hash(text) {
  let value = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    value ^= text.charCodeAt(index);
    value = Math.imul(value, 0x01000193) >>> 0;
  }
  return value;
}

function readCompoundWords(text) {
  const words = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#") || line.startsWith("%")) continue;
    // Directives (COMPOUNDLEFTHYPHENMIN, NEXTLEVEL, …) and patterns with digits
    if (/^[A-Z]/.test(line) || /\d/.test(line)) continue;
    if (WORD.test(line)) words.push(line);
  }
  return words;
}

function readHunspellStems(text) {
  const words = new Set();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    if (/^\d+$/.test(line)) continue; // first line: number of entries
    const word = line.split(/[/\t]/)[0].trim(); // entry is "wort/FLAGS"
    if (word.length === 0 || !/\p{L}/u.test(word)) continue;
    words.add(word);
  }
  return words;
}

async function main() {
  if (process.argv.includes("--if-needed")) {
    reportIfNeeded();
    return;
  }
  const hyphenFile = argValue("--hyphen-file") ?? HYPHEN_FILE;
  const hunspellFile = argValue("--hunspell-file") ?? HUNSPELL_FILE;

  let hyphenText;
  try {
    // The file is ISO 8859-1; latin1 keeps the umlauts unchanged.
    hyphenText = (await readFile(hyphenFile)).toString("latin1");
  } catch {
    throw new Error(
      `Hyphenation dictionary missing: ${hyphenFile} not readable. Install it with "apt install hyphen-de".`,
    );
  }

  let hunspellText;
  try {
    // The encoding is declared in the .aff file (SET line); de_DE_frami is
    // ISO-8859-1. Without this evaluation all umlauts would be destroyed.
    const affPath = hunspellFile.replace(/\.dic$/, ".aff");
    const aff = (await readFile(affPath)).toString("latin1");
    const declared = /^SET\s+(\S+)/m.exec(aff)?.[1]?.toUpperCase();
    const encoding = declared === "UTF-8" || declared === "UTF8" ? "utf8" : "latin1";
    hunspellText = (await readFile(hunspellFile)).toString(encoding);
  } catch {
    throw new Error(
      `Word list missing: ${hunspellFile} not readable. Install it with "apt install hunspell-de-de-frami".`,
    );
  }

  const stems = readHunspellStems(hunspellText);
  const compoundWords = readCompoundWords(hyphenText);
  // Lower case: the analyzer puts lowercase before the decompounder, so the
  // dictionary forms have to be lower case too, otherwise they never apply.
  const words = new Set();
  for (const word of stems) words.add(word.toLowerCase());
  for (const word of compoundWords) words.add(word.toLowerCase());

  // The insertion order stays scattered: Lucene does build a CharArraySet from
  // the word list, but a sorted file has already led to degenerate trees in other
  // tools. A fixed hash keeps the file reproducible.
  const sorted = [...words].sort((a, b) => hash(a) - hash(b) || (a < b ? -1 : 1));

  await mkdir(OUT_DIR, { recursive: true });
  const wordPath = join(OUT_DIR, "de_DE.words");
  const payload = sorted.join("\n") + "\n";
  await writeFile(wordPath, payload, "utf8");
  // Remove leftovers of earlier versions: a pattern file left behind would still
  // be offered in the node's config directory although it is no longer created
  // (reasoning in the header of this file).
  await rm(join(OUT_DIR, "de_DE.xml"), { force: true });

  console.log(`${wordPath}  ${sorted.length} words, ${(payload.length / 1024).toFixed(0)} kB`);
  console.log(`  of which from hunspell-de-de-frami: ${stems.size}, from hyphen-de: ${compoundWords.length}`);
}

await main();
