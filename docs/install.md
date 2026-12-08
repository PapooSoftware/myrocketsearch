<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Installation

MyRocketSearch runs next to an existing Rocket.Chat installation. It changes
nothing in Rocket.Chat itself: the service reads messages from MongoDB
(read-only), keeps its own search index in OpenSearch, and serves the search
page, the loader and the agent under the path `/rc-search/`. Three settings and
one element are entered in Rocket.Chat — `init` does that, so nothing has to be
copied by hand.


## Prerequisites

| | |
|---|---|
| Rocket.Chat | 8.9 and 9.1, measured (`docs/compatibility.md`) |
| Database access | Rocket.Chat's MongoDB, reachable from the installer. `init` needs the administrative account once and creates a read-only account of its own; a hosted instance without database access, Rocket.Chat Cloud included, cannot be used |
| MongoDB | Rocket.Chat's database, running **as a replica set** — without it there are no change streams and only a manual run indexes |
| Docker | with Compose v2 |
| Memory | about 2 GB on top of Rocket.Chat for a normal installation: OpenSearch dominates (measured 05.12.2026 with `docker stats --no-stream`: 1.37 GB with a 512 MB heap, so about 2 GB with the 1 GB heap of the example), the service and the indexer take about 65 MB and 60 MB. With the `files` profile plan about 6 GB: the search node wants 2 GB heap and 4 GB limit there (a content extraction over an archive with file texts ended in a 429 at a 1 GB heap), and the extractor adds up to 2 GB (measured 5 MB idle, 408 MB while text recognition ran on a one-page scan) |
| Reverse proxy | **required**: an address for Rocket.Chat behind a proxy that also routes the search service, path `/rc-search/` under the same address. Without one (`http://host:3000`) put a proxy in front of both — a Caddy container, see `deploy/proxy/caddy.md` |

## Step 1: the compose file and `init`

Nothing is cloned and nothing is built. An installation consists of the compose
file from the release tag, and one command that fills in everything else:

```bash
mkdir myrocketsearch && cd myrocketsearch
curl -fsSL --proto '=https' --proto-redir '=https' \
  https://raw.githubusercontent.com/PapooSoftware/myrocketsearch/v1.1.0/deploy/compose.example.yml -o compose.yml

docker run --rm -it --network host \
  --user "$(id -u):$(id -g)" \
  -v "$PWD:/out" \
  -v /var/run/docker.sock:/var/run/docker.sock:ro \
  --group-add "$(stat -c '%g' /var/run/docker.sock)" \
  -e MRS_INIT_NAME="$(basename "$PWD")" \
  ghcr.io/papoosoftware/myrocketsearch:1.1.0 init
```

`v1.1.0` is the version in this repository (`CHANGELOG.md` lists the versions); the
release you install carries its own tag — use the tag you install. Every command
below runs in this directory, where Compose finds `compose.yml` and `.env` by
itself.

The flags around the image have a reason:

- `--network host` lets the run reach the Rocket.Chat and MongoDB containers by
  their bridge address, without requiring published ports, and it is what makes
  the port probe mean the host's port: without it the run probes the container's
  own loopback and may write a port the start cannot publish. (Docker Desktop
  needs host networking switched on for it; without it, leave the socket away and
  answer the questions.)
- `--user` and `--group-add` give the run the identity of the operator and the
  group of the Docker socket. The image itself runs as `node`, and the socket is
  `root:docker 660` — without both, `.env` belongs to another user afterwards,
  and discovery fails with `EACCES`. The socket is root-equivalent: `:ro` does not
  limit the Docker API. `init` only reads through it, with one exception — the
  restart of the Rocket.Chat container after it changed its settings.
- `-e MRS_INIT_NAME` names the installation after the directory. Inside the
  container the directory is only the mount point `/out`, so the run cannot derive
  the name itself; `--name` and the answer to the question do the same. The name
  becomes the compose project and therefore the prefix of every container, volume
  and network name (the project prefix `mrs-` is added if the name lacks it) — a
  second installation on the same machine needs a different one.

