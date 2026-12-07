// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Checks that every source file of the project carries an SPDX header
 * (PROJECT_RULES 1005, plan section 10, task 8.1).
 *
 *   node tools/check-spdx.mjs [--quiet]
 *
 * Checked are the directories that hold source code and the configuration files
 * in the root directory. The header must be in the first five lines and name
 * the identifier `AGPL-3.0-only` — the licence package.json and NOTICE carry.
 *
 * Not checked are the documentation and the operation files (Markdown, YAML,
 * JSON, Dockerfile, images). They carry the header voluntarily; a missing header
 * is no licence problem there, because the file is no program. Equally exempt
 * are generated or bought directories (node_modules, dist, .worktrees, .yesmem,
 * opensearch/resources).
 *
 * The check looks only at the first lines and demands no comment: a header
 * inside a string literal would pass. That is deliberately coarse — it should
 * find forgotten headers, not parse comments.
 *
 * Exit 0: every file carries the header. Exit 1: at least one does not; the
 * message names file and reason, so that the correction needs no search.
 */

import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * Directories with source code of their own, in the order of the project. The
 * loops' working material (own/scripts, own/e2e) stays versioned and keeps the
 * header; it just does not go into the image and the release. `e2e` stays in the
 * list: an `e2e/` left behind during a merge should not remain without a header
 * unnoticed.
 */
export const SCAN_DIRS = ["src", "web", "test", "scripts", "own/scripts", "own/e2e", "e2e", "tools", "lib", "eval", "deploy"];

/** Source files in the root directory; they lie in none of the directories above. */
export const SCAN_ROOT_FILES = ["vite.config.ts", "vite.loader.config.ts", "vitest.config.ts"];

/** Extensions that can carry a comment. */
const EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".js", ".mjs", ".cjs", ".css", ".html", ".sh"]);

/** Excluded path parts: generated, bought or foreign. */
const SKIP = new Set(["node_modules", "dist", "resources", ".yesmem", "test-results", "playwright-report"]);

const WANTED = "AGPL-3.0-only";
/** How many lines at the start of a file count as the header. */
const HEAD_LINES = 5;

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");

async function* walk(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (SKIP.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.isFile() && EXTENSIONS.has(entry.name.slice(entry.name.lastIndexOf(".")))) yield full;
  }
}

/** Position of the header: 1-based, or 0 when there is none. */
function spdxLine(text) {
  const lines = text.split(/\r?\n/, HEAD_LINES);
  const index = lines.findIndex((line) => /SPDX-License-Identifier:\s*AGPL-3\.0-only\b/.test(line));
  return index === -1 ? 0 : index + 1;
}

/**
 * Collects the files without a header under `root`. Directories that do not
 * exist are skipped: the same tool also runs on a subset of the tree.
 */
export async function collectProblems(root, dirs = SCAN_DIRS, rootFiles = []) {
  const problems = [];
  let checked = 0;
  for (const dir of dirs) {
    for await (const file of walk(join(root, dir))) {
      checked += 1;
      const text = await readFile(file, "utf8");
      if (text.trim().length === 0) continue;
      const line = spdxLine(text);
      if (line === 0) {
        problems.push(`${relative(root, file)}: no SPDX header in the first ${HEAD_LINES} lines`);
      }
    }
  }
  for (const name of rootFiles) {
    let text;
    try {
      text = await readFile(join(root, name), "utf8");
    } catch {
      continue;
    }
    checked += 1;
    if (text.trim().length === 0) continue;
    if (spdxLine(text) === 0) {
      problems.push(`${name}: no SPDX header in the first ${HEAD_LINES} lines`);
    }
  }
  return { checked, problems };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { checked, problems } = await collectProblems(ROOT, SCAN_DIRS, SCAN_ROOT_FILES);
  if (problems.length > 0) {
    process.stderr.write(`SPDX check: ${problems.length} of ${checked} files without a header\n`);
    for (const problem of problems) process.stderr.write(`  ${problem}\n`);
    process.stderr.write(`The header reads: // SPDX-License-Identifier: ${WANTED}\n`);
    process.exitCode = 1;
  } else if (!process.argv.includes("--quiet")) {
    process.stdout.write(`SPDX check: ${checked} files, all with SPDX-License-Identifier: ${WANTED}\n`);
  }
}
