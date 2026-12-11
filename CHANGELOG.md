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

## [2.1.2] - 2026-12-11

### Changed

- **The suggestion panel sits under the search field again.** Since 2.1.0 the
  panel stood outside the form, and no ancestor of it was positioned: `top: 100%`
  then meant the height of the window, so it hung at the bottom edge, as wide as
  the window. It now lives inside the search field's box, which carries
  `position: relative`; the panel opens right below the field, as wide as the
  field.

- **No date badge over the hits.** The sticky day badge of the new layout hung
  over the first row while scrolling and is gone (11.12.2026). The hits follow
  each other without a day heading, the time of a hit still carries the full
  date as its title.

## [2.1.1] - 2026-12-11

### Changed

- **Focus without the blue frame.** The search field, the search field of the
  room and person popup, an open select box and the keyboard focus of a hit or
  a room hit no longer draw a frame or a ring in the accent colour. The focus
  shows as the neutral strong border, the keyboard focus as an outline in the
  muted step (4.85:1 on the light, 6.15:1 on the dark surface, above the 3:1 of
  WCAG 2.4.11). The search field no longer draws a second frame inside its box
  on keyboard focus. A test keeps every focus and open rule of the stylesheet
  free of the accent (`test/web/focus-neutral.test.ts`).

## [2.1.0] - 2026-12-11

### Changed

- **The search page wears the look of Rocket.Chat.** The layout follows the
  approved draft in `own/entwurf`: a page title in the size of
  the directory page with a back arrow and a help icon, one 40 px search field
  with the search icon, the `/` hint and the primary button beside it, filter
  selects in the shape of Fuselage boxes (room, person, period, threads, an
  attachment checkbox) whose chosen values stand as chips below with a link that
  resets them, sorting and export in the summary line, message rows with a 36 px
  avatar, bold name, room link, time, tags and a day divider as a centred badge,
  and a contextual bar on the right for facets and saved searches.
- **The agent has the composer of Rocket.Chat:** the question on top, below it a
  grey bar with the spark, the model badge with its dot, the hint text and the
  send button. The ask button next to the search field is gone — the
  composer itself is the way into the conversation.
- **Sorting is a select** (newest, relevance, oldest) in the
  summary line instead of a segmented control next to the filters; the trigger
  carries the current value in `data-sort`, the three choices keep their ids
  `#rcs-sort-<mode>`.
- The stylesheet gains the Fuselage steps of the client as variables
  (`--rcs-neutral`, `--rcs-selected`, `--rcs-line`, `--rcs-titles`,
  `--rcs-soft`, `--rcs-control`, `--rcs-radius-control`). `applyTheme` derives
  them from the client palette, so light and dark follow Rocket.Chat as before.

### Fixed

- **The three places where the new layout left the approved draft.** The search
  field inside the room and person popup drew a second frame and a second focus
  ring inside its 32 px box; the box now carries the frame and the ring alone,
  the field inside stays bare. The popup rows of both filters carry the
  checkbox of the draft (chosen = the primary surface with the white tick) and
  the hit count of the current result, taken from the hit facet — a room or a
  person without a facet entry keeps its row bare, never a 0 and never a number
  from an earlier search. A chosen entry stays in the list with a checked box;
  a click takes it out again, as the cross of its chip does. The closed Threads
  box names its value for every choice, not only when it differs from the
  default: the German label of the default choice reads "Threads: einschließen". <!-- lang-de -->
- The keyboard mark of a popup row left `aria-selected`: in a multi-select
  listbox that attribute names the choice, and a screen reader has to be able to
  tell a chosen row from the row the arrows stand on. The mark is the input's
  `aria-activedescendant` plus `data-active`, which carries the hover background.
- Nothing a hit shows was dropped in the new layout: avatar, name, room link,
  time with the full date as title, the tags thread, attachment and edited, the
  file title, the excerpt with its highlight, the image preview, the attachment
  block and the three actions (open, context, copy link) stay — and they stay
  visible, not hover-only. A render test now demands all of them
  (`test/web/hits-row-parts.test.tsx`).
- The focus of the search field shows the accent border with the 2 px ring of
  the draft again; the neutral outline belonged to the old layout.

## [2.0.0] - 2026-12-09

### Breaking