`init` writes `.env` and sets the installation up:

- it **names** the installation — the compose project, by default `mrs-` plus
  the directory's name (`--name` or `MRS_INIT_NAME` names it otherwise, the
  prefix is added if it is missing). Container, volume and network names follow
  from it, so a second installation on the same machine runs beside the first
  instead of colliding with it,
- it **checks** the Docker host before it writes anything: a container, volume or
  network already carrying a name this installation would use — and belonging to
  another compose project — stops the run, is named one by one, and nothing is
  written. `--overwrite` adopts a **volume** of that name (its content stays and
  this installation writes into it); a container or network of that name cannot be
  taken over — remove it (`docker rm`, `docker network rm`) or install beside it
  with `--name`,
- it **probes** a free port on `127.0.0.1`, starting at 8080, and writes it as
  `RCSEARCH_HOST_PORT`; the compose file publishes that port,
- it **finds** the Docker network of the Rocket.Chat installation, its MongoDB
  (address, replica set name from `rs.status()`, database) and its internal
  address, from the running containers; without the Docker socket it **asks**
  for them instead,
- it **generates** `RCSEARCH_SECRET_KEY`, the OpenSearch administrator password
  and the password of the read-only MongoDB account,
- it **creates** the account `mrs_search` with exactly the `read` role and
  proves the three conditions: it reads, a write is refused with code 13, and a
  change stream opens,
- it **writes** `Custom_Script_Logged_In`, `Layout_Home_Body` and
  `Layout_Home_Custom_Block_Visible` — directly in Rocket.Chat's database, with
  the MongoDB administrator — and saves the values it found before in
  `setup-backup.json` next to `.env` (mode 600). A script or home page of your own
  stays: the loader call stands **first** in the field and your script follows
  unchanged — Rocket.Chat runs the field as one function, so an error in your
  script cannot keep the loader from starting. Non-ASCII characters are written
  as `\uXXXX`: 8.9 announces the bundle's length in UTF-16 units, so a raw
  character there would cut it and the browser would drop the whole file
  (`Layout_Home_Body` is HTML and not part of that bundle — it keeps its
  characters). Only when it wrote something does
  it **restart** the Rocket.Chat container through the Docker socket — Rocket.Chat
  reads its settings on start, so it is unreachable for about 15 seconds, once;
  without the socket it tells you to restart it,
- it **reads** `First_Channel_After_Login` and tells you when a fresh login lands
  in a channel instead of the start page — `init` leaves that setting as it is,
- it takes the instance language from Rocket.Chat and proposes the index language
  (`RCSEARCH_INDEX_LANGUAGE`); a German instance also gets
  `RCSEARCH_UI_LANGUAGE=de`, while any other instance leaves the interface key
  out so the English default applies and a stored language keeps working — and
  the loader address from Rocket.Chat's `Site_Url`,
- it writes `.env` with mode 600 and prints what it found, created and wrote.

It asks **once** for the administrative account of MongoDB and keeps it nowhere.
It needs **no Rocket.Chat account**: no administrator, no password, no token —
so an administrator with two-factor authentication is no obstacle. The self check
afterwards reads the settings with the read-only account.

**Run it again** whenever something changes: it changes only what is missing or
differs, and a complete installation answers "nothing to change" without asking
anything.

**Two installations on one machine** differ in the six values at the top of
`.env` (`COMPOSE_PROJECT_NAME`, `RCSEARCH_HOST_PORT`, the two volume names and the
two network ranges) and share nothing else. Install the second one in its own
directory: its name is the directory name, and `init` refuses if a resource of
that name belongs to somebody else. It also refuses when the read-only account
`mrs_search` already exists on the same Rocket.Chat and this directory holds no
credential for it: another installation probably uses it, and a new password would
lock that one out. Run `init` in that installation's directory instead, or pass
`--overwrite` to give the account a new password here — the other installation
then needs `init` again.

