// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Reports the lines of the published documents that still carry an internal work
 * reference: a work-item number, a person's name from the decision notes, a loop
 * or branch name, a path into the private board and the review-workflow phrases.
 * A published repository should not carry them; the reason behind a statement
 * stays, the reference goes.
 *
 *   node tools/check-references.mjs docs deploy/proxy
 *   node tools/check-references.mjs . --documents --strict
 *
 * The patterns live in tools/internal-markers.txt, one regular expression per
 * line, so the list can grow without a code change. Output is one
 * `file:line: <marker>` per hit and a count per requested path.
 *
 * `--documents` narrows the walk to the texts a reader of the repository sees:
 * Markdown and plain-text files, the two interface dictionaries and the issue
 * templates. A reference in a code comment is out of scope by decision — it is
 * not part of what the repository publishes as prose, and the gate would
 * otherwise have to distinguish comment from code on every line.
 *
 * Report mode is the default and exits 0 even on hits; `--strict` exits 1 on
 * any hit, which is how `npm run test:native` holds the line.
 *
 * Exempt: the private board, the working state of the loops, the project rules
 * (all three are excluded from the release), the marker list itself, and the
 * generated trees at any depth. The walk is the one of tools/check-language.mjs,
 * so both checks agree on what belongs to the tree.
 */

import { readFile, stat } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { filesUnder, normalized } from "./check-language.mjs";

const TOOL_DIR = dirname(fileURLToPath(import.meta.url));
const MARKER_FILE = join(TOOL_DIR, "internal-markers.txt");

/** Paths that are not published on purpose; matched as a prefix of the relative path. */
export const EXCLUDED_PATHS = [
  "own/",
  // The rules of the project are internal governance and stay German and
  // name-carrying by decision; the publishing step of the release leaves them
  // out (the export list excludes own/, .yesmem/ and this file).
  "PROJECT_RULES.md",
  // The list of markers has to name the markers; it is data, not prose.
  "tools/internal-markers.txt",
];

/** Extensions of a plain-text document. */
const DOCUMENT_EXTENSIONS = [".md", ".txt", ".html"];

/** Documents without an extension, and directories whose files are all published text. */
const DOCUMENT_FILES = ["NOTICE"];
const DOCUMENT_PREFIXES = ["web/i18n/", ".github/ISSUE_TEMPLATE/"];

/** Above this size a file is a generated dump, not prose. */
const MAX_FILE_BYTES = 2 * 1024 * 1024;

let cachedMarkers;

/**
 * The marker patterns, in file order. `#` starts a comment, empty lines are
 * skipped. Each line is a regular expression source; a bad one fails loudly
 * instead of silently disabling a marker.
 */
export async function internalMarkers() {
  if (cachedMarkers === undefined) {
    const text = await readFile(MARKER_FILE, "utf8");
    cachedMarkers = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"))
      .map((source) => ({ source, regex: new RegExp(source) }));
  }
  return cachedMarkers;
}

/** Whether a path belongs to the published text documents. */
export function isDocument(file) {
  if (DOCUMENT_FILES.includes(file)) return true;
  if (DOCUMENT_PREFIXES.some((prefix) => file.startsWith(prefix))) return true;
  return DOCUMENT_EXTENSIONS.includes(extname(file).toLowerCase());
}

/**
 * Looks for internal references under `paths`. Returns every hit with file,
 * line, the matched text and the marker that matched, plus the count per
 * requested path (the longest matching path wins, so `docs docs/install.md`
 * counts each file once).
 */
