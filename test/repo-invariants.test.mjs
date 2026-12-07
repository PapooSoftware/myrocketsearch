// SPDX-License-Identifier: AGPL-3.0-only

// Invariant check without third-party packages, meant for `node --test` in an
// environment without node_modules (such as the pre-check). What is checked is
// that configuration files fit together — exactly the class of errors that
// occurred in this phase (analyzer defined but not used in the mapping;
// threshold too low; result files not ignored).
//
// The domain suite runs with `npm test` (vitest); here deliberately only what is
// checkable without dependencies and without services stands.

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => JSON.parse(readFileSync(join(root, path), "utf8"));

// own/ is the loops' working material and is not part of a release archive
// (.gitattributes: `own export-ignore`). Anyone checking from an archive gets a
// named skip instead of an ENOENT; in the repository the checks always run.
const skipWithoutOwn = existsSync(join(root, "own", "e2e"))
  ? false
  : "own/ missing (release archive) — the loops' working material is not part of it";

const analyzer = read("opensearch/analyzers/de.json").settings.analysis;
const mapping = read("opensearch/mapping.messages.json").properties;

// K-096: the mapping names its language analyzers through placeholders, and the
// profile substituted in at index creation is the file read from
// opensearch/analyzers/. Every profile must therefore define every analyzer the
// mapping can name, or creating an index of that language fails at runtime.
const ANALYZER_SLOTS = { $lang: "", $lang_exact: "_exact", $lang_prefix: "_prefix" };
const PROFILES = ["de", "en", "neutral"];

test("every analyzer named in the mapping is defined in every profile", () => {
  for (const profile of PROFILES) {
    const analysis = read(`opensearch/analyzers/${profile}.json`).settings.analysis;
    const used = new Set();
    const collect = (field) => {
      const resolve = (name) => (name in ANALYZER_SLOTS ? `${profile}${ANALYZER_SLOTS[name]}` : name);
      if (field.analyzer) used.add(resolve(field.analyzer));
      if (field.search_analyzer) used.add(resolve(field.search_analyzer));
      if (field.fields) for (const sub of Object.values(field.fields)) collect(sub);
    };
    for (const field of Object.values(mapping)) collect(field);
    assert.ok(used.size > 0, "no analyzer found in the mapping");
    for (const name of used) {
      assert.ok(analysis.analyzer[name], `analyzer "${name}" is missing from opensearch/analyzers/${profile}.json`);
    }
  }
});

test("the mapping names only analyzer slots that the code replaces", () => {
  const used = new Set();
  const collect = (field) => {
    for (const key of ["analyzer", "search_analyzer"]) if (field[key]) used.add(field[key]);
    if (field.fields) for (const sub of Object.values(field.fields)) collect(sub);
  };
  for (const field of Object.values(mapping)) collect(field);
  const placeholders = [...used].filter((name) => name.startsWith("$"));
  assert.deepEqual(placeholders.sort(), ["$lang", "$lang_exact", "$lang_prefix"]);
});

test("decompounding only takes effect from 8 characters", () => {
  // At smaller thresholds the stemmer shortens inflected dictionary forms to
  // troll/roll/ertrag, and queries for them then hit every message that carries
  // a word such as "Kontrolle". The numbers stand in eval/REPORT.md.
  const decompounder = analyzer.filter.de_decompounder;
  assert.ok(decompounder, "de_decompounder is missing");
  assert.ok(
    decompounder.min_subword_size >= 8,
    `min_subword_size is ${decompounder.min_subword_size}, has to be at least 8`,
  );
  assert.ok(
    decompounder.min_word_size >= 8,
    `min_word_size is ${decompounder.min_word_size}, has to be at least 8`,
  );
  assert.match(decompounder.word_list_path, /analysis\/de_DE\.words$/, "the word list has to lie in the config directory");
});