**Without the Docker socket** — for instance on a host where it must not be
mounted — leave the second `-v` away; `init` then asks for the network
(`docker network ls | grep -i rocket`), MongoDB and the addresses of Rocket.Chat,
and uses them as the reach of this run. `--network host` is what lets the run
reach the containers; drop it only if those addresses are reachable anyway. The
names are then **not checked** — `init` says so and prints the names to look for
(`docker ps -a`, `docker volume ls`, `docker network ls`); it never passes
silently.

**Unattended** (`--non-interactive`, for CI or a script) every answer comes from
the environment, and a missing one is named:

| Variable | Meaning |
|---|---|
| `MRS_INIT_NAME` | installation name (compose project); default: the directory's name |
| `MRS_INIT_RC_URL` | Rocket.Chat as this run reaches it, e.g. `http://172.18.0.5:3000` |
| `MRS_INIT_RC_NETWORK` | Docker network of the installation |
| `MRS_INIT_RC_INTERNAL_URL` | Rocket.Chat inside that network, e.g. `http://rocketchat:3000` |
| `MRS_INIT_MONGO_HOST` | MongoDB as this run reaches it (`host:port`) |
| `MRS_INIT_MONGO_DB`, `MRS_INIT_MONGO_REPLICA_SET` | database and replica set name |
| `MRS_INIT_MONGO_ADMIN_USER`, `MRS_INIT_MONGO_ADMIN_PASSWORD` | administrative MongoDB account (`admin` if unset); it creates the read-only account and writes Rocket.Chat's three entries |
| `MRS_INIT_RC_CONTAINER` | the Rocket.Chat container's name, when more than one is running (discovery refuses to guess) |

Passwords belong in a file, not on the command line (`--env-file answers.env`,
mode 600): arguments are visible in the process list. `--overwrite` is a flag and
works in this mode as well: `init --non-interactive --overwrite` takes over names
that belong to another installation, exactly as announced.

`MRS_VERSION` in `.env` is the image tag; without it the compose file uses the
release tag it was downloaded with, and `docker compose pull` fetches exactly that
reference. It also takes a digest: `MRS_VERSION=1.1.0@sha256:…`
cannot move, not even if the tag is pushed again, and
`docker image inspect --format '{{index .RepoDigests 0}}'` prints the digest of
a pulled image.

The download and the image both need this repository to be public. While it is
still private, the download needs a token and pulling the image needs
`docker login ghcr.io`.

`RCSEARCH_SECRET_KEY` encrypts the agent's provider credentials. `init` generates
it once and keeps the value on every later run: if it is lost, stored provider
keys must be entered again. It never belongs in version control.

## Step 2: start

```bash
docker compose up -d
curl -s http://127.0.0.1:8080/rc-search/healthz   # the port from RCSEARCH_HOST_PORT in .env
```

Nothing else is needed. The indexer container builds the first index by itself
when the alias points at no index; while it runs, `docker compose logs -f
rc-search-indexer` shows its progress (`First index … : 12000 of 256674
messages`), the status card of the administration shows the same numbers, and
the search page answers "The first index is being built" instead of an error.
When the build is done the alias moves to the new index in one step and the
indexer switches to the change stream. A second start finds the alias and builds
nothing.

Two processes cannot build at the same time — a second indexer, a restart in the
middle and a manual `rebuild` do not create two first indexes. The build marker
lives in OpenSearch (`<alias>-build`); if its heartbeat stops for five minutes
(a crashed run), the next start takes over.

For a German archive (`RCSEARCH_INDEX_LANGUAGE=de`) the one-shot service
`analyzer-resources` creates the analyzer word list before the indexer starts.
It fetches `hyphen-de` and `hunspell-de-de-frami` from the distribution **once**
and needs network for that; every later start exits immediately, and with any
other language it does nothing at all (appendix A).

`healthz` returns `{"ok":true,"opensearch":true,"mongo":true,"version":"1.1.0"}`
and answers with 503 as soon as one of the two is unreachable. The field
`version` names the running release, so an update is checkable without looking
at the image.

The image itself names the release and runs unprivileged — two properties that
used to be visible in the Dockerfile of a checkout and are now properties of a
pulled artifact:

```bash
docker image inspect ghcr.io/papoosoftware/myrocketsearch:1.1.0 \
  --format '{{index .Config.Labels "org.opencontainers.image.version"}} {{.Config.User}}'
# → 1.1.0 node
```

A locally built image (appendix B) names its version too: `local` unless
`MRS_VERSION` names the version it was built from.

## Step 3: the self check

```bash
docker compose exec rc-search \
  node src/cli/rcsearch.ts status

docker compose exec rc-search \
  node src/cli/rcsearch.ts doctor
```

`status` names the alias, the index it serves, the document count, the backlog of
the change stream and — while a first build runs — its progress. The build is
finished when the alias names an index and the document count is above zero;
nothing has to be started by hand.

`doctor` runs the self check; after the first build every point is green. It
exits 1 while one is red, `--json` prints the report for machines.

A **manual rebuild** (a language change, a mapping change, a damaged index) stays
available and keeps the old index serving until the new one is complete:

```bash
docker compose exec rc-search \
  node src/cli/rcsearch.ts rebuild
```

Measured: 27.4 s for 256,674 documents on the development machine. Messages
written between the end of the build and the switch of the alias are not lost —
the indexer resumes from a stored position; a message written *before the stream
ever opened* is picked up by `reconcile` (`docs/operations.md`).

Until the first build the point **Index alias present** of the self check is
red and the search page says the index is being built; both clear up by
themselves.

The language of the index is set once in `RCSEARCH_INDEX_LANGUAGE` and read at
`rebuild`: `en` by default, `de` for a German archive (then the analyzer word list
is required, see the appendix), any other language code for a neutral chain
without stemming. `init` takes the value from Rocket.Chat's instance language;
a change needs a new `rebuild`, and the self check names the built and the
configured profile and reports a difference as a rebuild requirement — the index
never switches language silently.

## Step 4: reverse proxy

The service is published on `127.0.0.1:<RCSEARCH_HOST_PORT>` only — the port
`init` found free, 8080 on a machine where it is free. It reaches the outside
through the reverse proxy that already serves Rocket.Chat — ready-made snippets
in the repository: `deploy/proxy/apache.md`, `nginx.md`, `traefik.md`,
`caddy.md`.

`init` looks for the proxy through the Docker socket: the one container in
Rocket.Chat's network that publishes port 80 or 443 **and** names itself as a
proxy (traefik, nginx, haproxy, caddy, httpd/apache, envoy, …) is the one, and
its address in that network is written (`RCSEARCH_TRUST_PROXY=172.18.0.4`) — a
proxy in a container does not arrive from the loopback address. A web port alone
is no proof, and neither is a second candidate: without the socket, with two
candidates or with an unrecognised container, it writes
`RCSEARCH_TRUST_PROXY=loopback` — an **assumption**, not a discovery — and the
summary names which of the two it wrote (and, for an unrecognised container,
which one it left alone). Without a fitting value the service ignores
`X-Forwarded-For` and its per-connection limits apply to the proxy's address for
everybody (`docs/operations.md`, "Self check" compares the configured address
with the container it finds).

A proxy on the same host arrives from `127.0.0.1` — write that instead of
`loopback` if you want the value pinned: `loopback` is the default `init` writes
and replaces with a discovered address on the next run, `127.0.0.1` is a
deliberate choice and stays.

## Step 5: first check

1. Sign in to Rocket.Chat.
2. The **Search** button appears next to the search field in the header (title
   and accessible name "Search messages (Ctrl+Shift+F)"); it opens the search page.
3. Search for a term from a known message. Hits show room, person and time;
   facets are on the right.
4. Set one filter (room, person or period) — the address carries the filter and
   the hit count changes.
5. In the administration area the card **Connection to Rocket.Chat** shows
   sixteen checks, each green, yellow or red with a hint. The service runs the
   check on start; **Check again** repeats it. The same report as text is the
   `doctor` call from step 3.

   `doctor` exits 1 while any check is red; `--json` prints the report for
   machines (`docs/operations.md`, section "Self check").