- **The public HTTP API changed incompatibly.** Search, suggestions, export,
  context, rooms, users and the header room list take their parameters in a
  POST body; a GET answers **405**. Clients that call these endpoints directly
  (scripts, integrations) must switch to POST — the web interface and
  Rocket.Chat need nothing. That is why this release is 2.0.0 and not 1.2.0.
  Details under Changed and in `docs/security.md`.

### Added

- An agent answer survives a lost connection. In production the answer broke with
  `net::ERR_NETWORK_CHANGED` as soon as the network was gone for a moment (Wi-Fi
  switch, VPN, laptop wake-up). A run is no longer tied to its HTTP connection: it
  buffers its events in memory (each with a sequence number in the SSE `id:`
  line), and `GET /api/agent/runs/:id/events?after=<seq>` continues the same run —
  no second question to the model, no second daily request, no lost or doubled
  text. The id travels in the `x-agent-run` header of the `POST /api/agent`
  answer; only its owner may use it (404 for anyone else). While the connection is
  gone the view shows the note `agent.paused` in the panel (no error), retries
  with backoff (1, 2, 4, 8, 15 s) and immediately when the browser reports
  `online`, and gives up only when the run is gone (404/410) or after 60
  attempts.
- Saved searches lose their agent history after a period:
  `saved.agentRetentionDays` (`RCSEARCH_SAVED_AGENT_RETENTION_DAYS`, default 30,
  0 keeps it until the person deletes it). The period counts from the click; the
  saved search itself stays. Enforced on every read and by an hourly sweep of the
  store.
- `agent.maxRunSeconds` (`RCSEARCH_AGENT_MAX_RUN_SECONDS`) sets the total time of
  one agent run in the administration. The default stays 90 s; values are bounded
  to 10 … 3600 s. Before, the 90 s were fixed in the code, and research across
  many rooms against a slow model ran into them.

### Changed

- An agent answer links only where a delivered message links. Clickable are the
  citation numbers `[n]` and those addresses that stand verbatim in the text of a
  message the run delivered to the model — the tool results and the context block
  the person was looking at. Every other link in the answer renders as text, with
  its target echoed beside the label when the label does not spell it out, because
  a click on it would follow the model's word alone (data protection review, risk
  R5: prompt injection with exfiltration through links). The comparison is exact:
  the address is normalised the way a browser normalises an href (host case, the
  path of a bare host, percent-encoding), so another spelling of the same target
  matches, while an appended parameter or a look-alike host does not. The service
  names the permitted addresses in a new `links` event of the answer stream; the
  client keeps a missing event as "nothing may be clicked". The event is part of
  the documented protocol in [agent-backend.md](docs/agent-backend.md). A saved
  conversation carries no delivered messages, so the links of a reopened answer
  stay text as well. Autolinks count as links and go through the same check.
- Every service of both compose templates rotates its Docker log: `json-file` with
  `max-size: 10m` and `max-file: 10`, shared through one anchor. At the measured
  rate of the first production installation (about 6.7 MB per day for `rc-search`)
  that is roughly 15 days. Docker rotates by size, not by time, so the period
  follows the volume — [operations.md](docs/operations.md) states the measurement,
  the formula and the journald alternative for an exact time limit.
- An agent history reaches a saved search only through the click on **Save
  search**. A finished run waits in memory, keyed by the search it was asked in,
  and the click moves it into the entry; the button is enabled by an agent answer
  even without a term or a filter. An answer that names no source is not kept: its
  text could never be checked again. Entries stored automatically before stay —
  and fall under the check on open, so an old history without a source now opens
  without its text.
- A dropped agent history leaves the database file, not only the list: the store
  works with `secure_delete` and truncates its write-ahead log after a sweep.
