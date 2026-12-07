<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Changelog

All notable changes to this project are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and
the project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Versioning

The version lives in `package.json` — the only place it is maintained. Every
other occurrence is derived from it or checked against it
(`test/repo-invariants.test.mjs`). The service reports it in `/healthz` (field
`version`), in the metrics (`rcsearch_build_info{version="…"}`), on the command
line (`node src/cli/rcsearch.ts --version`) and in the status card of the
administration.

From 1.0.0 on: a change that breaks the public interface raises the major
version, a new feature the minor version, a correction the patch version.

The **public interface** is:

- the environment variables and setting keys ([docs/config.md](docs/config.md)),
- the HTTP API under `/api/`,
- the format of the Rocket.Chat entries (loader script, home anchor),
- the index schema.

A change that breaks one of these raises the major version. A change that
requires a rebuild of the index is listed under **Reindex required** and raises
at least the minor version.

## [Unreleased]

## [1.0.2] - 2026-12-08

### Changed

- `init` needs no Rocket.Chat account any more: it writes the three entries
  directly in Rocket.Chat's database with the MongoDB administrator it asks for
  anyway, and restarts the Rocket.Chat container once through the Docker socket
  (Rocket.Chat reads its settings on start; about 15 seconds). An administrator
  with two-factor authentication (TOTP or e-mail) blocked the REST path before:
  Rocket.Chat asks for a code the run cannot give. A later run that changes
  nothing restarts nothing. Without the socket `init` writes and names the
  restart.
- The self check reads Rocket.Chat's settings and its administrators with the
  service's read-only account; `init` no longer creates a personal access token.
  A token an earlier version wrote keeps working.
- `rcsearch setup` and `setup --restore` take `RCSEARCH_SETUP_MONGO_URL` (the
  MongoDB administrator) and then write through the database as well; the REST
  path with `RCSEARCH_SETUP_ADMIN`/`RCSEARCH_SETUP_PASSWORD` stays for an
  administrator without two-factor authentication.

### Removed

- `MRS_INIT_RC_ADMIN_USER` and `MRS_INIT_RC_ADMIN_PASSWORD`: `init` no longer
  asks for a Rocket.Chat administrator.

## [1.0.1] - 2026-12-07

### Fixed

- `init` and `setup` no longer replace a script or home page of the operator's
  own. The loader call is appended behind an existing `Custom_Script_Logged_In`
  (inside its own function, so its variable cannot clash), the anchor is added
  beside an existing `Layout_Home_Body`. `setup --restore` removes only these two
  parts again and keeps everything else, including changes made after the setup.
  Before, a setup silently removed an existing script (it was only kept in
  `setup-backup.json`).
- The CI and release smoke tests start the image with `RCSEARCH_HOST=0.0.0.0`;
  without it the check from the runner never reached the service.

## [1.0.0] - 2026-12-07

First published release in the company repository
`PapooSoftware/myrocketsearch`; it carries the accumulated changes below.

### Added

- **An installation lives beside existing containers instead of colliding with
  them**. `deploy/compose.example.yml` carries no fixed name any more:
  container, volume and network names follow `COMPOSE_PROJECT_NAME` from `.env`,
  the published port comes from `RCSEARCH_HOST_PORT`, and the two own networks get
  free ranges from `RCSEARCH_SUBNET_DEFAULT`/`RCSEARCH_SUBNET_EXTRACT`. `init`
  picks the installation name (by default the directory's name, otherwise
  `--name`/`MRS_INIT_NAME`), probes the first free port on `127.0.0.1` from 8080
  upwards, and compares the names it will occupy with the containers, volumes and
  networks the Docker socket lists: a name that belongs to another compose project
  stops the run before anything is written, lists every finding, and `--overwrite`
  takes the names over without deleting anything. The same rule holds for the
  read-only MongoDB account `mrs_search`: a run in a directory without its
  credential no longer resets the password of an existing account (another
  installation against the same Rocket.Chat would lose its access); it stops and
  names `--overwrite`. Without a socket the run says
  the names were not checked and prints which ones to verify. An installation from
  before this change keeps its project name and its fixed volume names, so the
  update mounts the existing index instead of an empty one (`docs/upgrade.md`
  shows the transition with the document count before and after). **`init` has to
  run before the first compose command**: the new file requires the six identity
  values, so `up`, `down` and `ps` refuse until it wrote them — an installation
  from before this change stops its containers with the old file first.