User help: `docs/user-help.md`.

## Administration

Anyone with a role from `RCSEARCH_ADMIN_ROLES` (default `admin`) in Rocket.Chat
sees the administration area inside the search page. It holds the product
settings from `docs/config.md` — index rules, search, filters, agent and privacy
— together with provider profiles, the operations status and the rebuild.

The **connection to the infrastructure** — MongoDB, OpenSearch, the service's
address and port, login and roles, Rocket.Chat and the extractor — appears there
as a table and is read-only: each row shows the value in effect, where it comes
from (environment variable, store or default) and that a change needs a restart.
Passwords appear only as a mask. This class of settings is changed exclusively
through `.env` or Compose; a write through the API
(`PUT …/api/admin/settings`) answers 400. The list is in `docs/config.md` under
"Environment only".

## Troubleshooting

| Symptom | Cause and remedy |
|---|---|
| `init` reports `MRS_INIT_… is missing` | a run with `--non-interactive`; give the value through the environment (table in step 1) or drop the flag |
| `init` reports `container/volume/network … belongs to the compose project …` | a name this installation would use already belongs to another installation; nothing was written. `init --overwrite` adopts a *volume* (its content stays), `init --name <name>` installs beside them; a container or network of that name has to be removed first |
| `init` says `the names of this installation were not checked` | no Docker socket was mounted (or it did not answer); check `docker ps -a`, `docker volume ls`, `docker network ls` for the names it prints |
| `docker compose up -d` fails with `Pool overlaps with other one on this address space` | another network on the machine holds the range from `RCSEARCH_SUBNET_DEFAULT`/`RCSEARCH_SUBNET_EXTRACT`; set both to free `10.99.x.0/24` ranges |
| `docker compose up -d` fails with `Bind for 127.0.0.1:<port> failed: port is already allocated` | another program took the port between `init` and the start; set `RCSEARCH_HOST_PORT` to a free port and run `docker compose up -d` again |
| `init` reports `no running Rocket.Chat container found` | the Docker socket is mounted, but Rocket.Chat runs elsewhere; leave the socket away and answer the questions |
| `init` reports `the read-only account mrs_search already exists … and this directory holds no credential for it` | another MyRocketSearch installation against the same Rocket.Chat uses the account, and a new password would lock it out; nothing was written. Run `init` in that installation's directory, or `init --overwrite` here (the other installation then needs `init` again) |
| `init` reports `write refused: FAILED` | the account has write rights (for instance a leftover account of another tool); `init` refuses to change an account it did not create. Rename or remove it (`db.getSiblingDB('rocketchat').dropUser('mrs_search')`) and run `init` again |
| `init` reports `change stream: FAILED` | MongoDB does not run as a replica set; without one there are no change streams (`docs/operations.md`) |
| `init` reports it could not derive the loader address | Rocket.Chat has no `Site_Url`; set `RCSEARCH_LOADER_URL` in `.env` (the address the browser loads Rocket.Chat under) and run `init` again |
| `healthz` reports `mongo: false` | connection string, password encoding or reader account privileges; `init` reports which of the three conditions fails |
| `healthz` reports `opensearch: false` | OpenSearch not ready yet (first start takes 60–150 s) or wrong credentials; `docker compose logs opensearch` |
| index build fails with a missing word list | `RCSEARCH_INDEX_LANGUAGE=de` and the word list step did not run (appendix); with `en` the word list is not read at all |
| search returns nothing although messages exist | empty index (`status`), an account without room subscriptions (administrator accounts often have none), or the change stream never ran |
| loader button is missing | `Custom_Script_Logged_In` contains HTML instead of JavaScript, or the proxy does not serve `/rc-search/static/loader.js` (path truncated?) |
| the loader button is missing although the entry is right | the script bundle the browser receives is cut: Rocket.Chat 8.9 announces its `Content-Length` in UTF-16 code units, so non-ASCII characters in a `Custom_Script_*` field shorten it and the browser drops the file. `doctor` names the missing bytes and the field; run `init` (or `npm run setup`) once — it writes the characters as `\uXXXX` — and let it restart Rocket.Chat |
| `doctor` reports the loader is not the field's first statement | the entry was written by 1.0.0–1.0.2, which appended it behind the script. Run `init` once: it moves the loader to the front and restarts Rocket.Chat (a hint, not an error — it only breaks when a statement above it throws) |
| `doctor` notes that `First_Channel_After_Login` is set | every fresh login lands in that channel instead of `/home`; with display mode `home` the search is then not on the start page. Clear the setting (Administration → Layout) if the start page should show it — neither `init` nor the check changes it |
| after a `docker compose up -d` the proxy address in `doctor` no longer matches | the proxy container got a new address in Rocket.Chat's network. Set `RCSEARCH_TRUST_PROXY` to the address the hint names and restart the service, or run `init` again |
| search field in the main area stays empty | `Layout_Home_Custom_Block_Visible` is `false` or `#rc-search-root` is missing from `Layout_Home_Body`; run `init` again |
| status card: "Loader script written to Rocket.Chat" is red | `init` never ran, or ran against another instance; the hint next to the item names the expected path |
| status card: "Site URL matches the address of access" is red | `RCSEARCH_LOADER_URL` names a different host than Rocket.Chat's `Site_Url`; both must be the name the browser loads them under |
| the Rocket.Chat points are red although `init` wrote the entries | Rocket.Chat was not restarted (no socket, or the restart failed — `init` says so); `docker restart <rocket.chat container>` |
| the loader does not load right after `init` | Rocket.Chat serves its settings from memory and reads them on start; `init` restarts it when it changed them — without the socket, restart it yourself |
| agent answer arrives only at the end | response buffering in the proxy; see `deploy/proxy/*.md`, section on the event stream |

