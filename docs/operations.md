<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Operations

Day-to-day operation: index, reconciliation, memory, logs, metrics, backups. Configuration is in `docs/config.md`.

The commands below run in the installation directory, where `compose.yml` and
`.env` live (`docs/install.md`), so `docker compose` needs no `-f`.

## Licence in operation (§13 AGPL)

MyRocketSearch is licensed under the AGPL-3.0 (text: `LICENSE`, attribution:
`NOTICE`). Anyone running a modified version as a network service must offer its
users the source of that version (§13). For the unmodified version from this
repository, pointing at the repository is enough. In practice: keep the source of
the running version reachable and keep the repository address in `NOTICE`
current instead of only promising it.

## The three processes

| Process | Job | Command |
|---|---|---|
| `rc-search` | page, loader, search and agent API | `server` (image default; the entrypoint is `node src/cli/rcsearch.ts`) |
| `rc-search-indexer` | change stream: new, edited, deleted messages | `stream` |
| OpenSearch | the search index | – |

Service and indexer share `/data`: administration settings (`data.sqlite`) and
the change stream position. Lose that directory and the indexer starts over;
messages only become complete again after the next reconciliation.

## Index

The index is named `rcsearch-messages-v<N>`, addressed through the alias
`rcsearch-messages`. A rebuild creates a new version, fills it completely and
only then moves the alias — search keeps answering from the old version
throughout.

```bash
docker compose exec rc-search node src/cli/rcsearch.ts rebuild
docker compose exec rc-search node src/cli/rcsearch.ts status
docker compose exec rc-search node src/cli/rcsearch.ts reconcile
```

The indexer also runs the reconcile by itself at the time in `reconcile.time`
(default 03:30, local time; `off` disables it) and records the result in the
same store that `status` reads. The command remains for a run by hand.

Measured for 256,674 documents: initial build 27.4 s, index 141.5 MB, p95 query
time 8.9 ms (`eval/REPORT.md`).

The previous index version stays in place after a rebuild so a rollback is
possible. It costs space; delete it once the new version has carried a few days:

```bash
docker compose exec opensearch \
  sh -c 'curl -sf -u "admin:$OPENSEARCH_INITIAL_ADMIN_PASSWORD" -X DELETE "http://localhost:9200/rcsearch-messages-v1"'
```

Never delete the version that carries the alias. OpenSearch publishes no port, so
requests to the node run inside its container and take the password from its
environment instead of the command line. The single quotes are deliberate: they
keep the host shell out, so it neither expands the password nor passes it on to
`docker` and `curl`.

## File contents

The content of uploaded files is searchable, not just their name: PDF with a
text layer, DOCX/XLSX/PPTX, ODF, HTML, and images or scanned pages through text
recognition (Tesseract). Extraction runs in a separate service (Xberg, formerly
Kreuzberg) inside the same network — a large PDF therefore does not occupy the
search node's heap while it is parsed. The text taken over does count toward it:
see the section Memory for the heap that an archive with file texts needs.

The bound image is `ghcr.io/xberg-io/xberg:1.3.2`, the newest stable tag of that
line (as of 03.12.2026). The old line `kreuzberg-dev/kreuzberg-full` sits at
4.10.x and only receives bug fixes. **The image lags behind the library:** PyPI
and npm are at xberg 1.5.5. The interface is stable (`POST /extract`, multipart
field `files`, `config` with `ocr.language`); the 4.x version answered with a bare
list, the 1.x version with `{results: […], summary: {…}}` — our caller reads both
shapes, so an image change stays a one-line edit.

The service's limits are now called `XBERG_MAX_MULTIPART_FIELD_BYTES` (set to
25 MB in both stacks, matching our 20 MB per file) and
`XBERG_MAX_REQUEST_BODY_BYTES`; the earlier names with `KREUZBERG_` no longer
apply.

```bash
# Add the content of every file that has none yet (repeatable)
docker compose exec rc-search-indexer \
  node src/cli/rcsearch.ts extract

# Only a part, for a trial run
docker compose exec rc-search-indexer \
  node src/cli/rcsearch.ts extract --limit 50
```

