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
search node's heap.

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
contributed nothing: `too large` (limit 20 MB per file), `not in GridFS`
(a different storage type), `storage missing` (the message carries a file that
no longer exists), `no text` (an image without writing) and `failed`. New files
are written by the indexer on the event itself; the run catches up with the
stock — **after a rebuild as well**, because a new index is created without
`file_text`. A rebuild is also needed when the index predates this version:
otherwise OpenSearch creates the fields dynamically, without the German
analyzer, and the content is only findable verbatim (the indexer reports this at
start and in the run).

Whatever stays without content is noted as processed: the next run leaves it
alone. Only `failed` is retried. A message with several files carries their
contents together; the heading then shows all names.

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
blocked.

The language of text recognition comes from Rocket.Chat's instance language; if
it is empty (the common case on 8.9), `index.ocrLanguages` applies (default
`deu+eng`).

## Memory

OpenSearch needs at least a 1 GB heap for around 500,000 messages. Measured: with
512 MB and two full indices the circuit breaker trips at 83 % occupancy and
ordinary queries fail with `circuit_breaking_exception`; with 1 GB the same
queries pass. The production example therefore sets `-Xms1g -Xmx1g` and
`mem_limit: 2g` — the container limit must leave room for JVM overhead beyond the
heap. A `mem_limit` equal to the heap gets the JVM killed by the cgroup OOM
killer (measured: 1 GiB limit, 512 MB heap, JVM at 1.03 GB RSS).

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

The service checks thirteen items on start and stores the report; the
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
green for the exit code. The items are: loader script, anchor, visibility of the
anchor, administrator roles of the instance, instance language, language of the
index against the setting, site URL against the address of access, MongoDB
readable, OpenSearch reachable, index alias present, loader delivered, key set,
bind address. A red item does **not** stop the service: the administration
should show it, not the start prevent it.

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

## Setup and its way back

`init` (docs/install.md, step 1) writes the three settings in Rocket.Chat and
saves the values it found in `setup-backup.json` next to `.env` (mode 600, no
passwords). The `setup` subcommand writes the same three entries from inside the
container:

| Setting | Value |
|---|---|
| `Custom_Script_Logged_In` | the loader call to `/rc-search/static/loader.js`; appended behind a script that is already there |
| `Layout_Home_Body` | `<div id="rc-search-root"></div>`; added beside a home page that is already there |
| `Layout_Home_Custom_Block_Visible` | `true` |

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
stays. A field that holds nothing but the setup's part (written by a version that
replaced the value) gets the backed-up value. The switch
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