## Appendix A: the manual path

What `init` does can be done by hand — for an installation where the Docker
socket must not be touched, or to understand what is written where. The helpers
come from the same release tag:

```bash
mkdir -p scripts
curl -fsSL --proto '=https' --proto-redir '=https' \
  https://raw.githubusercontent.com/PapooSoftware/myrocketsearch/v1.1.0/deploy/scripts/create-reader-user.sh \
  -o scripts/create-reader-user.sh
curl -fsSL --proto '=https' --proto-redir '=https' \
  https://raw.githubusercontent.com/PapooSoftware/myrocketsearch/v1.1.0/deploy/scripts/verify-reader-user.js \
  -o scripts/verify-reader-user.js
```

**`.env`** starts from the example, which documents every value:

```bash
curl -fsSL --proto '=https' --proto-redir '=https' \
  https://raw.githubusercontent.com/PapooSoftware/myrocketsearch/v1.1.0/deploy/env.example -o .env
chmod 600 .env
openssl rand -base64 48          # → RCSEARCH_SECRET_KEY
```

The six values at the top of the file are the installation's identity
(`COMPOSE_PROJECT_NAME`, `RCSEARCH_HOST_PORT`, the two volume names, the two
subnet ranges). They are commented out in the template on purpose, so a copied
file cannot hand a second installation the first one's names: a manual
installation sets them itself, and `init` writes them without being asked.

`RCSEARCH_RC_NETWORK` is the network of the installation
(`docker network ls | grep -i rocket`). Special characters in the MongoDB
password must be URL-encoded in `RCSEARCH_MONGO_URL` (`@` as `%40`, `:` as
`%3A`); `authSource` is the database the account lives in — with the helper below
that is Rocket.Chat's database itself.

**The read-only account:**

```bash
read -rs MONGO_ADMIN_PASSWORD && export MONGO_ADMIN_PASSWORD
read -rs READER_PASSWORD && export READER_PASSWORD
bash scripts/create-reader-user.sh
```

`read -s` reads without echo and without a shell history entry; the password goes
through the environment, not through an argument (arguments are visible in the
process list). Other variables: `MONGO_HOST` (default `127.0.0.1:27017`),
`MONGO_ADMIN_USER` (default `admin`), `MRS_READER_USER` (default `mrs_search`).
If `mongosh` is only available inside the container:

