// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture

// Invariants of the language check (K-101): the check has to find German text,
// has to leave English text alone, and has to honour every kind of exemption.
// Without the second case it would only be green when it checks nothing.
//
// The pure function is checked first; the command line is checked for the two
// exit codes, because "report mode exits 0" is the whole reason this card ships
// the script without a gate, and for the closed reader, which used to end the
// run with an unhandled EPIPE (K-101e2).

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkLanguage } from "../tools/check-language.mjs";

const script = join(dirname(fileURLToPath(import.meta.url)), "..", "tools", "check-language.mjs");

async function fixture(files) {
  const root = await mkdtemp(join(tmpdir(), "mrs-language-"));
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

test("a German line is reported with file and line number", async () => {
  const root = await fixture({
    "src/a.ts": "// SPDX-License-Identifier: AGPL-3.0-only\n\nexport const a = 1;\n// Die Suche wird nicht schneller.\n",
  });
  try {
    const { hits } = await checkLanguage({ root, paths: ["src"] });
    assert.deepEqual(hits.map((hit) => `${hit.file}:${hit.line}`), ["src/a.ts:4"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("English text is not reported, not even with the word die", async () => {
  // "die" is the English verb for the tool that stamps a shape, so it is no
  // German evidence on its own; the same holds for hat, war, will, was, also,
  // man, am, an, in, so, um and alt.
  const root = await fixture({
    "src/b.ts": [
      "// This line decides whether the die is cast, and so is the next one.",
      "// The hat was in the war, as also a man with a will of his own.",
      "// An am radio, part of the job, nothing to see here.",
      "//",
    ].join("\n"),
  });
  try {
    const { hits } = await checkLanguage({ root, paths: ["src"] });
    assert.deepEqual(hits, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an umlaut in a string literal is a hit", async () => {
  const root = await fixture({ "scripts/c.mjs": 'const label = "Groesse";\nconst other = "Gr\u00f6\u00dfe";\n' });
  try {
    const { hits } = await checkLanguage({ root, paths: ["scripts"] });
    assert.deepEqual(hits.map((hit) => hit.line), [2]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the German interface texts are exempt by path", async () => {
  const root = await fixture({
    "web/i18n/de.json": '{ "search": "Suche", "settings": "Einstellungen" }\n',
    "src/d.ts": "// Fehlende Angabe.\n",
    // An exemption is matched on a separator: a directory called `own` exempts
    // `own/...`, not a neighbouring `own2/`.
    "own/e.ts": "// Fehlende Angabe.\n",
    "own2/f.ts": "// Fehlende Angabe.\n",
  });
  try {
    const { hits } = await checkLanguage({ root, paths: ["web", "src", "own", "own2"] });
    assert.deepEqual(hits.map((hit) => hit.file), ["own2/f.ts", "src/d.ts"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a file whose header line is the fixture marker is exempt", async () => {
  const root = await fixture({
    "test/fixtures/note.json": '// lang-de-fixture\n{ "text": "Die Suche ist nicht schneller." }\n',
    "test/fixtures/block.ts": "/*\n * lang-de-fixture\n */\n// Fehlende Angabe.\n",
  });
  try {
    const { hits } = await checkLanguage({ root, paths: ["test"] });
    assert.deepEqual(hits, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a file that only mentions the marker is not exempt", async () => {
  // Otherwise the document about this check would exempt itself, and a reflow
  // of the header comment would silently blind the check on this very file.
  const root = await fixture({
    "tools/mention.ts": "// The marker lang-de-fixture exempts a file.\n// Fehlende Angabe.\n",
    "tools/late.ts": "// Fehlende Angabe.\n// Fehlende Angabe.\n// Fehlende Angabe.\n// lang-de-fixture\n",
  });
  try {
    const { hits } = await checkLanguage({ root, paths: ["tools"] });
    // Three from the file whose marker is too deep, one from the English line
    // that mentions the marker — the mention itself is no German, so no hit.
    assert.deepEqual(hits.map((hit) => hit.file), ["tools/late.ts", "tools/late.ts", "tools/late.ts", "tools/mention.ts"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a path argument may not leave the working directory", async () => {
  const root = await fixture({ "src/a.ts": "// Fehlende Angabe.\n" });
  try {
    await assert.rejects(() => checkLanguage({ root, paths: ["../outside.ts"] }), /may not leave the working directory/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the count is kept per requested path", async () => {
  const root = await fixture({
    "src/e.ts": "// Fehlende Angabe.\n// Nichts gesetzt.\n",
    "deploy/f.yml": "# Kommentar fuer den Betrieb\n",
    "deploy/sub/g.yml": "# Noch eine Zeile\n",
  });
  try {
    const { perPath } = await checkLanguage({ root, paths: ["src", "deploy"] });
    assert.deepEqual(perPath, [
      { path: "deploy", lines: 2 },
      { path: "src", lines: 2 },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("report mode exits 0 on hits, strict mode exits 1", async () => {
  const root = await fixture({ "src/f.ts": "// Fehlende Angabe.\n" });
  try {
    const report = await run(["src"], root);
    assert.equal(report.code, 0);
    assert.match(report.stdout, /src\/f\.ts:1/);
    assert.match(report.stdout, /1 line in src/);

    const strict = await run(["src", "--strict"], root);
    assert.equal(strict.code, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("--exclude drops a path inside a requested one", async () => {
  const root = await fixture({
    "deploy/proxy/apache.md": "# Anleitung fuer Apache\n",
    "deploy/compose.yml": "# Kommentar fuer den Betrieb\n",
  });
  try {
    const { hits } = await checkLanguage({ root, paths: ["deploy"], exclude: ["deploy/proxy"] });
    assert.deepEqual(hits.map((hit) => hit.file), ["deploy/compose.yml"]);

    const onlySource = await checkLanguage({ root, paths: ["deploy"], exclude: ["deploy"] });
    assert.deepEqual(onlySource.hits, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the working directory as a path keeps every exemption", async () => {
  // `node tools/check-language.mjs .` is the natural gate call: the private
  // board and the generated trees have to stay out of it, and a trailing slash
  // must not make the exemption miss either.
  const root = await fixture({
    "own/board/c.md": "# Kommentar fuer den Betrieb\n",
    "dist/e.js": "const a = 1;\n",
    "src/a.ts": "// Fehlende Angabe.\n",
  });
  try {
    const dot = await checkLanguage({ root, paths: ["."] });
    assert.deepEqual(dot.hits.map((hit) => hit.file), ["src/a.ts"]);
    assert.deepEqual(dot.perPath, [{ path: ".", lines: 1 }]);

    const trailing = await checkLanguage({ root, paths: ["src/"], exclude: ["own"] });
    assert.deepEqual(trailing.hits.map((hit) => hit.file), ["src/a.ts"]);
    assert.deepEqual(trailing.perPath, [{ path: "src/", lines: 1 }]);

    const excludedTrailing = await checkLanguage({ root, paths: ["src/"], exclude: ["src/"] });
    assert.deepEqual(excludedTrailing.hits, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an overlapping path pair counts every file once", async () => {
  const root = await fixture({
    "deploy/proxy/a.md": "# Kommentar fuer den Betrieb\n",
    "deploy/b.yml": "# Kommentar fuer den Betrieb\n",
  });
  try {
    const { perPath } = await checkLanguage({ root, paths: ["deploy", "deploy/proxy"] });
    assert.deepEqual(perPath, [
      { path: "deploy", lines: 1 },
      { path: "deploy/proxy", lines: 1 },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an all-caps word is no German evidence, a capitalised one is", async () => {
  // "MIT" is a licence name; "mit" is the German preposition and "Mit" starts a
  // German sentence. The word list matches the listed spelling and a capital
  // first letter, not an all-caps form — otherwise every licence field in the
  // tree is a finding.
  const root = await fixture({
    "test/g.ts": [
      "// fastify (MIT) carries the HTTP service.",
      "// The rule is simple, mit a capital: Mit ihm.",
      "// Mit ihm geht es schneller.",
    ].join("\n"),
  });
  try {
    const { hits } = await checkLanguage({ root, paths: ["test"] });
    assert.deepEqual(hits.map((hit) => hit.line), [2, 3]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a closed reader does not turn a strict finding into a pass", async () => {
  // The gate must not fail open: with --strict a finding is exit 1, and that
  // verdict has to stand even when the reader closed the pipe after one line.
  const lines = Array.from({ length: 20000 }, (_, index) => `// Fehlende Angabe ${index}.`).join("\n");
  const root = await fixture({ "src/big.ts": `${lines}\n` });
  try {
    const child = spawn(process.execPath, [script, "src", "--strict"], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    const code = await new Promise((resolve) => {
      child.stdout.once("data", () => child.stdout.destroy());
      child.on("exit", (exitCode, signal) => resolve(exitCode ?? signal));
      child.on("error", () => resolve("spawn error"));
    });
    assert.equal(code, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the operator's gitignored files are no findings", async () => {
  // The gate runs over the tree and would read the local .env (German test values
  // in the operator's own words) and the data extracts (*.jsonl, real message
  // text). A red run caused by a file CI never sees is a wrong red; .env.example
  // is versioned and stays under the check.
  const root = await fixture({
    ".env": "# Beispielwerte fuer das lokale Testsystem\nMRS_DATA_DIR=/pfad/zum/abzug\n",
    ".env.example": "# Fehlende Angabe.\n",
    "data/messages.jsonl": "{\"text\": \"Die Suche ist nicht schneller.\"}\n",
    // The exclusion matches the whole name or the suffix, never a substring: a
    // project file that merely carries the word in its name stays under the check.
    "docs/env.md": "// Fehlende Angabe.\n",
    "docs/notes.jsonl.md": "// Fehlende Angabe.\n",
    "src/j.ts": "// Fehlende Angabe.\n",
  });
  try {
    const { hits } = await checkLanguage({ root, paths: ["."] });
    assert.deepEqual(hits.map((hit) => hit.file), [".env.example", "docs/env.md", "docs/notes.jsonl.md", "src/j.ts"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a line whose trailing comment is the alias marker keeps its German", async () => {
  // A German search alias is a feature, so the comment or the documentation row
  // that names it cannot be translated. The marker has to be the whole trailing
  // comment: a sentence that only mentions it exempts nothing.
  const root = await fixture({
    "src/g.ts": [
      "// SPDX-License-Identifier: AGPL-3.0-only",
      "// `dateiname:` fehlt hier // lang-de",
      "// `dateiname:` fehlt hier",
      "## nur der Anhang # lang-de",
      "| `raum:x` | nur dort | <!-- lang-de -->",
      "// Fehlende Angabe (lang-de)",
      "// Fehlende Angabe // lang-de und mehr",
      " * Fehlende Angabe * lang-de",
    ].join("\n"),
  });
  try {
    const { hits } = await checkLanguage({ root, paths: ["src"] });
    assert.deepEqual(hits.map((hit) => hit.line), [3, 6, 7, 8]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a generated tree is skipped at any depth", async () => {
  // `dist/` as a root-only prefix missed `web/dist`, which a web build writes.
  const root = await fixture({
    "web/dist/bundle.js": "// Fehlende Angabe.\n",
    "web/node_modules/x/index.js": "// Fehlende Angabe.\n",
    ".yesmem/tmp/note.md": "# Kommentar fuer den Betrieb\n",
    // Local git worktrees of other branches live here, gitignored; the main
    // checkout would otherwise check every branch's copy as well.
    ".worktrees/other-branch/src/x.ts": "// Fehlende Angabe.\n",
    "web/app/real.ts": "// Fehlende Angabe.\n",
    "src/h.ts": "// Fehlende Angabe.\n",
  });
  try {
    const { hits } = await checkLanguage({ root, paths: ["."] });
    assert.deepEqual(hits.map((hit) => hit.file), ["src/h.ts", "web/app/real.ts"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a closed reader ends the run without an unhandled EPIPE", async () => {
  // `node tools/check-language.mjs src | head` closes the pipe mid-run; before
  // the handler the EPIPE surfaced as an unhandled stream error and the run died
  // with a stack trace and exit 1. Enough output is needed for the pipe to fill.
  const lines = Array.from({ length: 20000 }, (_, index) => `// Fehlende Angabe ${index}.`).join("\n");
  const root = await fixture({ "src/big.ts": `${lines}\n` });
  try {
    const child = spawn(process.execPath, [script, "src"], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const code = await new Promise((resolve) => {
      // Closing our read end after the first chunk is what `head` does.
      child.stdout.once("data", () => child.stdout.destroy());
      child.on("exit", (exitCode, signal) => resolve(exitCode ?? signal));
      child.on("error", () => resolve("spawn error"));
    });
    assert.equal(code, 0);
    assert.doesNotMatch(stderr, /EPIPE/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