test("the German analyzer normalizes umlauts and stems lightly", () => {
  const filters = analyzer.analyzer.de.filter;
  assert.ok(filters.includes("lowercase"), "lowercase is missing");
  // The normalization is defined as a filter of its own (de_normalization) and
  // wired up through its type german_normalization.
  const types = filters.map((name) => analyzer.filter[name]?.type ?? name);
  assert.ok(types.includes("german_normalization"), "german_normalization is missing");
  assert.ok(types.includes("dictionary_decompounder"), "decompounding is missing");
  assert.equal(analyzer.filter.de_light_stem.language, "light_german");
  // Decompounding has to run before the stemming, otherwise it no longer finds
  // the dictionary entries.
  assert.ok(filters.indexOf("de_decompounder") < filters.indexOf("de_light_stem"), "decompounding has to run before the stemmer");
});

test("the mapping carries the fields from plan section 5", () => {
  for (const field of ["id", "rid", "tmid", "u_id", "u_username", "u_name", "room_name", "room_type", "ts", "edited_at", "msg", "att_text", "file_names", "has_file", "is_thread_reply", "pinned"]) {
    assert.ok(mapping[field], `field ${field} is missing from the mapping`);
  }
  for (const sub of ["exact", "prefix"]) {
    assert.ok(mapping.msg.fields[sub], `subfield msg.${sub} is missing`);
  }
});

test("room topic and description are mapped as text fields with the language analyzer (K-047)", () => {
  // Without an analyzer of their own the fields are created dynamically on the
  // first write and without a stem — then only the literal spelling would be
  // findable.
  // K-096: the mapping names the analyzer through the "$lang" slot; the profile
  // substituted at index creation decides which chain the field uses.
  for (const field of ["room_topic", "room_description"]) {
    assert.equal(mapping[field]?.type, "text", `field ${field} is missing or is not a text field`);
    assert.equal(mapping[field]?.analyzer, "$lang", `field ${field} does not use the language analyzer`);
  }
});

test("result files and language resources stay out of the repository", () => {
  const ignore = readFileSync(join(root, ".gitignore"), "utf8");
  for (const pattern of [".yesmem/", "opensearch/resources/", "node_modules/", "*.jsonl", "*.jsonl.gz"]) {
    assert.ok(ignore.includes(pattern), `.gitignore does not contain "${pattern}"`);
  }
});

test("the query set is marked as provisional", () => {
  const queries = readFileSync(join(root, "eval/queries.yaml"), "utf8");
  assert.match(queries, /provisional: true/, "queries.yaml has to set provisional: true");
  assert.match(queries, /expected_ids/, "queries.yaml has to provide the field expected_ids");
});

test("NOTICE names the source of the word list and its license", () => {
  const notice = readFileSync(join(root, "NOTICE"), "utf8");
  assert.match(notice, /de_DE\.words/, "NOTICE does not name the word list");
  assert.match(notice, /hunspell-de-de-frami/, "NOTICE does not name the source");
  assert.match(notice, /GPL-3/, "NOTICE does not name the license");
});

test("NOTICE and README carry the credit and the address that the interface shows", () => {
  // The credit is mandatory under §7(b); the notice file (NOTICE) and the
  // display (web/app/i18n.ts) must not drift apart. What is read is the
  // constant from the source, so that the test does not become the second
  // truth itself.
  const source = readFileSync(join(root, "web/app/i18n.ts"), "utf8");
  const constant = (name) => {
    const match = new RegExp(`export const ${name} = "([^"]+)";`).exec(source);
    assert.ok(match, `${name} is missing from web/app/i18n.ts`);
    return match[1];
  };
  const credit = constant("COPYRIGHT_CREDIT");
  const url = constant("COPYRIGHT_URL");
  // In running text the credit may be wrapped; what is compared is the text.
  const flat = (path) => readFileSync(join(root, path), "utf8").replace(/\s+/g, " ");
  for (const path of ["NOTICE", "README.md"]) {
    assert.ok(flat(path).includes(credit), `${path} does not name "${credit}"`);
    assert.ok(flat(path).includes(url), `${path} does not name ${url}`);
  }
});

