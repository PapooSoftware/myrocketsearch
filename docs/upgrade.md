<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Upgrading

## The image name changed with 1.0.0

From 1.0.0 the image lives at `ghcr.io/papoosoftware/myrocketsearch`, and the
repository at `github.com/PapooSoftware/myrocketsearch`. Tags from before that
release do not exist under the new addresses: an installation that still carries
`MRS_VERSION=<old tag>` in `.env` sets it to `1.0.0` (or a later tag) while it
takes over the new `compose.yml`, otherwise `docker compose pull` asks for an
image that is not there. An installation that built its image itself
(`MRS_VERSION=local`, [docs/install.md](install.md), appendix B) does the same:
either tag the image under the new name (`docker image tag
ghcr.io/papoosoftware/myrocketsearch:local …`) or build it again from the new
checkout — the old image stays under the old name and Compose would pull.

## Normal case: new release, same settings

A release is the image **and** the two files of step 1 of the installation: a
version can bring a new variable, a new service or a changed mount, and neither
the image nor Compose would tell you. Fetch the files first, keep your `.env`,
then pull the image:

```bash
cd myrocketsearch
# 1. the files of the new release (replace 1.0.2 / v1.0.2 with the new tag)
curl -fsSL --proto '=https' --proto-redir '=https' \
  https://raw.githubusercontent.com/PapooSoftware/myrocketsearch/v1.0.2/deploy/compose.example.yml -o compose.yml
curl -fsSL --proto '=https' --proto-redir '=https' \
  https://raw.githubusercontent.com/PapooSoftware/myrocketsearch/v1.0.2/deploy/env.example -o env.example

# 2. keep the image that is running now, for a rollback - before MRS_VERSION in
#    .env changes
docker image tag "ghcr.io/papoosoftware/myrocketsearch:$(grep -m1 '^MRS_VERSION=' .env | cut -d= -f2)" mrs-before-upgrade

# 3. compare the new env.example with your .env, take over what is new,
#    and set MRS_VERSION to the new tag
#    (do NOT take the six identity values at the top - name, port, the two
#    volume names and the two ranges. They belong to one installation and `init`
#    writes them; a copied value would point this installation at an empty data
#    directory.)

# 4. init BEFORE any compose command. The new compose.yml requires the six
#    identity values, so `up`, `down` and `ps` stop with "required variable ...
#    is missing" until init wrote them. init changes only what is missing or
#    differs, so it belongs into every update.
docker run --rm -it --network host \
  --user "$(id -u):$(id -g)" \
  -v "$PWD:/out" \
  -v /var/run/docker.sock:/var/run/docker.sock:ro \
  --group-add "$(stat -c '%g' /var/run/docker.sock)" \
  -e MRS_INIT_NAME="$(basename "$PWD")" \
  ghcr.io/papoosoftware/myrocketsearch:1.0.2 init

# 5. switch
docker compose pull
docker compose up -d
docker compose ps
curl -s http://127.0.0.1:8080/rc-search/healthz   # the port from RCSEARCH_HOST_PORT in .env
```

**The order is binding: `init` first, then compose.** An installation from
before this change cannot even stop with the new file (it lacks the six values), so it
stops its containers with the **old** file before fetching — the section below
walks through that.

Settings in `data.sqlite` and the index survive. The indexer resumes the change
stream at the stored position.

## From an earlier release: the installation keeps its names and its data

That release fixed the container names (`mrs-opensearch`, `mrs-search`,
`mrs-search-indexer`, `mrs-search-xberg`, `mrs-search-analyzer-resources`), the
volume names (`mrs-opensearch-data`, `mrs-search-data`), the published port 8080
and the project name `myrocketsearch` — and that is why a second installation on
the same machine collided with the first. The new `compose.yml` derives all of it
from `.env`, so an update has to say which of those names are this installation's.
Without that, the new file would start with two **empty** volumes while the index
and the settings sit in the old ones.

`init` recognises the installation by itself: its `.env` carries a generated
`RCSEARCH_SECRET_KEY`, and the old volumes still belong to the project
`myrocketsearch`. It therefore keeps the project name — without the `mrs-` prefix,
because that is the name the old containers and volumes really carry, and even
when `MRS_INIT_NAME` names another one — and writes the old volume names into the
new keys. The new file mounts exactly the volumes the old one used:

```
adopts the existing installation myrocketsearch: its volumes mrs-opensearch-data, mrs-search-data belong to it and are kept
installation name: myrocketsearch
service on 127.0.0.1:8080
wrote RCSEARCH_OPENSEARCH_VOLUME=mrs-opensearch-data (was …)
wrote RCSEARCH_SEARCH_VOLUME=mrs-search-data (was …)
```

The order matters twice: the old containers mount the same index volume, so they
have to be gone before the new ones start; and the new `compose.yml` requires the
six identity values from `.env`, which only `init` writes — until it ran, no
compose verb can address the installation any more (`up`, `down` and `ps` all stop
with "required variable … is missing"). Stopping with the **old** file first keeps
both true and leaves the port free:

```bash
cd myrocketsearch

# 0. the document count before the update (old container name on purpose: the
#    new compose.yml is not in place yet)
docker exec mrs-opensearch sh -c \
  'curl -s -u "admin:$OPENSEARCH_INITIAL_ADMIN_PASSWORD" \
   "http://localhost:9200/rcsearch-messages/_count"'
# → {"count":256674,"_shards":{…}}

# 1. stop the old containers and networks with the file that is still in place;
#    keep the volumes (no -v!)
docker compose down
docker volume ls | grep -E 'mrs-opensearch-data|mrs-search-data'   # still there

# 2. the files of the new release, as in the normal case
curl -fsSL --proto '=https' --proto-redir '=https' \
  https://raw.githubusercontent.com/PapooSoftware/myrocketsearch/v1.0.2/deploy/compose.example.yml -o compose.yml
curl -fsSL --proto '=https' --proto-redir '=https' \
  https://raw.githubusercontent.com/PapooSoftware/myrocketsearch/v1.0.2/deploy/env.example -o env.example

# 3. one init run: it keeps the name, pins the old volume names and keeps 8080
docker run --rm -it --network host \
  --user "$(id -u):$(id -g)" \
  -v "$PWD:/out" \
  -v /var/run/docker.sock:/var/run/docker.sock:ro \
  --group-add "$(stat -c '%g' /var/run/docker.sock)" \
  -e MRS_INIT_NAME="$(basename "$PWD")" \
  ghcr.io/papoosoftware/myrocketsearch:1.0.2 init

# 4. the new variables are in .env; set MRS_VERSION to the new tag
grep -E 'COMPOSE_PROJECT_NAME|RCSEARCH_HOST_PORT|RCSEARCH_(OPENSEARCH|SEARCH)_VOLUME' .env

# 5. start with the new file and compare the count
docker compose up -d
docker compose ps
docker compose exec opensearch sh -c \
  'curl -s -u "admin:$OPENSEARCH_INITIAL_ADMIN_PASSWORD" \
   "http://localhost:9200/rcsearch-messages/_count"'
docker compose exec rc-search node src/cli/rcsearch.ts status
```

`docker compose down` removes the containers and the two own networks; the named
volumes stay, and only `down -v` would drop them — never use it here. The
networks are recreated with the ranges from `.env` (`RCSEARCH_SUBNET_DEFAULT`,
`RCSEARCH_SUBNET_EXTRACT`).

Expected: the same installation name, the same two volume names as before, and
the same document count before and after. The indexer resumes the change stream
at the stored position, so nothing is reindexed.

A count of `0` after the update means `RCSEARCH_OPENSEARCH_VOLUME` points at a
volume that does not hold the old index. Compare `docker volume ls` with the line
in `.env`, correct it and run `docker compose up -d` again — nothing was deleted,
the old data still sits in its volume.

Rolling back is the normal case above: the previous image, the previous
`compose.yml`, `docker compose down` and `up -d`. The volumes were never touched.

Two things change visibly for an existing installation, and both are expected:

- **The container names change.** `docker logs mrs-search` becomes
  `docker logs myrocketsearch-rc-search-1` (or `docker compose logs rc-search`).
  Inside the compose network the service answers to its service name `rc-search`;
  a Prometheus that scraped `mrs-search:8080` fetches `rc-search:8080`
  (`docs/operations.md`, section "Logs and status").
