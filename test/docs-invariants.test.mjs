// SPDX-License-Identifier: AGPL-3.0-only

// Documentation invariants (K-038, K-039): English is the primary language, a
// German version must not sit beside it as a translation, and no relative link
// points into the void. The check needs no third-party packages and runs with
// `npm run test:native` — the same environment as the other invariants.
//
// Deliberately coarse: what is checked is the directory, not the content.
// Whether a German paragraph really is German no script can decide; whether a
// version is missing or the link to it points nowhere, it can.

import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const canonicalDir = join(root, "docs");
const germanDir = join(canonicalDir, "de"); // must no longer exist

/** Documentation files of one level: Markdown (and HTML, should one return). */
const DOC_EXTENSIONS = [".md", ".html"];

function filesIn(dir) {
  // A missing directory is the finding the checks below are meant to report
  // ("no German version: ..."); an ENOENT while listing would be an error
  // message about the way instead of about the matter.
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && DOC_EXTENSIONS.some((ext) => entry.name.endsWith(ext)))
    .map((entry) => entry.name)
    .sort();
}

test("there is no German version under docs/de/ any more", () => {
  // Carsten's decision, 2026-12-04: documentation is English only. A docs/de/
  // that reappears is therefore a regression, not an oversight.
  assert.equal(existsSync(germanDir), false, "docs/de/ exists again");
});


test("no page links to a German version", () => {
  const forbidden = /\]\((?:de\/|\.\.\/)|href=["'][^"']*\/de\//;
  for (const name of filesIn(canonicalDir)) {
    const text = readFileSync(join(canonicalDir, name), "utf8");
    assert.equal(forbidden.test(text), false, `docs/${name} links to a German version`);
  }
});

// ---------------------------------------------------------------------------
// Link check: relative links have to point to a file that exists.
// ---------------------------------------------------------------------------

/** All documentation files under docs/. */
function walkDocs(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkDocs(full, out);
    else if (DOC_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) out.push(full);
  }
  return out;
}

/** Links that mean no file in the repository. */
function isExternal(target) {
  return (
    target === "" ||
    target.startsWith("#") ||
    target.startsWith("http://") ||
    target.startsWith("https://") ||
    target.startsWith("mailto:") ||
    // A leading slash is an address of the application (such as /home on the
    // compatibility page), not a path in the repository.
    target.startsWith("/")
  );
}

/** Targets from Markdown links and HTML attributes, without double counting. */
function linksOf(text) {
  const targets = [];
  // Markdown allows a title behind the target: [text](file.md "title").
  for (const match of text.matchAll(/\]\(\s*([^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g)) targets.push(match[1]);
  for (const match of text.matchAll(/(?:href|src)=["']([^"']+)["']/g)) targets.push(match[1]);
  return targets;
}

test("no relative link in the docs points into the void", () => {
  const files = [...walkDocs(canonicalDir), join(root, "README.md"), join(root, "SECURITY.md"), join(root, "CONTRIBUTING.md")];
  const problems = [];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const target of linksOf(text)) {
      if (isExternal(target)) continue;
      const path = target.split("#")[0];
      if (path === "") continue;
      let decoded;
      try {
        decoded = decodeURIComponent(path);
      } catch {
        // A single percent sign in the target would otherwise end the whole
        // check with a parser abort instead of reporting the link.
        problems.push(`${relative(root, file)} -> ${target} (not a valid percent expression)`);
        continue;
      }
      const resolved = resolve(dirname(file), decoded);
      // A link that points out of the repository is dead in the release package
      // even when the target exists on this machine (such as /etc/passwd).
      if (resolved !== root && !resolved.startsWith(root + sep)) {
        problems.push(`${relative(root, file)} -> ${target} (points out of the repository)`);
        continue;
      }
      if (!existsSync(resolved)) {
        problems.push(`${relative(root, file)} -> ${target}`);
      }
    }
  }
  assert.deepEqual(problems, [], `dead links:\n${problems.join("\n")}`);
});

test("docs/ holds only published material, no loop reports or working notes", () => {
  // K-039: reports, plan and test-system documentation live under own/reports/;
  // they are not published and therefore do not belong in docs/.
  const forbidden = filesIn(canonicalDir).filter(
    (name) => name.endsWith("-report.md") || name === "plan.md" || name === "testsystem.md",
  );
  assert.deepEqual(forbidden, [], `in docs/ instead of own/reports/: ${forbidden.join(", ")}`);
  assert.equal(existsSync(join(canonicalDir, "compat")), false, "docs/compat/ belongs under own/reports/compat/");
});

// ---------------------------------------------------------------------------
// References from the program into the instructions: a hint that names a step
// the document does not have sends the operator into a dead end (K-108).
// ---------------------------------------------------------------------------

/** All TypeScript sources below a directory. */
function sourcesIn(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) sourcesIn(full, out);
    else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) out.push(full);
  }
  return out;
}