- Opening a saved entry re-checks every cited message against the current index
  and the reader's rights. If any source is gone or no longer readable, the
  answer text is withheld — the entry shows the question and a notice ("sources
  no longer available") and only the sources that are still readable, without
  naming the vanished one.
- An agent run is ended by an explicit stop, not by a closed connection:
  `DELETE /api/agent/runs/:id`. Stop, collapsing the panel, Escape, a changed
  search underneath and leaving the page send it (`keepalive`), so the behaviour
  visible to a person is unchanged — but a network drop no longer aborts the run
  at the provider, and the person stays "busy" until the run ends. The buffer is
  in memory only, bounded to 4,000 frames and at most four readers per run; it is
  given up at the next question or after three minutes, whichever comes first.
  See `docs/agent-backend.md` section 3.1.
- **Search parameters travel in a POST body, not in the address.** `GET
  /api/search`, `/api/search/suggest`, `/api/search/export`,
  `/api/context/:messageId`, `/api/rooms` and `/api/users/suggest` are POST
  routes now; a `GET` on one of those paths answers 405 with a readable message.
  Reason: a search term in an address is written into the access log of every web
  server on the way — on the production proxy the log held every
  `GET /rc-search/api/search?q=…` in plain text, while the consent behind this
  service promises no content logs. (The data-protection review that asks for
  this is `own/datenschutz/DSFA-AGENTsuche-RocketChat.md`; its formal approval
  is still open and is not part of this release.) Rate limits, validation, `cache-control:
  no-store` and the response shapes are unchanged, and the export still delivers
  a file with the same name and the same `x-export-*` headers.
- **The page keeps its search state in the browser, not in the address.** Reload,
  forward and back still restore the search; the address now carries the display
  mode only (`view`, `embed`, `back`). An old link with `?q=…` (bookmark, chat
  message) still opens that search once, and the address is cleaned at the same
  moment.

### Removed

- The setting `privacy.auditRetentionDays` is gone from the schema, the
  administration and the reference. Nothing read it, and it pretended an audit log
  the service never wrote. An installation that stored it still starts: the key is
  named as retired and skipped on load, while a genuinely unknown key in the
  settings table remains an error. A cached administration bundle that still
  submits the key is answered with 200 and the key is dropped — the neighbouring
  values of that request are saved, and the bundle no longer offers the field after
  the next load.
- The **Copy link** button in the header of the search page. The address no longer
  contains the search, so a copied link would not have shared it. The per-message
  link is unaffected.

## [1.1.1] - 2026-12-08

### Fixed

- `init` no longer takes a reverse proxy or a database container for Rocket.Chat
  because "rocketchat" appears in its container or image name. Rocket.Chat is
  recognised by its compose service or by its image (`rocket.chat` /
  `rocketchat` as the last part of the repository path). With a compose project
  named `rocketchat-docker`, 1.1.0 counted the proxy `rocketchat-web` and the
  database `rocketchat-db` as well and refused to guess; `MRS_INIT_RC_CONTAINER`
  was the only way through.
- The extract run treats the extractor's code `1002` (text recognition gave up on
  an image, e.g. a photo beyond its image-memory limit) as `unreadable bytes`
  instead of a failure, so the file is no longer uploaded again on every run.

## [1.1.0] - 2026-12-08

### Changed

- An entry without a search term is named by the first words of the agent
  question it was asked with, cut after five words or 60 characters plus an
  ellipsis. "Without search term" stands only on an entry with neither a term nor
  a question.
- A search reaches the "Saved searches" block only through **Save search**. The
  page used to write every search into the list about a second after it ran,
  which filled the list with intermediate states nobody meant to keep. Entries
  saved before stay; an agent run still attaches its history to the entry of its
  search by itself. Without a term and without a filter the button stays off —
  there is nothing to save.
- The search page no longer carries an **Administration** button in its header,
  not even for administrators. The search administration is reached through the
  **MyRocketSearch** entry in Rocket.Chat's administration sidebar, or by its
  address (`/home?view=admin`).
- The search node's heap and the container limit around it are configurable from
  `.env`: `RCSEARCH_OPENSEARCH_HEAP` (default `1g`) and
  `RCSEARCH_OPENSEARCH_MEM_LIMIT` (default `2g`). A larger archive — or one with
  file text, where an extraction run failed with `circuit_breaking_exception` at
  a 1 GB heap — raises both without editing the compose file; the defaults keep
  the previous sizing. `docs/operations.md` names the sizes to plan with.
- Text and code files are sent to the extractor with a type it reads, not with the
  type the uploading client claimed: a `.txt` stored as
  `application/force-download`, or a `.php` as `application/x-php`, was refused
  with "unsupported format" although its content is plain text. The extension
  decides now: `text/plain` for text and code files, `text/html` for HTML. Audio
  and video are not uploaded at all — without transcription the answer can only
  be "no text".