- **The port stays 8080 only when it is free at that moment.** `init` keeps a
  stored `RCSEARCH_HOST_PORT` and treats a port published by this installation's
  own container as its own — a legacy installation therefore keeps 8080. If
  something else holds 8080, `init` says so and writes the next free port; the
  reverse proxy (`deploy/proxy/*.md`) and the health check have to name that one.

## After this update: one `init` run

The setup moved out of Compose into the `init` command. After fetching
the new `compose.yml`, run `init` once in the installation directory (the command
is in `docs/install.md`, step 1). It

- removes `RCSEARCH_SETUP_ADMIN` and `RCSEARCH_SETUP_PASSWORD` (the
  administrative password no longer belongs in `.env`),
- checks the three Rocket.Chat entries with the read-only account and writes only
  what differs — through Rocket.Chat's database with the MongoDB administrator,
  followed by one restart of Rocket.Chat,
- leaves every generated secret alone.

**From 1.0.0 or 1.0.1 to 1.0.2:** `init` no longer asks for a Rocket.Chat
administrator and no longer creates a personal access token; the self check reads
Rocket.Chat's settings from the database. A token an earlier `init` wrote
(`RCSEARCH_SETUP_USER_ID`, `RCSEARCH_SETUP_TOKEN`, `RCSEARCH_SETUP_TOKEN_URL`)
keeps working and is left alone; to drop it, empty the three values in `.env`
and revoke the token under My Account → Security → Personal Access Tokens.

Until that run, the six Rocket.Chat points of the self check stay red: the new
`compose.yml` no longer passes an administrative password into the service.

A `compose.yml` of the previous release keeps working with the new image: the
command line it carries (`node src/cli/rcsearch.ts stream`) is still understood,
so the update does not strand an installation that only pulls the image. Fetching
the new file is still the recommendation — the old one keeps the one-shot setup
container that the new image no longer needs.

With an image built from source there is nothing to pull: add the `build:` block
from the end of `compose.yml` again, set `MRS_VERSION=local`, then
`git fetch && git checkout <new release>` and `docker compose build`. Without
that block Compose has nothing to build and pulls the release instead — silently.

The running version is part of that check: `healthz` carries it in the field
`version`, and `node src/cli/rcsearch.ts --version` prints it without touching
the database. The changelog lists what changed between two versions and marks
every release that needs a rebuild of the index.

New settings have a default and do not need to be set. The configuration
reference `docs/config.md` ships with the release; if the file in your checkout
is newer than the running version, the running one applies. One exception is
`metrics.token`: its default is "no token", and the metrics endpoint then
stops answering.

## When the person names look different after the update

The displayed person name follows the Rocket.Chat setting
`UI_Use_Real_Name` (Administration → Layout → User interface). If it is "off" —
Rocket.Chat's default — the username appears instead of the display name, and
everywhere: hit row, person chips, suggestion list, the facet on the right, the
context view and agent citations. Whoever wants to keep the display names
switches the setting on before the update.

The service reads the setting itself from `rocketchat_settings` and needs **read
access** to that collection for it. If that is missing from the start, the
username stays; if reading fails later, the last value read stays. In both cases
the log reports `setting UI_Use_Real_Name not readable`. No restart is
needed: the value applies at the latest one minute after the change.

## When a Prometheus fetches the metrics

`/rc-search/metrics` is no longer readable without proof. Anyone who
fetched the path anonymously gets 404 after the update and sees `up=0` in
Prometheus. Set a token before the update — in the administration (group
Operations, field `metrics.token`) or as `RCSEARCH_METRICS_TOKEN` in `.env` — and
switch the fetch to the header `Authorization: Bearer <token>`. No restart is
needed for that; the proxy snippets in `deploy/proxy/` no longer expose the path,
Prometheus fetches the figures directly from the service on the internal network.
Details: `docs/operations.md`, section "Operations".

## When the interface language changes

The interface defaults to English since this release. A `de` stored in
the administration keeps applying, because neither `init` nor the compose example
pins `en`: `init` writes `RCSEARCH_UI_LANGUAGE=de` only for a German Rocket.Chat
instance, and the compose example passes an empty default. To keep a German
interface on a non-German instance, set `RCSEARCH_UI_LANGUAGE=de` in `.env`
before (or after) the update and restart the service. A German instance proposes
`de`; an operator who wants English there sets `RCSEARCH_UI_LANGUAGE=en`. The
account language of a person still comes first. The setting also chooses the language of agent answers,
the tool description and export headers; `docs/config.md` lists it under
`ui.language`.

