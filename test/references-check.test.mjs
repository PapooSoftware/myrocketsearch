// SPDX-License-Identifier: AGPL-3.0-only

// Invariants of the reference check: it has to find every internal marker — the
// work-item number, a person's name from the decision notes, a loop or branch
// name, a path into the private board and the review-workflow phrases — has to
// leave ordinary English alone, has to honour every exemption, and with
// `--documents` has to leave the code files alone (a reference in a comment is
// out of scope by decision).
//
// The markers are assembled from parts here on purpose: this file sits in the
// published tree, and a check that reads documents should not have to be
// trusted to ignore its own test data.
//
// The command line is checked for the two exit codes, because `--strict` is what
// holds the line in `npm run test:native`.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkReferences, internalMarkers, isDocument } from "../tools/check-references.mjs";

const script = join(dirname(fileURLToPath(import.meta.url)), "..", "tools", "check-references.mjs");

const ITEM = "K-" + "123";
const ITEM_SUFFIXED = "K-" + "101" + "e2";
const PERSON = "Cars" + "ten";
const LOOP = "yes" + "loop";
const BOARD = "own/" + "board";
const COLD = "cold " + "review";
const CONSEQUENCE = "consequence " + "review";
const SECURITY = "security " + "review";
const FINDING = "finding " + "of the " + "review";
const FOLLOW_UP = "follow-up " + "check";
const REVIEW_FINDING = "review " + "finding";
const PLACEHOLDER = "K-" + "0xx";

async function fixture(files) {
  const root = await mkdtemp(join(tmpdir(), "mrs-references-"));
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }
  return root;
}

function run(args, cwd) {
  return new Promise((resolve) => {
    execFile(process.execPath, [script, ...args], { cwd }, (error, stdout, stderr) => {
      resolve({ code: error === null ? 0 : (error.code ?? 1), stdout, stderr });
    });
  });
}