```bash
docker exec -i -e MONGO_ADMIN_PASSWORD -e READER_PASSWORD <mongo-container> \
  bash -s < scripts/create-reader-user.sh
```

Then verify — the script checks all three conditions and prints a verdict:

```bash
read -rs MRS_MONGO_PASSWORD && export MRS_MONGO_PASSWORD
docker cp scripts/verify-reader-user.js <mongo-container>:/tmp/
docker exec -it -e MRS_MONGO_PASSWORD -e RCSEARCH_MONGO_DB=rocketchat \
  <mongo-container> mongosh 127.0.0.1:27017 --quiet --file /tmp/verify-reader-user.js
```

Expected — three lines, then the verdict:

```text
ok   reading: message read
ok   read only: 13 not authorized on rocketchat to execute command { insert: "mrs_verify_write_probe", … }
ok   change stream: open, no event in 1.5 s (expected without write traffic)

Result: the user is suitable for the search service.
```

The middle line names the refused write in full (MongoDB repeats the insert
command); only that detail is shortened here. Exit code 0 means all three
conditions hold. A `FAIL` line names the condition that does not, and the script
ends with exit code 1.

**The three Rocket.Chat entries** are written by the `setup` subcommand — through
Rocket.Chat's database with the MongoDB administrator (no Rocket.Chat account, so
two-factor authentication is no obstacle), and Rocket.Chat is restarted
afterwards because it reads its settings on start. The connection string carries
the password; put it in a file of mode 600 and export it from there (quote the
value — it contains `&`), not on the command line:

```bash
# admin.env: RCSEARCH_SETUP_MONGO_URL='mongodb://<admin>:<password>@<mongo host>:27017/?authSource=admin&directConnection=true'
set -a; . ./admin.env; set +a
docker compose run --rm -e RCSEARCH_SETUP_MONGO_URL rc-search setup
docker restart <rocket.chat container>
```

It saves the values it found in `setup-backup.json` **in the container's
`/data`**, and a second run writes only what differs. Undo:

```bash
docker compose run --rm -e RCSEARCH_SETUP_MONGO_URL rc-search setup --restore
docker restart <rocket.chat container>
```

`init` keeps its backup next to `.env` in the installation directory, not in
`/data`. To undo what `init` set, hand that file to the run:

```bash
docker compose run --rm -v ./setup-backup.json:/data/setup-backup.json:ro \
  -e RCSEARCH_SETUP_MONGO_URL rc-search setup --restore
docker restart <rocket.chat container>
```

The way back removes only the loader call and the anchor; a script or home page
of your own stays as it is now. A Rocket.Chat administrator **without**
two-factor authentication can take the REST way instead
(`-e RCSEARCH_SETUP_ADMIN -e RCSEARCH_SETUP_PASSWORD`, `RCSEARCH_SETUP_URL`
defaults to the internal address); Rocket.Chat then serves the change without a
restart.

**The analyzer word list (German only).** Only the German analyzer splits
compound words, and it needs a word list for that. The one-shot service
`analyzer-resources` creates it on the first start when the configured language
resolves to `de` and the file is missing. It checks first: on every later start it
exits immediately, and for `en` or any other language code it does nothing at all.
The indexer waits for it, so the first index cannot be built without it.

The word list is third-party material (origin and licences: `NOTICE`) and
therefore not in the repository. The service installs `hyphen-de` and
`hunspell-de-de-frami` **from the distribution**, which is the one moment the
installation needs network; a machine without it runs the step once by hand where
it has network, or mounts the file:

```bash
docker compose run --rm analyzer-resources   # prints what it does; "nothing to do" = already there
docker compose --profile setup run --rm analyzer-resources   # the old invocation still works (profile is unused now)
```

The command writes `./opensearch/resources/de/de_DE.words` next to `compose.yml`
(about 2 MB, roughly 170,000 words); both mounts read it from there, so the
directory belongs to the installation, not to the image. Run the command in the
installation directory — the path is relative to `compose.yml`, and Docker creates
a missing directory there.

