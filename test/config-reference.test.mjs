// SPDX-License-Identifier: AGPL-3.0-only

// Invariants of the generated configuration reference (Task 8.1): the file
// docs/config.md is generated from src/config/schema.ts, not maintained by hand.
// This check keeps the two together — a new setting in the schema without a new
// run of the generator is a red test and not a silent documentation loss.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// As in test/testsystem-invariants.test.mjs: the loop's pre-check runs with the
// system's Node (Node 18), which cannot load TypeScript modules. Without that
// capability the checks skip themselves with a named reason instead of turning
// red. On the development machine (Node 24) they always run.
let renderReference;
let SETTINGS;
let skipReason = false;
try {
  ({ renderReference } = await import("../scripts/generate-config-reference.ts"));
  ({ SETTINGS } = await import("../src/config/schema.ts"));
} catch (error) {
  skipReason = `runtime cannot load TypeScript modules (${String(error).slice(0, 80)})`;
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Like test(), but skips cleanly when the modules could not be loaded. */
const configTest = (name, fn) => test(name, { skip: skipReason }, fn);

configTest("every setting appears with its key and environment variable", () => {
  const text = renderReference(SETTINGS);
  for (const spec of SETTINGS) {
    assert.ok(text.includes(`\`${spec.key}\``), `key ${spec.key} missing`);
    assert.ok(text.includes(`\`${spec.env}\``), `environment variable ${spec.env} missing`);
  }
});

configTest("two runs produce the same text", () => {
  assert.equal(renderReference(SETTINGS), renderReference(SETTINGS));
});

configTest("the canonical English version matches the schema", async () => {
  const actual = await readFile(join(root, "docs", "config.md"), "utf8");
  assert.equal(
    actual,
    renderReference(SETTINGS, "en"),
    "docs/config.md is not current — run `npm run docs:config`",
  );
});


configTest("the reference names every setting of the schema", () => {
  const english = renderReference(SETTINGS, "en");
  for (const spec of SETTINGS) {
    assert.ok(english.includes(`\`${spec.key}\``), `english: ${spec.key} missing`);
  }
});

configTest("a multi-line default stays one row in the table", () => {
  // The agent's default prompt is multi-line (K-076). Written raw into the cell
  // it splits the table row and the reference becomes unreadable.
  const text = renderReference(SETTINGS, "en");
  const row = text.split("\n").find((line) => line.startsWith("| `agent.systemPrompt`"));
  assert.ok(row, "the row for agent.systemPrompt is missing");
  assert.equal((row.match(/\|/g) ?? []).length, 6, "the row has five cells");
});

configTest("the multi-line default stands verbatim below the table", () => {
  const text = renderReference(SETTINGS, "en");
  const fallback = SETTINGS.find((spec) => spec.key === "agent.systemPrompt")?.fallback ?? "";
  assert.ok(fallback.includes("\n"), "the default prompt is multi-line");
  assert.ok(text.includes(`\`\`\`text\n${fallback}\n\`\`\``), "the verbatim text is missing from the reference");
});