- `init` takes `RCSEARCH_TRUST_PROXY` from the proxy itself: the one container in
  Rocket.Chat's network that publishes port 80 or 443 and names itself as a proxy
  gives its address in that network (a proxy in a container does not arrive from
  loopback; a web port alone is no proof, so an unrecognised container is named
  and the value stays `loopback`). Without the socket, with two such containers,
  or with none it writes `loopback` and names it as an assumption. The self check
  compares the configured address with that container and notes another address
  in yellow.
- `init` and the self check read `First_Channel_After_Login` and note that a fresh
  login then lands in a channel instead of the start page, where display mode
  `home` has no search. Neither changes the setting.

### Fixed

- The magnifier no longer ends in a loop between the start page and a channel
  when Rocket.Chat's `First_Channel_After_Login` is set: the loader opens the
  start page through the client's router instead of reloading it, and opens the
  overlay instead of jumping a second time when the start page does not stay.
- The compose example passed `RCSEARCH_ROLES=api` to the search service, but the
  agent routes exist only with the role `agent`: on a Docker installation the
  agent could not be switched on from the administration at all — the config
  route answered 404. The service now carries `api,agent`. The role only
  registers the routes; the switch in the administration still decides whether
  the agent answers (off is the default, then the config reports `enabled:
  false` and a run gets 404). The smoke installation carries the role as well.
- The extractor's container limit was 512 MB, while text recognition of a scanned
  PDF peaks at about 1 GB: the out-of-memory killer ended the container on the
  first production install, and that file's text never reached the index. The
  limit is 2 GB now.
- The extract run no longer dies on an OpenSearch `429`
  (`circuit_breaking_exception`): a transient answer is waited out (doubling pause
  from one to 32 seconds, seven attempts), the message counts as `not written` if
  the write stays refused, and the run goes on instead of ending with a stack
  trace. Five messages in a row whose write stays refused end the run with one
  line; the command reports such a failure in one line and exits non-zero when
  files stay `failed` or messages stayed unwritten, so a run that left work undone
  is not reported as success.
- The extractor's verdicts are no longer treated as technical failures. A refused
  file (unsupported type, no transcription, security limit, invalid input,
  unreadable bytes) is marked as processed with its reason and is not uploaded
  again on the next run; only `failed` is retried. The report counts every reason
  apart (`unsupported type`, `no transcription`, `security limit`, `invalid
  input`, `unreadable bytes`).
- An edit of a message no longer drops the mark "without text": the live path
  rewrote the document without `file_text`, so the next extract run uploaded the
  file the extractor had already refused.
- Direct messages are shown with the name of the other person instead of the
  room id: hits, the room facet, room filter chips, the room picker and the
  export resolve it per viewer from the requesting person's subscriptions and
  follow `UI_Use_Real_Name`. `in:<name>` and `-in:<name>` find a direct room by
  the counterpart's username or display name (a group conversation, which
  carries the list of the others, is reached through its chip or its id).
  Nothing is written into the index — the name is resolved at query time, so no
  rebuild is needed.
- The loader call stands **first** in `Custom_Script_Logged_In`; the operator's
  script follows unchanged. Rocket.Chat wraps the whole field in one function, so
  a statement that threw in the operator's script kept everything after it from
  running — on production a `ReferenceError` in line 34 meant no search button at
  all. A loader an earlier version appended behind the script is moved to the
  front; the run stays fixed (a second run writes nothing) and `setup --restore`
  still removes exactly the loader line.
- `init` and `setup` write non-ASCII characters in `Custom_Script_Logged_In` as
  `\uXXXX`. Rocket.Chat 8.9.1 announces `Content-Length` for the script bundle in
  UTF-16 code units, so every character outside ASCII shortened the response by
  its extra UTF-8 bytes, the browser dropped the truncated bundle and no custom
  script ran (production, 08.12.2026: 24 such characters). In a string or comment
  the escape means the same as the character. `Layout_Home_Body` is HTML and not
  part of that bundle, so it keeps its characters.
- The self check no longer trusts the setting alone: it counts the bytes a
  `Custom_Script_*` field costs against the length Rocket.Chat announces for it,
  fetches the bundle the browser receives (`/home` → `/scripts_<hash>.js`), and
  reports red when the field holds characters outside ASCII, when the answer ends
  before its announced length, when it does not parse, or when it does not carry
  the loader — the case that was green while nothing ran. A loader that is not the
  field's first statement is a yellow hint.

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