## Optional: file contents (compose profile `files`)

The text inside uploaded files — a PDF, an office document, a scanned page through
OCR — is optional; a default installation does not carry it. It lives
in the compose profile `files`:

```bash
# in .env:  RCSEARCH_INDEX_EXTRACT_URL=http://xberg:8000
docker compose --profile files up -d
```

Without the profile no extractor container starts; `RCSEARCH_INDEX_EXTRACT_URL`
stays empty (the compose file defaults it to nothing), content extraction is off,
and a message with a file stays findable by file name and description. With the
profile, `xberg` parses the bytes in its own network: the indexer reads the upload
from MongoDB and sends it over, the extractor never sees a credential.

Compose cannot derive one service's value from another service's profile — that is
why the URL is a line in `.env` and not a default in the compose file. Turning the
profile on later needs a rebuild (`rebuild` then `extract`, `docs/operations.md`):
the content fields enter the index with the current mapping, and a rebuild is what
writes them for the existing messages.

Memory: the extractor container is capped at 2 GB in the compose file, which is
the number to plan with — text recognition loads a model. Measured 05.12.2026
(`docker stats --no-stream $(docker compose ps -q xberg)`): 5 MB idle, 408 MB for the OCR of a
one-page scan. A scanned PDF reached about 1 GB in production, and at the 512 MB
cap of the previous release the container was ended by the out-of-memory killer
and the file's text was missing from the index. The input stays bounded by the
20 MB per file.

Text extraction is also the reason the search node wants more heap with the
`files` profile: an extraction over an archive with file texts ended in a
`circuit_breaking_exception` at a 1 GB heap. Raise `RCSEARCH_OPENSEARCH_HEAP` to
`2g` and `RCSEARCH_OPENSEARCH_MEM_LIMIT` to `4g` in `.env` for such an archive
(`docs/operations.md`, section Memory).

The required values must all be present **before** any Compose command runs:
Compose interpolates the whole file, including for a one-shot container and for
`down` and `ps`. If a value is missing, each of those commands fails with
`required variable … is missing a value` — including the teardown of a failed
install.

## Appendix B: building the image from source

Only inside a checkout — an installation from step 1 needs none of this. Build the
image directly first: Compose itself needs the values from `.env`, which `init`
writes afterwards, so `docker compose build` cannot come before step 1.

```bash
git clone https://github.com/PapooSoftware/myrocketsearch && cd myrocketsearch
cp deploy/compose.example.yml compose.yml
docker build -t ghcr.io/papoosoftware/myrocketsearch:local .

# Step 1, with the locally built image; it writes .env.
docker run --rm -it --network host \
  --user "$(id -u):$(id -g)" \
  -v "$PWD:/out" \
  -v /var/run/docker.sock:/var/run/docker.sock:ro \
  --group-add "$(stat -c '%g' /var/run/docker.sock)" \
  -e MRS_INIT_NAME="$(basename "$PWD")" \
  ghcr.io/papoosoftware/myrocketsearch:local init

# Let Compose run the local image instead of a released one.
printf 'MRS_VERSION=local\n' >> .env
docker compose up -d
```

The image tag and the `org.opencontainers.image.version` label follow
`MRS_VERSION`, and the Dockerfile defaults both to `local` — so the plain
`docker build` above is not taken for a release. To name the version the build came
from, pass it as a build argument; once `init` wrote `.env`, the build block at the
end of the compose file does the same through Compose:

```bash
docker build --build-arg MRS_VERSION="$(node -p 'require("./package.json").version')" \
  -t ghcr.io/papoosoftware/myrocketsearch:local .
# after step 1, with the build blocks in compose.yml:
MRS_VERSION="$(node -p 'require("./package.json").version')" docker compose build
```

The release workflow sets the label itself, so a pulled image names its release
either way.

`npm run build:web` is not needed: the Dockerfile builds the interface itself.
Steps 2 to 5 hold unchanged.