- **An installation finishes by itself after `init`**: the indexer builds
  the first index when the alias points at none — the same path as `rebuild`
  (create, fill, swap) — reports progress in its log and in the administration's
  status card, and then streams. A second start builds nothing. Two processes
  cannot build at the same time: a document in `<alias>-build` is the lock, and a
  lock without a heartbeat for five minutes may be taken over, so a crash in the
  middle does not block the next start. A manual `rebuild` that finished first
  keeps the alias, so the search never moves back to older content. While the
  first index is missing, the search page says it is being built instead of
  showing "unavailable", and `rcsearch status` names the running build with its
  progress.
- The word list of the German analyzer is created on the first start when the
  configured profile needs it and it is missing: the one-shot service
  `analyzer-resources` runs without a profile, checks first (`--if-needed`), and
  does nothing on later starts or for any profile but `de`.
- **One command sets the installation up: `init`**. Run from the released
  image, it finds the Docker network of the Rocket.Chat installation, its MongoDB
  (address, replica set from `rs.status()`, database) and its address; generates
  the service key and the OpenSearch password; creates the read-only MongoDB
  account and proves it (reads, a write is refused with code 13, a change stream
  opens); writes the three Rocket.Chat entries with an administrative credential
  it does not store; copies the instance language into
  `RCSEARCH_INDEX_LANGUAGE` and derives the loader address from `Site_Url`; and
  writes `.env` with mode 600 together with a summary. The self check no longer
  needs the administrative password: `init` leaves a personal access token
  (`RCSEARCH_SETUP_USER_ID`, `RCSEARCH_SETUP_TOKEN`). A second run changes only
  what is missing or differs and says "nothing to change"; `--non-interactive`
  takes every answer from `MRS_INIT_*` environment variables. Docker socket
  optional and read-only — without it `init` asks instead of discovering.
- The image has an entrypoint (`node src/cli/rcsearch.ts`) and the default
  argument `server`, so `docker run … <image> init` needs no extra words. Compose
  files name only the subcommand (`command: ["stream"]`); `docker compose exec`
  is unaffected.

### Changed

- **The documentation describes the released program and reads as a finished
  project**. The README now opens with what the search is and what it can
  do, shows two screenshots of a test installation with invented data, and the
  quick start in three steps (`init`, `up -d`, reverse proxy). It states the
  version, the tested Rocket.Chat versions and that the image is not published
  before the first release. The
  two HTML pages became Markdown with Mermaid diagrams (`docs/architecture.md`,
  `docs/install-flow.md`; the HTML files are gone), and `docs/compatibility.md`
  records the check against Rocket.Chat 9.1.0 next to 8.9.0. New: `SECURITY.md`,
  `CONTRIBUTING.md` and issue templates. The quoted output of
  `verify-reader-user.js` in `docs/install.md` matches the script again.
- **The interface defaults to English**. `ui.language` /
  `RCSEARCH_UI_LANGUAGE` now falls back to `en` instead of `de`; the setting also
  chooses the language of agent answers, the `search_messages` tool description
  and export headers. An installation that never stored a value shows English
  after the update. A value stored as `de` keeps applying: neither `init` nor the
  compose example pins `en` — `init` writes `RCSEARCH_UI_LANGUAGE=de` only for a
  German Rocket.Chat instance and otherwise leaves the key empty or out, and the
  compose example passes an empty default. The account language of a person still comes
  first. Documented in `deploy/env.example`, `docs/config.md`, `docs/install.md`
  and `docs/upgrade.md`.
- `xberg` and everything about file contents moved into the compose profile
  `files`. Without the profile no extractor container starts and
  `RCSEARCH_INDEX_EXTRACT_URL` stays empty, which switches content extraction
  off; enabling it takes `docker compose --profile files up -d` and the URL in
  `.env` (`http://xberg:8000`) — Compose cannot derive one service's value from
  another service's profile. `docs/install.md` names the memory requirement with
  and without the profile, measured.
- `analyzer-resources` in `deploy/compose.example.yml` no longer waits for
  `--profile setup`; the indexer waits for it (`service_completed_successfully`)
  so the first index cannot be built before the word list exists.
- `deploy/compose.example.yml` no longer has the one-shot `rc-search-setup`
  service: `init` writes those entries before the first start. The `setup` and
  `setup --restore` subcommands remain for a manual run inside the container.
- `deploy/env.example` no longer suggests keeping the administrative password in
  `.env`; it documents the personal access token instead, including that a token
  carries the full rights of its account (`init` uses it only to read, which is a
  property of the code, not a limit of the token).
- An installation that only pulls the image keeps starting: the entrypoint-compat
  in the CLI still understands the `node src/cli/rcsearch.ts <cmd>` form that the
  previous `compose.yml` carries. `docs/upgrade.md` names the one `init` run after
  the update, which replaces the plaintext password in `.env` with the token.
- `docs/install.md` and the README quick start shrink to fetching `compose.yml`,
  running `init`, `docker compose up -d` and the proxy line. The manual path
  (word list, read-only account, `.env` by hand, `setup` subcommand) is an
  appendix.
