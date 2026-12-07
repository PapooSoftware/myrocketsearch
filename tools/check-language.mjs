// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Reports the lines that still carry German text (K-101). The project speaks
 * English outside the interface's German translations, the German search
 * aliases and the German analyzer.
 *
 *   node tools/check-language.mjs src/cli src/setup deploy scripts tools .github Dockerfile
 *   node tools/check-language.mjs deploy --exclude deploy/proxy --strict
 *
 * A line counts when it carries one of the letters only German uses (the three
 * umlauts and the sharp s) or a word from tools/german-words.txt. Output is one
 * `file:line` per hit and a count per requested path.
 *
 * Report mode is the default and exits 0 even on hits: the script is a
 * measuring instrument here and becomes a gate in test:native with K-101e.
 * `--strict` exits 1 on any hit.
 *
 * Two kinds of text stay German and are exempt: the paths in EXCLUDED_PATHS
 * (the German interface texts, the German analyzer's word data, the private
 * board), the generated trees in EXCLUDED_SEGMENTS at any depth, and every
 * file whose header line is the marker `lang-de-fixture` — test data that has to
 * be German to test German. The marker has to stand alone on one of the first
 * three lines; a sentence that merely mentions it does not exempt anything.
 *
 * One line can be exempted as well: a trailing comment that says exactly
 * `lang-de` (`// lang-de`, `# lang-de`, `<!-- lang-de -->`) marks a line that has
 * to show German. A German search alias is a feature, so the comment or the
 * documentation row that names it cannot be translated; the marker says so at the
 * line instead of leaving every run to re-explain the hit.
 *
 * The check reads lines, not syntax, so it cannot tell a comment from a string
 * and it does not parse the file. That is deliberate: it looks for prose a
 * reader would have to translate, and an umbrella of regexes over code would
 * miss exactly the comments that matter.
 */

import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const TOOL_DIR = dirname(fileURLToPath(import.meta.url));
const WORD_FILE = join(TOOL_DIR, "german-words.txt");

/** Paths that stay German on purpose; matched as a prefix of the relative path. */
export const EXCLUDED_PATHS = [
  "web/i18n/de.json",
  "own/",
  "opensearch/resources/",
  // Generated from the registry: third-party text, and every licence field reads
  // like the German preposition that shares those three letters.
  "package-lock.json",
  // Internal governance in German by Carsten's decision (export-ignore, K-103):
  // the repository publishes English text, the rules of the project are German.
  "PROJECT_RULES.md",
];

/**
 * Trees that hold no prose of the project, excluded wherever they sit. A
 * generator may write its output under a subdirectory (`web/dist`), so a
 * root-only prefix would miss it; the segments are compared per path element.
 */
export const EXCLUDED_SEGMENTS = ["node_modules", "dist", ".git", ".yesmem", ".worktrees", "test-results", "playwright-report"];

/**
 * Files of the local workspace that are gitignored and therefore not part of the
 * project: the operator's `.env` (which holds the test values in their own words,
 * not the example's) and the data extracts and recordings, which carry real
 * message text. The gate runs over the tree, so it would read them; a red run
 * caused by a file that CI never sees is a wrong red.
 */
export const EXCLUDED_FILES = [".env", ".env.local"];
export const EXCLUDED_SUFFIXES = [".jsonl", ".jsonl.gz", ".local"];

/**
 * A file whose header line is just this marker is German on purpose. The line
 * has to be the marker alone (a comment may wrap it), not a sentence that
 * mentions it: otherwise a document about the check would exempt itself.
 */
export const MARKER = "lang-de-fixture";

/**
 * A line whose trailing comment is just this marker keeps its German. Only the
 * end of the line counts: a prose sentence that mentions the marker exempts
 * nothing, and neither does a marker in the middle of a line.
 */
export const LINE_MARKER = "lang-de";