/** The headings of a document, without the leading `#`s. Fenced code is skipped:
 * a `# comment` inside a block is no heading and would excuse a dead reference. */
function headingsOf(text) {
  const headings = [];
  let fenced = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    if (/^#{1,6}\s+\S/.test(line)) headings.push(line.replace(/^#+\s+/, "").trim());
  }
  // An odd number of fences would silently swallow every later heading and turn
  // a live reference into a reported dead one: say so instead of guessing.
  assert.equal(fenced, false, "the document has an unbalanced code fence; its headings cannot be read");
  return headings;
}

/** What a reference names behind the file name: a step, an appendix, a section. */
function referenceOf(after) {
  // The connector between the file name and the part: ", ", " (", ". ", " — ".
  const rest = after.replace(/^[^\S\n]*[,(.\-–—]?[^\S\n]*/, "");
  const step = /^(?:step[s]?|#step-)[^\S\n]*(\d+)/i.exec(rest);
  const appendix = /^appendix[^\S\n]+([A-Z])\b/.exec(rest);
  // Quoted ("Self check") or bare (trustProxy) — the program writes both.
  const section = /^section[^\S\n]+"([^"]+)"/i.exec(rest) ?? /^section[^\S\n]+([A-Za-z][\w.-]*)/i.exec(rest);
  return {
    ...(step === null ? {} : { step: step[1] }),
    ...(appendix === null ? {} : { appendix: appendix[1] }),
    ...(section === null ? {} : { section: section[1] }),
  };
}

test("the reference reader understands the forms the program writes", () => {
  // The invariant below is only as good as this: a form it does not recognise is
  // silently unchecked.
  for (const after of [", step 4", " step 4", " (step 4)", "#step-4", ", steps 4 and 5", ". Step 4"]) {
    assert.equal(referenceOf(after).step, "4", `form ${JSON.stringify(after)} is not read as step 4`);
  }
  assert.equal(referenceOf(", appendix A").appendix, "A");
  assert.equal(referenceOf(', section "Self check"').section, "Self check");
  assert.equal(referenceOf(", section trustProxy").section, "trustProxy");
  assert.deepEqual(referenceOf(" is documented").step, undefined);
});

test("a reference from the program to a document names a part that exists", () => {
  // The check is coarse on purpose: it reads the reference as the operator would
  // ("docs/install.md, step 7") and asks the document whether it has one.
  const problems = [];
  for (const file of sourcesIn(join(root, "src"))) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(/docs\/([A-Za-z0-9_-]+\.md)/g)) {
      const name = match[1];
      const path = join(canonicalDir, name);
      const at = relative(root, file);
      if (!existsSync(path)) {
        problems.push(`${at}: docs/${name} does not exist`);
        continue;
      }
      // The reference continues behind the file name: ", step 4", "(step 4)",
      // "#step-4", ", appendix A", ', section "Self check"'. A comment may wrap
      // the line, so the window is read as one line.
      const raw = text.slice((match.index ?? 0) + match[0].length, (match.index ?? 0) + match[0].length + 80);
      const after = raw.replace(/\s*\*\s*/g, " ").replace(/\s+/g, " ");
      const headings = headingsOf(readFileSync(path, "utf8"));
      const reference = referenceOf(after);
      const has = (pattern) => headings.some((heading) => new RegExp(pattern, "i").test(heading));
      if (reference.step !== undefined && !has(`^step\\s+${reference.step}\\b`)) {
        problems.push(`${at}: docs/${name} has no step ${reference.step}`);
      }
      if (reference.appendix !== undefined && !has(`^appendix\\s+${reference.appendix}\\b`)) {
        problems.push(`${at}: docs/${name} has no appendix ${reference.appendix}`);
      }
      if (
        reference.section !== undefined &&
        !headings.some((heading) => heading.toLowerCase().includes(reference.section.toLowerCase()))
      ) {
        problems.push(`${at}: docs/${name} has no section "${reference.section}"`);
      }
    }
  }
  assert.deepEqual(problems, [], `dead references into the documentation:\n${problems.join("\n")}`);
});

test("the publication names no internal working material", () => {
  // K-039/K-061: own/ is versioned but excluded from release and image
  // (.gitattributes, .dockerignore). A reference from the publication into it
  // would be a dead end in the release — as a link, as a path in the running
  // text and as a command in a code block alike. Therefore every occurrence is
  // checked, not only the link.
  const files = [...walkDocs(canonicalDir), join(root, "README.md"), join(root, "SECURITY.md"), join(root, "CONTRIBUTING.md")];
  const problems = [];
  for (const file of files) {
    const lines = readFileSync(file, "utf8").split(/\r?\n/);
    lines.forEach((line, index) => {
      if (line.includes("own/")) problems.push(`${relative(root, file)}:${index + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(problems, [], `references to internal working material:\n${problems.join("\n")}`);
});