- Everything an operator sees outside the service speaks English: the
  CLI, `doctor`, `setup` and `init` messages, the shipped compose files and their
  helpers, the check scripts, the workflows and the Dockerfile. The new
  `tools/check-language.mjs` reports German lines and `test:native` runs it with
  `--strict`.

- The role guard of the browser suite: an agent-dependent specification whose
  service lacks the `agent` role now skips with a named reason instead of
  running into its timeouts. A service that does not answer or answers 5xx still
  fails loudly — only the missing role skips.

### Changed

- The container image is built for `linux/amd64` and `linux/arm64` on a version
  tag and published to `ghcr.io/papoosoftware/myrocketsearch` as `X.Y.Z`, `X.Y` and
  `latest`. An installation is now the compose file and `.env` from a
  release tag: no checkout, no build. Building from source stays possible as the
  documented variant at the end of the compose file.
- The browser test run starts the search service with both roles
  (`api,agent` by default); `MRS_E2E_ROLES` still overrides it.

### Fixed

- A second `init` run no longer reports false errors. It verified the
  stored MongoDB connection under the host name the installation's network knows
  (`mongo`), which a run outside that network cannot resolve, and printed three
  `FAILED` lines with exit 0. It now repeats the check at the address the Docker
  socket reported (or `MRS_INIT_MONGO_HOST`) and answers "not checked (reason)"
  when no check could run; `FAILED` stays the word for a check that ran and gave
  a wrong result, which is printed before the repair and, when the run cannot
  repair it, ends with a non-zero exit. A summary that measured nothing no longer
  claims the installation fits. The line about the stored connection no longer
  mixes MongoDB and Rocket.Chat.
- `init` no longer names a manual `rebuild` as the next step (the indexer builds
  the first index itself) but `status` and `doctor`. The hints of `doctor` name steps that
  exist in `docs/install.md` — 1 for the connection, 4 for the proxy, 5 for the
  browser check — and a new invariant in `test/docs-invariants.test.mjs` holds
  every "docs/…, step N" mention in `src/` against the document.
- A locally built image carries `org.opencontainers.image.version`. The
  Dockerfile fills it from an `MRS_VERSION` build argument (`local` by default),
  the compose example passes that argument to the build, and the documented
  build-from-source command takes it from `package.json` — so the label that
  `docs/install.md` names as a check is no longer missing outside a release
  build.
- The suggestion list of the search line no longer stays shut when the page
  loses the focus: in the overlay the chat page in the parent takes the
  focus, the field blurs without any target inside the page, and the list used
  to close for good — with the typed text standing and the suggestions fetched.
  A focus move to another element of the search page still closes the list, as
  do Escape, Tab and a click outside the search form and the suggestion list.
- The setup check no longer puts an OpenSearch connection string with
  credentials into the hint of the alias point; it is redacted like the errors
  of the neighbouring checks.
- The "without this filter" action of an attachment filter removes
  `has:attachment`/`hat:anhang` (and `has:file`/`hat:datei`) from the search <!-- lang-de -->
  line as well, not only the address.

## 0.9.0 - 2026-12-05

Pre-release snapshot before the first published version.

First versioned snapshot: functionally complete, the public release is pending.

### Added

- Search across the channels, private groups and direct messages of one's own
  memberships, with German word decomposition, partial words from three
  characters, typo tolerance, ranking by recency and nearness, results grouped
  by day with highlighting and image previews.
- Filters as chips and as syntax (`in:`, `author:`/`from:`, `mentions:`,
  `has:`/`has:attachment`, dates with `today`/`yesterday`, `filetype:`,
  negation), suggestions while typing, hits that load while scrolling, context
  view and export as CSV, Markdown or JSON.
- Optional agent search with citation numbers and provider profiles, local or
  external, on read-only tools limited to one's own readable rooms.
- Saved searches with a counter for hits since the last look.
- Administration area with every setting in plain text, provider profiles, a
  status card, the setup check and protected Prometheus metrics.
- Indexing via the database change stream with a nightly reconciliation and a
  rebuild through alias switching; attachments and extracted file content (PDF,
  office documents, OCR) are searchable.
- The analyzer language is chosen once with `RCSEARCH_INDEX_LANGUAGE`
  (`en` by default; `de` adds German word decomposition and needs the word list,
  any other language code gives a neutral chain). A change requires a rebuild,
  and the self-check reports a difference instead of switching silently.
- Container image, compose example, proxy snippets for Apache, nginx, Traefik
  and Caddy, and guides for installation, configuration, security, operation and
  upgrading.

[1.0.0]: https://github.com/PapooSoftware/myrocketsearch/releases/tag/v1.0.0