const LINE_MARKER_SUFFIX = /(?:\/\/|#|<!--)\s*lang-de\s*(?:-->)?\s*$/;

/** How many lines at the top count as the header. */
const MARKER_LINES = 3;

/** A comment prefix the marker line may carry, per file type. */
const COMMENT_PREFIX = /^\s*(#|\/\/|\/\*|<!--|\*)\s*/;
const COMMENT_SUFFIX = /\s*(\*\/|-->)\s*$/;

function isMarkerLine(line) {
  return line.replace(COMMENT_PREFIX, "").replace(COMMENT_SUFFIX, "").trim() === MARKER;
}

/** Above this size a file is a generated dump, not prose. */
const MAX_FILE_BYTES = 2 * 1024 * 1024;

/** The four letters only German uses, written as escapes to keep this file free of them. */
const GERMAN_LETTER = /[\u00e4\u00f6\u00fc\u00c4\u00d6\u00dc\u00df]/;

let cachedWords;

/** The word list, one word per line; `#` starts a comment. */
export async function germanWords() {
  if (cachedWords === undefined) {
    const text = await readFile(WORD_FILE, "utf8");
    cachedWords = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"));
  }
  return cachedWords;
}

/**
 * One pattern for the whole list. Each word matches in its listed spelling and
 * with a capital first letter — that is how a German word starts a sentence.
 * The pattern deliberately is not case-insensitive: `MIT` is the name of a
 * licence, not the German preposition, and an all-caps heading is not worth an
 * accusation on every licence field.
 */
export function germanWordPattern(words) {
  const escaped = words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const variants = escaped.flatMap((word) => [word, `${word[0]?.toUpperCase() ?? ""}${word.slice(1)}`]);
  return new RegExp(`\\b(?:${variants.join("|")})\\b`);
}

/**
 * Path as the check compares it: relative, forward slashes, no trailing slash,
 * `.` as "". Exported so the reference check normalizes its exclusions the same
 * way.
 */
export function normalized(path) {
  const slashed = path.split(sep).join("/").replace(/^\.\/+/, "");
  const trimmed = slashed.replace(/\/+$/, "");
  return trimmed === "." ? "" : trimmed;
}

/** An exemption covers the path itself and everything below it, matched on a separator. */
function startsWithAny(path, prefixes) {
  return prefixes.some((prefix) => {
    const trimmed = prefix.replace(/\/$/, "");
    return path === trimmed || path.startsWith(`${trimmed}/`);
  });
}

/** A generated tree is skipped wherever it sits, not only at the root. */
function hasExcludedSegment(path) {
  return path.split("/").some((segment) => EXCLUDED_SEGMENTS.includes(segment));
}

/** The operator's own files: gitignored, not versioned, not the project's prose. */
function isLocalWorkspaceFile(path) {
  const name = path.split("/").pop() ?? "";
  return EXCLUDED_FILES.includes(name) || EXCLUDED_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

function isSkipped(path, skip) {
  return startsWithAny(path, skip) || hasExcludedSegment(path) || isLocalWorkspaceFile(path);
}

async function* walk(root, directory, skip) {
  const entries = await readdir(join(root, directory), { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const relative = directory === "" ? entry.name : `${directory}/${entry.name}`;
    // A symbolic link is not followed: the check reports on this tree, not on
    // whatever it points at.
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (isSkipped(`${relative}/`, skip)) continue;
      yield* walk(root, relative, skip);
    } else if (entry.isFile()) {
      if (isSkipped(relative, skip)) continue;
      yield relative;
    }
  }
}

/**
 * The files of one requested path, in a stable order. Exported so that the
 * reference check walks the tree the same way, with exemptions of its own.
 */
export async function filesUnder(root, requested, skip) {
  const path = normalized(requested);
  // The check reports on the tree under `root`; a path argument may not leave it.
  if (path.split("/").includes("..")) throw new Error(`${requested}: a path may not leave the working directory`);
  if (isSkipped(path, skip)) return [];
  // `lstat`: a link is not followed here either, for the same reason as in walk.
  const info = await lstat(path === "" ? root : join(root, path)).catch(() => null);
  if (info === null) throw new Error(`${requested}: no such path`);
  if (info.isSymbolicLink()) return [];
  if (info.isFile()) return [path];
  const files = [];
  // `""` means the working directory itself: walk() then yields `own/x`, not `./own/x`,
  // so that the exemptions keep matching.
  for await (const file of walk(root, path, skip)) files.push(file);
  return files;
}

/**
 * Looks for German lines under `paths`. Returns every hit with file and line,
 * and the count per requested path (the longest matching path wins, so
 * `deploy deploy/proxy` counts every file once).
 */
export async function checkLanguage({ root, paths, exclude = [] }) {
  const pattern = germanWordPattern(await germanWords());
  const skip = [...EXCLUDED_PATHS, ...exclude].map(normalized);
  const hits = [];
  const seen = new Set();
  for (const requested of paths) {
    for (const file of await filesUnder(root, requested, skip)) {
      if (seen.has(file)) continue;
      seen.add(file);
      const full = join(root, file);
      const size = (await stat(full)).size;
      // A generated dump is not prose, and reading it whole would only end the
      // run. Say so instead of skipping in silence.
      if (size > MAX_FILE_BYTES) {
        process.stderr.write(`${file}: skipped, larger than ${MAX_FILE_BYTES / 1024 / 1024} MB\n`);
        continue;
      }
      const text = await readFile(full, "utf8");
      // A null byte marks a binary.
      if (text.includes("\u0000")) continue;
      const lines = text.split(/\r?\n/);
      if (lines.slice(0, MARKER_LINES).some(isMarkerLine)) continue;
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        if (LINE_MARKER_SUFFIX.test(line)) continue;
        if (GERMAN_LETTER.test(line) || pattern.test(line)) {
          hits.push({ file, line: index + 1, text: line });
        }
      }
    }
  }
  hits.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  // Attribution keeps the label the caller typed and matches on the normalized
  // path; the longest match wins, so `deploy deploy/proxy` counts each file once.
  const longest = paths
    .map((path) => ({ key: normalized(path), label: path }))
    .sort((a, b) => b.key.length - a.key.length);
  const counts = new Map(paths.map((path) => [path, 0]));
  for (const hit of hits) {
    const owner = longest.find(
      (entry) => entry.key === "" || hit.file === entry.key || hit.file.startsWith(`${entry.key}/`),
    );
    if (owner !== undefined) counts.set(owner.label, counts.get(owner.label) + 1);
  }
  const perPath = [...counts]
    .map(([path, lines]) => ({ path, lines }))
    .sort((a, b) => a.path.localeCompare(b.path));
  return { hits, perPath };
}

const USAGE = `Usage: node tools/check-language.mjs <path>... [--exclude <path>[,<path>]] [--strict]

  <path>        A file or directory to check, relative to the working directory.
  --exclude     Paths to leave out, comma separated; repeatable.
  --strict      Exit 1 when anything was found. Without it the run reports and
                exits 0.

German text is a line with an umlaut or the sharp s, or with a word from
tools/german-words.txt. Exempt: web/i18n/de.json, own/, opensearch/resources/,
the generated trees (node_modules, dist, .git, .yesmem) at any depth, any file
whose header line is just the marker lang-de-fixture, and any line whose trailing
comment is just the marker lang-de.
`;

function parseArguments(argv) {
  const paths = [];
  const exclude = [];
  let strict = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--strict") {
      strict = true;
    } else if (argument === "--exclude") {
      const value = argv[index + 1];
      if (value === undefined) throw new Error("--exclude needs a value");
      exclude.push(...value.split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0));
      index += 1;
    } else if (argument === "--help" || argument === "-h") {
      process.stdout.write(USAGE);
      process.exit(0);
    } else if (argument.startsWith("--")) {
      throw new Error(`unknown option ${argument}`);
    } else {
      paths.push(argument);
    }
  }
  return { paths, exclude, strict };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // `node tools/check-language.mjs src | head` closes the pipe while the check is
  // still writing; without this handler the EPIPE arrives as an unhandled stream
  // error and the run dies with a stack trace instead of answering the reader.
  process.stdout.on("error", (error) => {
    if (error.code === "EPIPE") process.exit(process.exitCode ?? 0);
    throw error;
  });
  let options;
  try {
    options = parseArguments(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n\n${USAGE}`);
    process.exitCode = 2;
  }
  if (options !== undefined) {
    if (options.paths.length === 0) {
      process.stderr.write(`No path given.\n\n${USAGE}`);
      process.exitCode = 2;
    } else {
      try {
        const { hits, perPath } = await checkLanguage({ root: process.cwd(), paths: options.paths, exclude: options.exclude });
        // The verdict is set before the first byte goes out: a reader that closes
        // early (EPIPE) ends the run below and must not turn a finding into a
        // pass — a gate that fails open is worse than no gate.
        if (options.strict && hits.length > 0) process.exitCode = 1;
        for (const hit of hits) process.stdout.write(`${hit.file}:${hit.line}\n`);
        if (hits.length > 0) process.stdout.write("\n");
        for (const entry of perPath) {
          process.stdout.write(`${entry.lines} ${entry.lines === 1 ? "line" : "lines"} in ${entry.path}\n`);
        }
        const files = new Set(hits.map((hit) => hit.file)).size;
        process.stdout.write(`${hits.length} ${hits.length === 1 ? "line" : "lines"} in ${files} ${files === 1 ? "file" : "files"}\n`);
      } catch (error) {
        // A mistyped path is a call error, not a finding: exit 2 keeps it apart
        // from the `--strict` verdict 1.
        process.stderr.write(`${error.message}\n`);
        process.exitCode = 2;
      }
    }
  }
}