test("a work-item number is reported with file and line", async () => {
  const root = await fixture({
    "src/a.ts": `// SPDX-License-Identifier: AGPL-3.0-only\n\nexport const a = 1;\n// Fixed the retry (${ITEM}).\n`,
  });
  try {
    const { hits } = await checkReferences({ root, paths: ["src"] });
    assert.deepEqual(hits.map((hit) => `${hit.file}:${hit.line}`), ["src/a.ts:4"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a suffixed work-item number is reported as well", async () => {
  const root = await fixture({ "test/b.test.ts": `// Covered by ${ITEM_SUFFIXED}.\n` });
  try {
    const { hits } = await checkReferences({ root, paths: ["test"] });
    assert.deepEqual(hits.map((hit) => hit.match), [ITEM_SUFFIXED]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("four digits behind the dash are no work-item number", async () => {
  // A version-like token must not trip the check; otherwise the gate becomes a
  // false alarm that gets loosened until it proves nothing.
  const root = await fixture({ "src/c.ts": "// Format K-2026 is not an item.\n" });
  try {
    const { hits } = await checkReferences({ root, paths: ["src"] });
    assert.deepEqual(hits, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("person, loop and board path are reported", async () => {
  const root = await fixture({
    "src/d.ts": `// Decided by ${PERSON} on 2 December.\n// Branch ${LOOP}/names.\n// See ${BOARD}/3-in-arbeit.\n`,
  });
  try {
    const { hits } = await checkReferences({ root, paths: ["src"] });
    assert.deepEqual(hits.map((hit) => hit.line), [1, 2, 3]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("every review-workflow phrase is reported", async () => {
  const root = await fixture({
    "src/e.ts": [
      `// A fixed after the ${COLD}.`,
      `// B fixed after the ${CONSEQUENCE}.`,
      `// C fixed after the ${SECURITY}.`,
      `// D is a ${FINDING}.`,
    ].join("\n"),
  });
  try {
    const { hits } = await checkReferences({ root, paths: ["src"] });
    assert.deepEqual(hits.map((hit) => hit.line), [1, 2, 3, 4]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ordinary English text is not reported", async () => {
  // The words that look close: "card"/"cards" in the interface sense, a person
  // name that merely starts like the marker, and "review" without the workflow.
  const root = await fixture({
    "src/f.ts": [
      "// The card and the cards in the grid.",
      "// A review of the settings page, and a security note.",
      "// K 123 without the dash.",
      "// The findings of the survey are in the appendix.",
    ].join("\n"),
  });
  try {
    const { hits } = await checkReferences({ root, paths: ["src"] });
    assert.deepEqual(hits, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the private paths are exempt", async () => {
  // The board, the project rules and the marker list are not published; the
  // release build excludes them, so a finding there would be a wrong red.
  const root = await fixture({
    [BOARD + "/card.md"]: `# Card ${ITEM}\n`,
    "PROJECT_RULES.md": `Rule by ${PERSON}.\n`,
    "tools/internal-markers.txt": `\\b${ITEM}\\b\n`,
    "src/g.ts": `// ${ITEM}\n`,
  });
  try {
    const { hits } = await checkReferences({ root, paths: ["."] });
    assert.deepEqual(hits.map((hit) => hit.file), ["src/g.ts"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a generated tree is skipped at any depth", async () => {
  const root = await fixture({
    "web/dist/bundle.js": `// ${ITEM}\n`,
    "web/node_modules/x/index.js": `// ${ITEM}\n`,
    ".yesmem/tmp/note.md": `# ${ITEM}\n`,
    ".worktrees/other-branch/src/x.ts": `// ${ITEM}\n`,
    "src/h.ts": `// ${ITEM}\n`,
  });
  try {
    const { hits } = await checkReferences({ root, paths: ["."] });
    assert.deepEqual(hits.map((hit) => hit.file), ["src/h.ts"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("--documents keeps the published text and drops code files", async () => {
  // The scope decision: a reference in a code comment stays for now, a
  // reference in a published document goes.
  const root = await fixture({
    "README.md": `Intro (${ITEM}).\n`,
    "docs/install.md": `Step (${ITEM}).\n`,
    "deploy/proxy/nginx.md": `Snippet (${ITEM}).\n`,
    "NOTICE": `Credit (${ITEM}).\n`,
    ".github/ISSUE_TEMPLATE/bug_report.md": `Template (${ITEM}).\n`,
    "web/app/index.html": `<p>text (${ITEM})</p>\n`,
    "web/i18n/en.json": `{ "a": "text (${ITEM})" }\n`,
    "web/i18n/de.json": `{ "a": "Text (${ITEM})" }\n`,
    "src/i.ts": `// comment (${ITEM})\n`,
    "test/i.test.ts": `describe("x (${ITEM})", () => {});\n`,
    "deploy/compose.example.yml": `# comment (${ITEM})\n`,
    "Dockerfile": `# comment (${ITEM})\n`,
    "package.json": `{ "note": "${ITEM}" }\n`,
  });
  try {
    const { hits } = await checkReferences({ root, paths: ["."], documents: true });
    assert.deepEqual(hits.map((hit) => hit.file).sort(), [
      ".github/ISSUE_TEMPLATE/bug_report.md",
      "NOTICE",
      "README.md",
      "deploy/proxy/nginx.md",
      "docs/install.md",
      "web/app/index.html",
      "web/i18n/de.json",
      "web/i18n/en.json",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("isDocument names the published text and nothing else", () => {
  for (const file of ["README.md", "docs/a.md", "eval/REPORT.md", "NOTICE", "web/i18n/en.json", "web/app/index.html", ".github/ISSUE_TEMPLATE/bug_report.md", "tools/german-words.txt"]) {
    assert.equal(isDocument(file), true, `${file} should be a document`);
  }
  for (const file of ["src/a.ts", "web/app/app.tsx", "Dockerfile", "deploy/compose.example.yml", "package.json", "test/a.test.mjs", "scripts/x.mjs"]) {
    assert.equal(isDocument(file), false, `${file} should not be a document`);
  }
});

test("a path argument may not leave the working directory", async () => {
  const root = await fixture({ "src/a.ts": `// ${ITEM}\n` });
  try {
    await assert.rejects(() => checkReferences({ root, paths: ["../outside.ts"] }), /may not leave the working directory/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the count is kept per requested path", async () => {
  const root = await fixture({
    "src/i.ts": `// ${ITEM}\n// ${PERSON}\n`,
    "docs/j.md": `Text (${ITEM}).\n`,
  });
  try {
    const { perPath } = await checkReferences({ root, paths: ["src", "docs"] });
    assert.deepEqual(perPath, [
      { path: "docs", lines: 1 },
      { path: "src", lines: 2 },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("--exclude drops a path inside a requested one", async () => {
  const root = await fixture({
    "deploy/smoke/compose.yml": `# ${ITEM}\n`,
    "deploy/compose.example.yml": `# ${ITEM}\n`,
  });
  try {
    const { hits } = await checkReferences({ root, paths: ["deploy"], exclude: ["deploy/smoke"] });
    assert.deepEqual(hits.map((hit) => hit.file), ["deploy/compose.example.yml"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("report mode exits 0 on hits, strict mode exits 1", async () => {
  // The proof: a document line carrying a work-item number turns the gate red.
  const root = await fixture({ "docs/k.md": `Text (${ITEM}).\n` });
  try {
    const report = await run(["docs"], root);
    assert.equal(report.code, 0);
    assert.match(report.stdout, /docs\/k\.md:1:/);
    assert.match(report.stdout, /1 line in docs/);

    const strict = await run(["docs", "--strict"], root);
    assert.equal(strict.code, 1);

    const clean = await fixture({ "docs/l.md": "Nothing internal here.\n" });
    try {
      const green = await run(["docs", "--strict"], clean);
      assert.equal(green.code, 0);
    } finally {
      await rm(clean, { recursive: true, force: true });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a mistyped path is a call error, not a finding", async () => {
  const root = await fixture({ "src/a.ts": "// fine\n" });
  try {
    const result = await run(["does-not-exist"], root);
    assert.equal(result.code, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("every marker matches its own example", async () => {
  // A silently emptied list, a dropped line or a pattern that compiles but can
  // never match would leave the gate green forever. Each pattern has to catch
  // one line of this corpus; a pattern that matches nothing is a dead marker.
  const markers = await internalMarkers();
  // The exact number: a dropped entry has to fail here, not slip under a floor.
  assert.equal(markers.length, 11, `the marker list has ${markers.length} entries`);
  const corpus = [
    `Fixed in ${ITEM}.`,
    `Covered by ${ITEM_SUFFIXED}.`,
    `The short references \`${PLACEHOLDER}\` are internal.`,
    `Decided by ${PERSON}.`,
    `Branch ${LOOP}/names.`,
    `See ${BOARD}/3-in-arbeit.`,
    `Fixed after the ${COLD}.`,
    `Fixed after the ${CONSEQUENCE}.`,
    `Fixed after the ${SECURITY}.`,
    `This is a ${FINDING}.`,
    `Fixed after the ${FOLLOW_UP}.`,
    `This is a ${REVIEW_FINDING}.`,
  ];
  for (const marker of markers) {
    assert.ok(
      corpus.some((line) => marker.regex.test(line)),
      `the marker ${marker.source} matches no example`,
    );
  }
});

test("a run that reads no document is a call error, not a pass", async () => {
  // Otherwise "green" would only mean "checked nothing": a path inside an
  // excluded tree or the wrong mode would pass unnoticed.
  const root = await fixture({ "src/a.ts": `// ${ITEM}\n`, "docs/dist/b.md": `Text (${ITEM}).\n` });
  try {
    const sourceOnly = await run(["src", "--documents", "--strict"], root);
    assert.equal(sourceOnly.code, 2);
    const excluded = await run(["docs", "--documents", "--strict"], root);
    assert.equal(excluded.code, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("--exclude normalizes its paths", async () => {
  // `./docs` and `docs` have to mean the same entry; otherwise the exclusion
  // silently does not apply.
  const root = await fixture({ "docs/a.md": `Text (${ITEM}).\n` });
  try {
    const { hits } = await checkReferences({ root, paths: ["docs"], exclude: ["./docs"] });
    assert.deepEqual(hits, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a binary file is skipped with a named reason", async () => {
  // An unreported skip is a gate that fails open: a UTF-16 document looks like
  // a binary here, and the reader has to learn that it was not checked.
  const root = await fixture({ "docs/bin.md": Buffer.from(`Text (${ITEM}).\n`, "utf16le") });
  try {
    const result = await run(["docs", "--strict"], root);
    assert.equal(result.code, 0);
    assert.match(result.stderr, /docs\/bin\.md: skipped, binary/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