## When the index changes

The index names the analyzer language it was built with. The default is
`en`; a German archive needs `RCSEARCH_INDEX_LANGUAGE=de` in `.env` **before**
the first rebuild after this update. Without it, the service builds an English
chain and German compound words become hard to find — `doctor` shows that as a
red "language of the index" point and names the rebuild, and the self-check
already names the same value on the instance-language point when Rocket.Chat
reports a language. Nothing switches silently: the alias keeps serving the old
index until a rebuild completes.

Changes to the analyzer, the mapping or the indexed room types require a rebuild.
The alias points at the old version until the new one is complete, so search stays
available:

```bash
docker compose exec rc-search node src/cli/rcsearch.ts rebuild
docker compose exec rc-search node src/cli/rcsearch.ts status
```

The rebuild creates `rcsearch-messages-v<N+1>`, fills it completely and then
moves `rcsearch-messages` over. It reads MongoDB **once**; messages that appear
during the build are still written to the old version by the running indexer
(the alias points there until the switch). After the switch they are missing
from the new one. So reconcile once afterwards — `reconcile` compares the
document count per room and reindexes divergent rooms:

```bash
docker compose exec rc-search node src/cli/rcsearch.ts reconcile
```

The old version stays in place for rollback; delete it once the new one has
carried:

```bash
docker compose exec opensearch \
  sh -c 'curl -sf -u "admin:$OPENSEARCH_INITIAL_ADMIN_PASSWORD" -X DELETE "http://localhost:9200/rcsearch-messages-v<N>"'
```

**Never delete the index that carries the alias.** After a restart of the
OpenSearch container the analyzer word list must still be mounted: without it
shards stay unassigned and the index is invisible although the data is there.
Remedy without a rebuild: regenerate the word list, then retry the allocation:
```bash
docker compose exec opensearch \
  sh -c 'curl -sf -u "admin:$OPENSEARCH_INITIAL_ADMIN_PASSWORD" -X POST "http://localhost:9200/_cluster/reroute?retry_failed=true"'
```

## When the first index builds itself and file contents moved into a profile

The indexer now builds the first index itself when the alias points at none, and
the one-shot service `analyzer-resources` creates the German word list on the
first start. A second start does nothing. Two things change for an existing
installation:

- **File contents.** `xberg` and everything about them moved into the compose
  profile `files`, and `RCSEARCH_INDEX_EXTRACT_URL` no longer has a default in the
  compose file. If `.env` still carries the old address, the indexer keeps
  calling an extractor that no longer starts: every file is reported as failed
  and its content stays unfindable — quietly, because the self check does not ask
  for the extractor. Either start with `docker compose --profile files up -d`
  (and keep the address) or delete the line to switch content extraction off on
  purpose. After switching it on for an index built without it, run `rebuild`
  and then `extract`.
- **The word list service runs on every `up`.** For `en` or for an existing word
  list it exits within a second; for a German installation it fetches the
  distribution packages **once** and needs network for that. The indexer waits
  for it (`depends_on: service_completed_successfully`); if that run fails, the
  indexer does not start — `docker compose logs analyzer-resources` names why.
  A compose file from an earlier release knows neither the word-list mount in the
  indexer nor this dependency; the new `compose.example.yml` carries both.

## Filling individual gaps

For a few missing messages, reconciliation is enough — it compares MongoDB and
the index and pulls missing documents:

```bash
docker compose exec rc-search node src/cli/rcsearch.ts reconcile
```

## Rolling back

A rollback needs three things: the previous image (the normal case tags it as
`mrs-before-upgrade` — write that reference back into `MRS_VERSION` and run
`docker compose up -d`), the previous index version (stays in place; move the
alias back with `node src/cli/rcsearch.ts swap --version <N>`), and — if
settings changed — a copy of `data.sqlite`. The swap refuses an incomplete index
unless `--force` is given.

## What an upgrade does not change

- The MongoDB account and the reader privileges.
- The entries in Rocket.Chat (`Custom_Script_Logged_In`, `Layout_Home_Body`).
- The reverse proxy, as long as `RCSEARCH_BASE_PATH` stays the same. Change the
  base path and the proxy and the loader URL in Rocket.Chat must follow.