test("the test system stays local and is wired into the compose stack", () => {
  const compose = readFileSync(join(root, "compose.dev.yml"), "utf8");
  assert.match(compose, /container_name: mrs-rocketchat/, "the service is missing from the stack");
  assert.match(compose, /ROCKETCHAT|rocketchat_test/, "its own database for the test system is missing");
  // Ports only on the loopback: the test system may not be reachable from outside.
  assert.match(compose, /127\.0\.0\.1:3000:3000/, "the port has to be bound to 127.0.0.1");
  assert.doesNotMatch(compose, /^\s*-\s*"?3000:3000"?\s*$/m, "no port without an address binding");
  // Without these two limits the first start aborts (own/reports/compat/8.9.md).
  assert.match(compose, /nofile:\s*\n\s*soft: 64000/, "nofile for the index build is missing");
  assert.match(compose, /NODE_OPTIONS=--max-old-space-size=/, "Rocket.Chat's heap limit is missing");
  assert.match(compose, /OVERWRITE_SETTING_Accounts_TwoFactorAuthentication_By_Email_Auto_Opt_In=false/,
    "without this switch new accounts land in the two-factor lock");
});

test("recordings of the browser tests stay out of the repository", { skip: skipWithoutOwn }, () => {
  const ignore = readFileSync(join(root, ".gitignore"), "utf8");
  for (const pattern of ["test-results/", "playwright-report/"]) {
    assert.ok(ignore.includes(pattern), `.gitignore does not contain "${pattern}"`);
  }
  // The recordings show real messages; the output folder has to lie outside the
  // versioned area.
  const config = readFileSync(join(root, "own/e2e/playwright.config.ts"), "utf8");
  // The folder has to lie under .yesmem/tmp (gitignored) and be unique per run,
  // otherwise two runs collide in the trace folder.
  assert.match(config, /outputDir: `\.\.\/\.\.\/\.yesmem\/tmp\//, "the output folder does not lie under .yesmem/tmp");
  assert.match(config, /MRS_RUN_ID|toISOString/, "the output folder is not unique per run");
});

test("the manifest's contract version is the same in both places", { skip: skipWithoutOwn }, () => {
  // The seed writes the manifest, the Playwright side reads it — both carry the
  // contract version as a constant of their own. If they drift apart, the test
  // side rejects a freshly written manifest as outdated, and the error message
  // points at the seed instead of at the forgotten number.
  const pattern = /MANIFEST_VERSION = (\d+)/;
  const seedVersion = readFileSync(join(root, "lib/testsystem/seed.ts"), "utf8").match(pattern);
  const readerVersion = readFileSync(join(root, "own/e2e/support/manifest.ts"), "utf8").match(pattern);
  assert.ok(seedVersion, "lib/testsystem/seed.ts names no contract version");
  assert.ok(readerVersion, "own/e2e/support/manifest.ts names no contract version");
  assert.equal(readerVersion[1], seedVersion[1], "the two contract versions drift apart");
});

test("the Playwright version in package.json and the compose image agree", () => {  // Two ways of running, one suite: locally through npm and in the official image.
  // If the versions drift apart, the container checks something other than the
  // developer does — hence one place that forces the comparison.
  const pkg = read("package.json");
  const pinned = pkg.devDependencies["@playwright/test"];
  assert.match(pinned, /^\d+\.\d+\.\d+$/, "@playwright/test has to be pinned exactly");
  const compose = readFileSync(join(root, "compose.dev.yml"), "utf8");
  const image = compose.match(/mcr\.microsoft\.com\/playwright:v(\d+\.\d+\.\d+)-/);
  assert.ok(image, "the Playwright image is missing from compose.dev.yml");
  assert.equal(image[1], pinned, `image ${image[1]} does not match package.json ${pinned}`);
});

test("license and dependencies meet the rules", () => {
  const pkg = read("package.json");
  assert.equal(pkg.license, "AGPL-3.0-only");
  // Only AGPL-compatible licenses; what is checked is the list of direct
  // dependencies, not the transitive tree. bcryptjs (BSD-3-Clause) creates the
  // password hashes in the test-system seed, @playwright/test (Apache-2.0) drives
  // the browser tests. fastify (MIT) carries the HTTP service, better-sqlite3
  // (MIT) the store for settings and resume tokens (Task 1.1).
  const allowed = [
    "@opensearch-project/opensearch", "mongodb", "yaml", "fastify", "better-sqlite3",
    "typescript", "vitest", "@types/node", "@types/better-sqlite3", "@playwright/test", "bcryptjs",
    // Interface and loader (phase 5): Preact renders, Vite builds, jsdom carries
    // the loader tests. All MIT; @preact/preset-vite MIT.
    "preact", "vite", "@preact/preset-vite", "jsdom",
    // Agent view (K-008): streamdown Apache-2.0 renders the growing Markdown
    // answer, dompurify MPL-2.0 OR Apache-2.0 (chosen: Apache-2.0) sanitizes the
    // hit snippet. Both under PROJECT_RULES 1005 (new dependencies only MIT,
    // Apache-2.0, BSD or ISC, and justified).
    "streamdown", "dompurify",
  ];
  for (const name of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })) {
    assert.ok(allowed.includes(name), `unexpected dependency: ${name}`);
  }
});

test("the working directories have not returned to the root directory", () => {
  // K-039/K-061: board, browser tests, reports and the old English versions lie
  // under own/ and docs/de/ respectively. An e2e/ or docs/en/ left behind by a
  // merge would be invisible to Playwright (testDir = own/e2e), to the types
  // (own/e2e/tsconfig.json) and to the SPDX run, and would land in the image's
  // build state. A failure here means: pull the file to its place under own/
  // with git mv.
  for (const path of ["e2e", "board", "docs/en", "docs/compat"]) {
    assert.equal(existsSync(join(root, path)), false, `${path}/ does not belong in the root directory (K-039, K-061)`);
  }
});

test("the release archive leaves out the loops' material and the project rules", () => {
  // PROJECT_RULES.md names the production instance and a local path and is
  // internal governance (K-103); the loops' working material and their working
  // profile are internal as well. `git archive` honours these lines, so a new
  // internal file that nobody excludes would slip into a release unnoticed.
  const attributes = readFileSync(join(root, ".gitattributes"), "utf8");
  for (const path of ["own", ".yesmem", "PROJECT_RULES.md", "test/live-process.test.ts", "test/live-state.test.ts"]) {
    assert.match(
      attributes,
      new RegExp(`^${path.replace(/\./g, "\\.")} export-ignore$`, "m"),
      `.gitattributes does not exclude ${path} from the release archive`,
    );
  }
});

test("no published file imports from the excluded own/ directory", () => {
  // The published repository has no own/ (`.gitattributes`: `own export-ignore`),
  // but `npm test` and `npm run test:native` run there — a file that imports a
  // module from under own/ therefore fails only in the export, where nobody
  // looks before a release. Two suites hit that (live-process, live-state,
  // 07.12.2026). Such a file has to be export-ignored as well, next to the tool
  // it tests; every other file is a defect, not a candidate for the list.
  const attributes = readFileSync(join(root, ".gitattributes"), "utf8");
  const importSpecifier = /(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)["']([^"']+)["']/g;
  const problems = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && entry.name !== "dist") visit(path);
      } else if (/\.[cm]?[jt]sx?$/.test(entry.name)) {
        const text = readFileSync(path, "utf8");
        for (const match of text.matchAll(importSpecifier)) {
          const specifier = match[1];
          if (!specifier.startsWith(".")) continue;
          const resolved = relative(root, resolve(dirname(path), specifier)).split(sep).join("/");
          if (!resolved.startsWith("own/")) continue;
          const shown = relative(root, path).split(sep).join("/");
          if (!new RegExp(`^${shown.replace(/\./g, "\\.")} export-ignore$`, "m").test(attributes)) {
            problems.push(`${shown} imports ${specifier} — export-ignore the file`);
          }
        }
      }
    }
  };
  for (const directory of ["test", "eval", "src", "web", "lib", "scripts", "tools"]) {
    if (existsSync(join(root, directory))) visit(join(root, directory));
  }
  assert.deepEqual(problems, [], `a published file depends on the excluded own/ tree:\n${problems.join("\n")}`);
});

test("the install instructions fetch from the release tag of this version", () => {
  // K-098: install.md and the README pull compose.yml, env.example and the two
  // MongoDB helpers from a raw URL that carries the tag. A stale tag there is
  // invisible until an operator installs an old release and misses every fix
  // since - the healthz line below is checked the same way.
  const pkg = read("package.json");
  const tag = `v${pkg.version}`;
  for (const path of ["docs/install.md", "docs/upgrade.md", "README.md"]) {
    const text = readFileSync(join(root, path), "utf8");
    const refs = [...text.matchAll(/raw\.githubusercontent\.com\/PapooSoftware\/myrocketsearch\/([^/\s]+)\//g)].map((match) => match[1]);
    assert.ok(refs.length > 0, `${path} fetches no file of the release`);
    for (const ref of refs) {
      assert.equal(ref, tag, `${path} fetches from "${ref}", not from "${tag}"`);
    }
  }
});

test("the compose example runs the released image of this version", () => {
  // K-098: an operator installs with compose.yml and .env and no checkout, so
  // the example may not build anything itself and its default tag must be the
  // version in package.json. A stale tag here is invisible until an install
  // pulls an image that no longer exists - or an old one.
  const pkg = read("package.json");
  const compose = readFileSync(join(root, "deploy/compose.example.yml"), "utf8");
  const expected = `ghcr.io/papoosoftware/myrocketsearch:\${MRS_VERSION:-${pkg.version}}`;
  const own = [...compose.matchAll(/^\s*image:\s*(\S+)\s*$/gm)]
    .map((match) => match[1])
    .filter((image) => image.includes("myrocketsearch"));
  assert.ok(own.length > 0, "deploy/compose.example.yml names no MyRocketSearch image");
  for (const image of own) {
    assert.equal(image, expected, `image "${image}" is not the released image with the default tag of ${pkg.version}`);
  }
  assert.doesNotMatch(compose, /^\s*build:/m, "the example builds an image itself instead of pulling the release");
  // `.env` overrides the compose default, and step 1 of the installation copies
  // the example to `.env` unchanged: a stale value here installs the previous
  // release while both other guards stay green.
  const env = readFileSync(join(root, "deploy/env.example"), "utf8");
  const pinned = /^MRS_VERSION=(.*)$/m.exec(env);
  assert.ok(pinned, "deploy/env.example names no MRS_VERSION");
  assert.equal(pinned[1], pkg.version, `deploy/env.example pins ${pinned[1]}, package.json says ${pkg.version}`);
});

test("the image names its version in a label, a local build included", () => {
  // K-108: docs/install.md checks `.Config.Labels["org.opencontainers.image.version"]`
  // and a locally built image carried no such label at all — only the release
  // workflow set one. The Dockerfile takes it from a build argument whose default
  // names what an untagged build is, and the documented build fills that argument
  // from package.json.
  const dockerfile = readFileSync(join(root, "Dockerfile"), "utf8");
  assert.match(dockerfile, /^ARG MRS_VERSION=/m, "the Dockerfile declares no MRS_VERSION build argument");
  assert.match(
    dockerfile,
    /org\.opencontainers\.image\.version="\$\{MRS_VERSION\}"/,
    "the version label is not filled from the build argument",
  );
  const pkg = read("package.json");
  assert.doesNotMatch(
    dockerfile,
    new RegExp(`^ARG MRS_VERSION=${pkg.version}$`, "m"),
    "the Dockerfile pins the version by hand instead of taking it from the build argument",
  );
  // The release workflow keeps overriding the label with the tag it publishes.
  const release = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
  assert.match(
    release,
    /org\.opencontainers\.image\.version=\$\{\{ needs\.version\.outputs\.version \}\}/,
    "the release workflow no longer sets the version label",
  );
  // The build from source in the instructions names where the version comes from.
  const install = readFileSync(join(root, "docs/install.md"), "utf8");
  const appendix = install.slice(install.indexOf("## Appendix B"));
  assert.match(appendix, /MRS_VERSION/, "the documented local build does not name the version source");
  assert.match(
    appendix,
    /require\("\.\/package\.json"\)\.version/,
    "the documented local build does not take the version from package.json",
  );
});

test("version, metadata and CHANGELOG agree (K-097)", () => {
  // One source: package.json carries the number, CHANGELOG.md keeps it as an
  // entry. Two states maintained by hand otherwise drift apart, and the tag
  // (which Carsten sets) hangs on a number that nobody checks.
  const pkg = read("package.json");
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/, `version "${pkg.version}" is not a SemVer statement`);
  assert.equal(pkg.private, true, "the project stays a private package, not an npm package");
  for (const field of ["repository", "homepage", "bugs"]) {
    assert.ok(
      JSON.stringify(pkg[field] ?? "").includes("github.com/PapooSoftware/myrocketsearch"),
      `package.json ${field} does not point at the GitHub repository`,
    );
  }
  // The lockfile carries the number in two places as well; `npm ci` does not
  // check it against package.json, so a version step has to hit it. Otherwise
  // the mismatch only shows up at build time.
  const lock = read("package-lock.json");
  assert.equal(lock.version, pkg.version, "package-lock.json carries a different version than package.json");
  assert.equal(lock.packages[""].version, pkg.version, "package-lock.json packages[''] carries a different version");
  const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8");
  assert.match(changelog, /Keep a Changelog/, "CHANGELOG.md does not name the format");
  assert.match(changelog, /Semantic Versioning/, "CHANGELOG.md does not name the versioning rule");
  assert.match(changelog, /Reindex required/, "CHANGELOG.md does not name the rule for the index rebuild");
  assert.ok(
    changelog.includes(`## [${pkg.version}]`),
    `CHANGELOG.md has no entry for the version ${pkg.version} from package.json`,
  );
  // The installation shows the healthz body as an example. With a fixed number
  // there the instructions would be wrong after the next version step.
  const install = readFileSync(join(root, "docs/install.md"), "utf8");
  assert.ok(
    install.includes(`"version":"${pkg.version}"`),
    `docs/install.md does not show the version ${pkg.version} from package.json in the healthz body`,
  );
});

test("a workflow that starts the image binds the service to all interfaces", () => {
  // server.host defaults to 127.0.0.1 inside the container; a check from the
  // runner through -p then never connects. compose.example.yml sets 0.0.0.0, a
  // bare `docker run` in a workflow has to say it too (found on the first push
  // of the company repository: CI step "Image starts and answers" timed out).
  const dir = join(root, ".github", "workflows");
  let runs = 0;
  for (const name of readdirSync(dir).filter((file) => /\.ya?ml$/.test(file))) {
    const text = readFileSync(join(dir, name), "utf8").replace(/\\\n\s*/g, " ");
    for (const line of text.split("\n").filter((l) => /docker run\b.*\s-p\s/.test(l))) {
      runs += 1;
      assert.match(line, /-e RCSEARCH_HOST=0\.0\.0\.0\b/, `${name}: ${line.trim()}`);
    }
  }
  assert.ok(runs >= 2, `expected the CI and the release smoke test, found ${runs}`);
});
