// SPDX-License-Identifier: AGPL-3.0-only

// Invariants of the SPDX check (Task 8.1): the check has to find a missing
// header and accept one that is present. Without the second case it would only
// be green when it checks nothing.
//
// What is checked is the pure function, not the command invocation: that way the
// test needs no subdirectory with occurrences in the working tree.

import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { collectProblems } from "../tools/check-spdx.mjs";

async function fixture(files) {
  const root = await mkdtemp(join(tmpdir(), "mrs-spdx-"));
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, content, "utf8");
  }
  return root;
}

test("a file with an SPDX header is unremarkable", async () => {
  const root = await fixture({
    "src/a.ts": "// SPDX-License-Identifier: AGPL-3.0-only\n\nexport const a = 1;\n",
    "web/b.css": "/* SPDX-License-Identifier: AGPL-3.0-only */\nbody { color: red; }\n",
  });
  try {
    const { checked, problems } = await collectProblems(root, ["src", "web"]);
    assert.equal(checked, 2);
    assert.deepEqual(problems, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("root files are checked too when they are named", async () => {
  const root = await fixture({
    "vite.config.ts": "// SPDX-License-Identifier: AGPL-3.0-only\n",
    "vitest.config.ts": "export default {};\n",
  });
  try {
    const { checked, problems } = await collectProblems(root, [], ["vite.config.ts", "vitest.config.ts"]);
    assert.equal(checked, 2);
    assert.deepEqual(problems, ["vitest.config.ts: no SPDX header in the first 5 lines"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a file without a header is reported with its path", async () => {
  const root = await fixture({
    "src/a.ts": "// SPDX-License-Identifier: AGPL-3.0-only\n\nexport const a = 1;\n",
    "scripts/b.mjs": "console.log('without a header');\n",
  });
  try {
    const { checked, problems } = await collectProblems(root, ["src", "scripts"]);
    assert.equal(checked, 2);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /scripts\/b\.mjs/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a header further down does not count", async () => {
  // The header belongs at the top of the file; in the middle of the code it is
  // no longer a license statement but one comment among many.
  const root = await fixture({
    "src/late.ts": "const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\nconst e = 5;\n// SPDX-License-Identifier: AGPL-3.0-only\n",
  });
  try {
    const { problems } = await collectProblems(root, ["src"]);
    assert.equal(problems.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a different license identifier does not count", async () => {
  const root = await fixture({ "src/other.ts": "// SPDX-License-Identifier: MIT\n" });
  try {
    const { problems } = await collectProblems(root, ["src"]);
    assert.equal(problems.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("data files and generated directories stay out", async () => {
  const root = await fixture({
    "src/data.json": "{}\n",
    "src/node_modules/pkg/index.js": "module.exports = 1;\n",
    "src/dist/bundle.js": "var a;\n",
  });
  try {
    const { checked, problems } = await collectProblems(root, ["src"]);
    assert.equal(checked, 0);
    assert.deepEqual(problems, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