export async function checkReferences({ root, paths, exclude = [], documents = false }) {
  const markers = await internalMarkers();
  // Same normalization as the requested paths, so that `--exclude ./docs` hits
  // the same entries as `--exclude docs`.
  const skip = [...EXCLUDED_PATHS, ...exclude].map(normalized);
  const hits = [];
  const seen = new Set();
  let filesChecked = 0;
  for (const requested of paths) {
    for (const file of await filesUnder(root, requested, skip)) {
      if (seen.has(file)) continue;
      if (documents && !isDocument(file)) continue;
      seen.add(file);
      filesChecked += 1;
      const full = join(root, file);
      const size = (await stat(full)).size;
      if (size > MAX_FILE_BYTES) {
        process.stderr.write(`${file}: skipped, larger than ${MAX_FILE_BYTES / 1024 / 1024} MB\n`);
        continue;
      }
      const text = await readFile(full, "utf8");
      // A null byte marks a binary (a UTF-16 document looks like one here). Say
      // so instead of skipping it in silence: an unreported skip is a gate that
      // fails open.
      if (text.includes("\u0000")) {
        process.stderr.write(`${file}: skipped, binary\n`);
        continue;
      }
      const lines = text.split(/\r?\n/);
      for (let index = 0; index < lines.length; index += 1) {
        for (const marker of markers) {
          const match = marker.regex.exec(lines[index]);
          if (match !== null) {
            hits.push({ file, line: index + 1, text: lines[index], marker: marker.source, match: match[0] });
          }
        }
      }
    }
  }
  hits.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.marker.localeCompare(b.marker));
  const counts = new Map(paths.map((path) => [path, 0]));
  const longest = paths
    .map((path) => ({ key: path.replace(/^\.\/+/, "").replace(/\/+$/, "").replace(/^\.$/, ""), label: path }))
    .sort((a, b) => b.key.length - a.key.length);
  for (const hit of hits) {
    const owner = longest.find(
      (entry) => entry.key === "" || hit.file === entry.key || hit.file.startsWith(`${entry.key}/`),
    );
    if (owner !== undefined) counts.set(owner.label, counts.get(owner.label) + 1);
  }
  const perPath = [...counts]
    .map(([path, lines]) => ({ path, lines }))
    .sort((a, b) => a.path.localeCompare(b.path));
  return { hits, perPath, filesChecked };
}

const USAGE = `Usage: node tools/check-references.mjs <path>... [--exclude <path>[,<path>]] [--documents] [--strict]

  <path>        A file or directory to check, relative to the working directory.
  --exclude     Paths to leave out, comma separated; repeatable.
  --documents   Only the published text: Markdown and plain text, NOTICE, the
                interface dictionaries and the issue templates.
  --strict      Exit 1 when anything was found. Without it the run reports and
                exits 0.

The markers stand in tools/internal-markers.txt. Exempt: own/, PROJECT_RULES.md,
that marker list and the generated trees (node_modules, dist, .git, .yesmem) at
any depth.
`;

function parseArguments(argv) {
  const paths = [];
  const exclude = [];
  let strict = false;
  let documents = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--strict") {
      strict = true;
    } else if (argument === "--documents") {
      documents = true;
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
  return { paths, exclude, strict, documents };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Same reason as in the language check: `... | head` closes the pipe while the
  // run is still writing, and that must not surface as a crash.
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
        const { hits, perPath, filesChecked } = await checkReferences({
          root: process.cwd(),
          paths: options.paths,
          exclude: options.exclude,
          documents: options.documents,
        });
        // A run that read no document proves nothing: a mistyped path, a path
        // inside an excluded tree or a wrong mode. That is a call error (exit 2),
        // not a pass — otherwise "green" would only mean "checked nothing".
        if (options.documents && filesChecked === 0) {
          process.stderr.write("No document read: the requested paths hold no published text.\n");
          process.exitCode = 2;
        }
        // The verdict is set before the first byte goes out: a closed reader must
        // not turn a finding into a pass.
        if (options.strict && hits.length > 0) process.exitCode = 1;
        for (const hit of hits) process.stdout.write(`${hit.file}:${hit.line}: ${hit.match}\n`);
        if (hits.length > 0) process.stdout.write("\n");
        for (const entry of perPath) {
          process.stdout.write(`${entry.lines} ${entry.lines === 1 ? "line" : "lines"} in ${entry.path}\n`);
        }
        const files = new Set(hits.map((hit) => hit.file)).size;
        process.stdout.write(`${hits.length} ${hits.length === 1 ? "line" : "lines"} in ${files} ${files === 1 ? "file" : "files"}\n`);
      } catch (error) {
        process.stderr.write(`${error.message}\n`);
        process.exitCode = 2;
      }
    }
  }
}