The run names the language used for text recognition and counts why a file
contributed nothing: `without text` (an image without writing, an empty scan),
`unsupported type` (the extractor does not read this format),
`no transcription` (audio or video: not sent, no transcription is configured),
`security limit` (the extractor's own limits, e.g. a document beyond its size rules),
`invalid input` (the extractor judged the file invalid),
`unreadable bytes` (broken PDF or image, or an image text recognition gave up on —
e.g. a large photo beyond the extractor's image-memory limit),
`too large` (limit 20 MB per file), `not in GridFS` (a different storage type),
`storage missing` (the message carries a file that no longer exists) and
`failed`. New files are written by the indexer on the event itself; the run
catches up with the stock — **after a rebuild as well**, because a new index is
created without `file_text`. A rebuild is also needed when the index predates
this version: otherwise OpenSearch creates the fields dynamically, without the
German analyzer, and the content is only findable verbatim (the indexer reports
this at start and in the run).

Whatever stays without content is noted as processed: the next run leaves it
alone. Only `failed` (and `not written`) is retried — everything else is a
verdict, and a verdict does not become better by repeating the upload. A message
with several files carries their contents together; the heading then shows all
names. The index has no state per file, only per message: a message whose other
file delivered text counts as done, so a file that failed next to a readable one
is not taken up again — that is the one case a re-run does not repair.

**What is sent.** The type stored with the upload is not what the extractor reads
by: clients store a `.txt` as `application/force-download` or a `.php` as
`application/x-php`, and the extractor refuses both types although the content is
plain text (measured against `ghcr.io/xberg-io/xberg:1.3.2`: `text/plain` is
accepted for every text-like file, while `application/x-php`, `application/sql`,
`text/css`, `text/x-log` and `text/javascript` are refused). The extension
therefore decides: text and code files are sent as `text/plain` (HTML as
`text/html`, so that the tags stay out of the index) — the one type the extractor
accepts for all of them. Its own format readers (CSV, JSON, XML, YAML, mail,
Markdown) are deliberately not used: they are accepted, but they bring limits of
their own, so a CSV beyond 100,000 table cells or deeply nested JSON would be
refused although the bytes are readable. A file whose stored type says nothing
(`application/force-download`, `application/octet-stream`, empty) and whose
extension is not text-like is left to the extractor, which then sniffs the
content. Audio and video are not sent at all: without a transcription service the
answer can only be "no text", and skipping the upload saves the read from GridFS.

Because the run marks negatives (empty `file_text`, no separate reason field in
the index), it does not touch those files again. To obtain text for files that
were marked without text — after enabling a transcription service, or with a
larger cell limit — create a new index (`rebuild`); a fresh index starts without
`file_text` and the following run reads every file again.

**When the search node pushes back.** A run over a large archive writes far more
than a small node enjoys: with a 1 GB heap the circuit breaker answers `429`
(`circuit_breaking_exception`) while writing `file_text`, and a run that treats
that as fatal throws away hours of work. The run waits instead — the pause
doubles from one second to 32 seconds, seven attempts in total — and continues;
`502`, `503`, `504` and connection errors are handled the same way. Only when one
message's write stays refused after that is it counted as `failed`, and the run
goes on with the next message. A request the node rejects (`400`, `404`) is not
repeated: it would produce the same answer. Five messages in a row whose write
stays refused end the run with one line — a node that rejects that many writes is
broken, and waiting a minute per remaining message would turn an outage into
hours. The command exits non-zero when files stay `failed` or messages stayed
unwritten; the summary is printed either way.

Beside the Rocket.Chat network, the extractor needs an address: inside the
container it is `http://xberg:8000` — the compose file leaves
`RCSEARCH_INDEX_EXTRACT_URL` empty and the operator sets it in `.env` together
with `--profile files` (therefore locked in the admin area — turning it off means
editing `.env`). If the
indexer runs on the host, set `RCSEARCH_INDEX_EXTRACT_URL=http://127.0.0.1:8123`.
A typo in the language goes unnoticed: the extractor silently substitutes a model
it does not know — the report therefore names the REQUESTED value.

Two limits remain: a file above 20 MB is found only through name and
description, and a message whose extraction fails stays findable through name and
description as well — the content is missing then, the search keeps working. If
the extractor's address is missing (`index.extractUrl`, empty by default),
content extraction is off. The text taken over is capped at 1,000,000
characters: it serves finding, and the snippet in a hit is 240 characters long.

The extractor is a service without access control and therefore belongs in its
own network with the indexer (as `deploy/compose.example.yml` sets it up).
Whoever may change its address decides where file bytes go — the admin area
checks the form, not the recipient; link-local and metadata addresses are
blocked. That network also carries the assumption behind the type we send: an
HTML, XML or mail file is read by a format parser, so the extractor must resolve
no entities and fetch no remote resources — a network without egress guarantees
that, whatever the file itself asks for.

The language of text recognition comes from Rocket.Chat's instance language; if
it is empty (the common case on 8.9), `index.ocrLanguages` applies (default
`deu+eng`).

## Memory

Two numbers decide whether the search node serves the archive: the heap and the
container limit around it.

| Archive | Heap | Container limit |
|---|---|---|
| up to about 500,000 messages without file contents | 1 GB | 2 GB |
| about 500,000 messages with file contents, or a larger archive | 2 GB | 4 GB |

The first row is the default of `deploy/compose.example.yml` and the sizing that
was measured for queries. The second applies the same ratio to the case that was
measured as a failure: a content extraction over an archive with file texts. Both
values come from `.env` (`RCSEARCH_OPENSEARCH_HEAP` and
`RCSEARCH_OPENSEARCH_MEM_LIMIT`, documented in `deploy/env.example`), so a larger
archive raises them there without editing the compose file, and
`docker compose up -d` recreates the node with the new size.

Measured: with a 512 MB heap and two full indices the circuit breaker trips at
83 % occupancy and ordinary queries fail with `circuit_breaking_exception`; with
1 GB the same queries pass. An extraction run over a production-sized archive
(about 500,000 messages plus file text) still ended in `circuit_breaking_exception`
(429) at a 1 GB heap and ran through at 4 GB with a peak of about 1 GB — 2 GB
keeps a factor of two above that peak, it is a derivation, not a second
measurement. The container limit must leave room for JVM overhead beyond the
heap and is therefore at least twice the heap. A `mem_limit` equal to the
heap gets the JVM killed by the cgroup OOM killer (measured: 1 GiB limit, 512 MB
heap, JVM at 1.03 GB RSS).

Neither value belongs above half of the machine's memory: a node that has to be
restarted or snapshotted while another service works still needs room. The heap
is locked in RAM (`bootstrap.memory_lock`), so a heap larger than the free memory
keeps the node from starting instead of degrading.

The extractor has a cap of its own. Text recognition of a scanned document peaks
at about 1 GB, so the compose file gives it 2 GB; the input stays bounded by
20 MB per file. At 512 MB the cgroup OOM killer ended the container on the first
production install, and that file's text never reached the index — the message
stayed findable through its file name only.

## Request timeout

The OpenSearch client aborts a request after 5 seconds (`src/clients.ts`). That
is far above the measured p95 (below 60 ms) and far below anything a person
experiences as hanging.

## Logs and status

```bash
docker compose logs -f rc-search
curl -s http://127.0.0.1:8080/rc-search/healthz
curl -s -H 'X-User-Id: …' -H 'X-Auth-Token: …' \
  http://127.0.0.1:8080/rc-search/api/status
```

`8080` stands for the port `init` found free — `RCSEARCH_HOST_PORT` in `.env`
(8080 only on a machine where it is free).

`healthz` checks MongoDB and OpenSearch (503 if one is missing) and names the
running version in the field `version`; `api/status`
answers for signed-in users with alias, document counts, backlog and last
reconciliation. Anchor detection is part of the administration status
(`/api/admin/status`, field `client`).

Prometheus metrics live under `/rc-search/metrics`. They are **not public**:
without proof the service answers 404. Two ways lead in — an
administrator session or the access token from the setting `metrics.token`
(group Operations, stored encrypted, also available as `RCSEARCH_METRICS_TOKEN`).
Fetch them with the header:

```bash
curl -s -H "Authorization: Bearer $RCSEARCH_METRICS_TOKEN" \
  http://127.0.0.1:8080/rc-search/metrics
```

No restart is needed after setting the token; a replaced token applies
immediately. With neither a stored nor an environment token the endpoint stays
closed. The token needs at least 32 characters; an empty field in the
administration means "do not change", so a stored token can be replaced but not
cleared. A value in the URL (`?token=`) is deliberately not accepted: it ends up
in the access log and in the browser history.

The service throttles only after a successful proof: without proof the path always
answers 404, never 429. It counts per address and per proof (token or person), 60
fetches per minute, so two scrapers or an administrator do not lock each other
out. The response carries `cache-control: no-store`, the rejected one too. Without
`server.trustProxy` set, the address behind a proxy is the same for everyone — the
separation by proof then carries the whole load.

Prometheus fetches the metrics directly from the service on the internal network
(`http://rc-search:8080` in the compose network). The path does not belong on the
internet: the snippets in `deploy/proxy/*.md` refuse it.

### Retention of the service logs

Docker's `json-file` driver writes a container's standard output into a file that
grows until the disk is full — without options it never rotates. Both compose
templates (`deploy/compose.example.yml`, `deploy/smoke/compose.yml`) therefore set
a rotation on **every** service, shared through one anchor:

| Option | Value | Meaning |
|---|---|---|
| `max-size` | `10m` | a file is rotated once it reaches 10 MB |
| `max-file` | `10` | at most 10 files are kept; the oldest is deleted |

**Docker rotates by size, not by time.** The driver has no "keep 14 days" option,
so the period follows the volume, not the calendar:

```
days ≈ (max-size × max-file) / (MB written per day)
```

Measured on the first production installation (08.12.2026): `rc-search` wrote about
**6.7 MB per day** — one access line per request, and the agent's status lines. The
indexer writes far less (measured in the same place). With 10 × 10 MB = 100 MB the
search service's log therefore covers about two weeks:

```
100 MB / 6.7 MB per day ≈ 15 days
```

That is the bound the data protection review asks for: the access log holds
addresses, paths and durations per request — and the authors of hit messages even
without `privacy.logQueries` (see [security.md](security.md)).

**The bound is a disk-space limit, not a retention period.** It cuts both ways: a
service that writes much less than 6.7 MB per day keeps its files longer than two
weeks, and a service that writes more keeps them for less. `rc-search` is the one
that was measured; OpenSearch and Rocket.Chat come with the installation and can
well write more, so their files may turn over faster than two weeks — the cap is
what protects the disk, and it is not a guarantee of a period. The start-up
service `analyzer-resources` (and, in the fresh test stack, `rc-search-setup` and
`mongo-keyfile`) writes a few lines per run and is never rotated in practice.

For accountability this matters: size-based rotation means request volume can
push older access lines out before their time. Whoever needs an exact time-based
limit moves the logs to journald instead — a host-level setting, not implemented
here: `logging.driver: journald` in the compose file and `MaxRetentionSec=14d` in
`journald.conf`. journald rotates by time and applies the limit to every service at
once; the price is a second configuration place outside the compose file, and
`docker compose logs` shows nothing for those services any more.

The `logging` block is part of the container configuration, so it takes effect
when a container is recreated — `docker compose up -d` does that after an update
(see [upgrade.md](upgrade.md)), a plain `docker compose restart` does not.

`docker logs` and `docker compose logs` read **all** the files the rotation keeps,
not only the one being written (measured on Docker 29.10.1: a probe container with
`max-size: 4k` and `max-file: 5` answered `docker logs` with 224 of its 4000 lines,
starting at line 3777). Rotating therefore deletes the oldest file, and the cap
bounds what can still be read: the history ends where the oldest kept file begins.

## Backups

| What | Where | Why |
|---|---|---|
| `data.sqlite` | volume from `RCSEARCH_SEARCH_VOLUME` (default `<name>_search-data`) | administration settings (`settings`), provider credentials (encrypted), change stream position (`state`), saved searches including answer texts (`saved`) |
| OpenSearch data | volume from `RCSEARCH_OPENSEARCH_VOLUME` (default `<name>_opensearch-data`) | the search index |

The index is **derivable** from MongoDB (`rebuild`). Real backup value is in
`data.sqlite`. Keep `RCSEARCH_SECRET_KEY` separate from that backup: together
they decrypt the stored provider credentials.

The file runs in WAL mode: the most recent state lives in `data.sqlite-wal`.
While the service is running, `data.sqlite`, `data.sqlite-wal` and
`data.sqlite-shm` belong in the backup together — a copy of the main file alone
loses the most recently written entries.

## Cleaning up test indices

Integration and measurement runs create indices prefixed `rcsearch-it-` and do
not always remove them (24 were present in the test system). They cost space and
distort cluster occupancy:

```bash
docker compose exec opensearch \
  sh -c 'curl -sf -u "admin:$OPENSEARCH_INITIAL_ADMIN_PASSWORD" "http://localhost:9200/_cat/indices/rcsearch-it-*?h=index"'
docker compose exec opensearch \
  sh -c 'curl -sf -u "admin:$OPENSEARCH_INITIAL_ADMIN_PASSWORD" -X DELETE "http://localhost:9200/rcsearch-it-<rest>"'
```

For the local test system there is the cleaner `npm run cleanup:test-indices`: it
deletes only `rcsearch-it-*` older than one hour
and leaves the indices of a running run standing. The manual step above has no
age gate and can hit a running test — use it only when no run is active.

They do not appear in production; a look after each upgrade is enough.

## Theme

The search page follows Rocket.Chat's theme (light, dark, accent) because it runs
in the same origin and reads the client's CSS variables. Rocket.Chat 8.9 has
**no switch** to separate this: whatever the person picks in Rocket.Chat applies
here too. Run standalone, the page follows the system setting.

## Agent

With the agent enabled, each question costs at least one model call and at most
`agent.maxSteps` tool rounds. Provider reachability is shown in the
administration area; a failing provider produces an error in the UI, not a
hanging request. Citations are checked against the messages delivered in that
run.

## Self check

The service checks sixteen items on start and stores the report; the
administration area shows it in the card **Connection to Rocket.Chat**, and the
same report is available as text:

```bash
docker compose exec rc-search \
  node src/cli/rcsearch.ts doctor          # per item green, yellow or red
docker compose exec rc-search \
  node src/cli/rcsearch.ts doctor --json   # for machines
```

`doctor` exits 1 while any item is red — a start script can act on that. A
yellow item is a note that needs no action (the instance language differs
from the index language, or the index language could not be read); it stays
green for the exit code. The items are: loader script, the script bundle the
browser receives, anchor, visibility of the anchor, administrator roles of the
instance, instance language, first channel after login, language of the index
against the setting, site URL against the address of access, trust proxy against
the proxy container, MongoDB readable, OpenSearch reachable, index alias present,
loader delivered, key set, bind address. A red item does **not** stop the
service: the administration should show it, not the start prevent it.

Two items are a judgement call and are explained here:

- **Bind address.** `0.0.0.0` is right inside a container, but it is shielded by
  the port mapping (`127.0.0.1:<RCSEARCH_HOST_PORT>:8080`) — which the service cannot see. It
  therefore counts as green only when `RCSEARCH_TRUST_PROXY` names a proxy;
  without that hint the item is red and the hint names both ways (declare the
  proxy or bind the published port to `127.0.0.1`). Red is also a fixed foreign
  address such as `10.1.2.3` — almost always a mistake.
- **Site URL.** Only the host name is compared, and it is compared against
  `RCSEARCH_LOADER_URL` — the address under which the **browser** loads the
  loader. Without it the item is red: the service would compare Rocket.Chat's
  `Site_Url` with itself and report green without having checked anything. Port
  and path may differ because the proxy sits in front.
- **Loader.** The check covers delivery by the service itself
  (`<own address>/static/loader.js`). The path through the proxy cannot be
  measured from inside — that is what the browser check is for
  (docs/install.md, step 7).
- **Script bundle.** The check reads what the browser actually receives:
  Rocket.Chat's home page names a `/scripts_<hash>.js`, and that file is fetched
  and measured. Fields carrying characters outside ASCII are red with the exact
  number of bytes they cost — 8.9 announces the bundle's length in UTF-16 code
  units and sends UTF-8, so the file arrives short and the browser drops it. An
  answer that ends before its announced length (a shortening proxy), a bundle that
  does not parse, or one without the loader path is red too — the item that was
  green on production while no custom script ran at all (08.12.2026). A loader
  that is not the field's first statement is a yellow note: it only breaks when a
  statement above it throws.
- **Trust proxy.** With the Docker socket the check looks for the one container
  in Rocket.Chat's network that publishes port 80 or 443 and names itself as a
  proxy, and compares its address with `RCSEARCH_TRUST_PROXY`; another address is
  a yellow note ("the proxy got another address, or that address belongs to
  another application"). A container that publishes a web port without looking
  like a proxy is never offered: trusting its forwarded address would turn
  `X-Forwarded-For` into a free pass past the per-connection limits. The service
  container has no socket by default, so in most installations the item says that
  it could not look — a note, not a defect.
- **First channel.** `First_Channel_After_Login` sends a fresh login into a
  channel instead of `/home`; in display mode `home` the search is then not on the
  start page. A note: the setting is the operator's choice, and neither `init` nor
  the check changes it.

## Setup and its way back

`init` (docs/install.md, step 1) writes the three settings in Rocket.Chat and
saves the values it found in `setup-backup.json` next to `.env` (mode 600, no
passwords). The `setup` subcommand writes the same three entries from inside the
container:

| Setting | Value |
|---|---|
| `Custom_Script_Logged_In` | the loader call to `/rc-search/static/loader.js` — first in the field; a script of your own follows unchanged, and non-ASCII characters are written as `\uXXXX` |
| `Layout_Home_Body` | `<div id="rc-search-root"></div>`; added beside a home page that is already there |
| `Layout_Home_Custom_Block_Visible` | `true` |

Both text fields are merged, never replaced. The loader stands **first** because
Rocket.Chat runs the whole field as one function: a statement that throws above
it would keep it from ever starting (the production case on 08.12.2026). The
non-ASCII escapes exist for the same delivery: 8.9 announces the bundle's
`Content-Length` in UTF-16 code units, so a raw character there cuts the file and
the browser drops it. `\u00e4` names the a-umlaut: in a string or comment the
escape is the same string as the character itself.
`Layout_Home_Body` is HTML and is not part of that bundle, so it keeps its
characters. The self check reads the served bundle and names a truncated one
(docs/operations.md, "Self check").

A second run writes only differing values. The backup is created on the first
run and **not** overwritten afterwards: it holds the state before the first
intervention, not the last intermediate state.

```bash
# run the setup again (the password belongs in that one run, not in .env)
docker compose run --rm -e RCSEARCH_SETUP_ADMIN -e RCSEARCH_SETUP_PASSWORD \
  rc-search setup
# undo it: the credential is needed too, because the way back writes settings
docker compose run --rm -e RCSEARCH_SETUP_ADMIN -e RCSEARCH_SETUP_PASSWORD \
  rc-search setup --restore
```

The way back takes only the setup's own part out of the two text fields: the
loader line from `Custom_Script_Logged_In` and the anchor from
`Layout_Home_Body`. Whatever else stands there — before or after the setup —
stays; the script keeps the `\uXXXX` escapes the setup wrote, so the bundle stays
complete. A field that holds nothing but the setup's part (written by a version
that replaced the value) gets the backed-up value exactly as it was saved —
including raw characters outside ASCII, which is the state before the setup. The
switch
`Layout_Home_Custom_Block_Visible` goes back to its backed-up value; if it did not
exist before, it stays as it is and is reported as "untouched": this API cannot
delete it, and a guessed value would be worse than the current one. The way back
also checks that the backup belongs to the same instance — restoring onto another
server would write foreign values.

The setup writes through Rocket.Chat's database with the MongoDB administrator
(`RCSEARCH_SETUP_MONGO_URL`) and needs no Rocket.Chat account; Rocket.Chat reads
its settings on start, so it is restarted afterwards (`init` does that itself
through the Docker socket). The connection string appears in no message of the
run. The self check reads the settings with the service's read-only account; no
Rocket.Chat credential stays in `.env`. An installation from before 1.0.2 may
still carry a personal access token (`RCSEARCH_SETUP_USER_ID`,
`RCSEARCH_SETUP_TOKEN`); empty both and revoke it under My Account → Security →
Personal Access Tokens.

## Upgrading

See `docs/upgrade.md`.
