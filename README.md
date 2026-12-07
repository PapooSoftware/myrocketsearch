# MyRocketSearch

Message search for Rocket.Chat that runs beside an existing installation. It reads
the messages through a read-only database account, keeps its own search index in
OpenSearch and serves the interface under one path, by default `/rc-search/`.
Rights stay with Rocket.Chat: a person finds only the messages of rooms they are a
member of.

- **Filtered search** — rooms, people, time range, attachments and threads as chips,
  sorted by newest, relevance or oldest; hits grouped by day with the search term
  highlighted and "Open in chat" for the original message. Partial words from three
  characters, optional typo tolerance and German word decomposition (word parts,
  whole word, compounds) go beyond a plain prefix match.
- **File contents** — an optional extractor profile makes the text inside uploaded
  files searchable; without it files stay findable by name and description.
- **An optional agent** — answers a question from the hits of the current search and
  cites them; it only cites messages the asking person may read, and the provider is
  set by an administrator.
- **The rights stay Rocket.Chat's** — a person finds only the messages of rooms they
  are a member of, blocks apply, and the database account of the service can read
  and nothing else.

![Result list: four synthetic release-check messages, the room filter in the search line, and the count line](docs/images/search-results.png)

![Agent answer with cited sources in the agent panel](docs/images/agent-answer.png)

Both screenshots come from a throwaway test installation; the messages and the
people are invented, and the agent answer comes from a test provider, not from a
language model.

## Status

- **Version 1.0.2** — first release 1.0.0 plus corrections. Its history and the
  rule that counts the version are in [CHANGELOG.md](CHANGELOG.md).
- **Tested with Rocket.Chat 8.9.0 and 9.1.0** (measured 2026-12-03 and 2026-12-07),
  MongoDB 8.0 as a replica set, OpenSearch 3.10 and Node 24 in the image. What the
  integration relies on, and what is measured:
  [docs/compatibility.md](docs/compatibility.md).
- Every feature with its status: [FEATURES.md](FEATURES.md).

The image is published by the release workflow when the version tag is pushed,
so the quick start installs from that tag. To build from source instead, copy
`deploy/compose.example.yml` from a checkout and build the image directly with
`docker build` ([docs/install.md](docs/install.md), appendix B);
`MRS_VERSION=local` then makes Compose run that build.

## Requirements

- **Access to Rocket.Chat's database.** `init` needs the MongoDB administrative
  account once and creates a read-only account of its own from then on; MongoDB
  has to run as a replica set, because the indexer follows the change stream. A
  hosted Rocket.Chat without database access, Rocket.Chat Cloud included, cannot
  be used.
- **A reverse proxy in front of Rocket.Chat.** The search lives under the same
  address as Rocket.Chat, path `/rc-search/`: only then does the interface reach
  the Rocket.Chat session and stay on the same origin. An instance that runs
  without a proxy (`http://host:3000`) puts one in front of both — a Caddy
  container does it, see [`deploy/proxy/caddy.md`](deploy/proxy/caddy.md).
- Docker with Compose v2, and about 2 GB of free memory on top of Rocket.Chat.

## Quick start

The steps below assume both points from [Requirements](#requirements): the
MongoDB of Rocket.Chat reachable, and Rocket.Chat behind a reverse proxy.

**1. Fetch the compose file and run `init`.** `init` finds the Docker network of
Rocket.Chat, its MongoDB and its address, generates the secrets, creates the
read-only database account, writes the three Rocket.Chat entries and leaves
`.env` behind (mode 600). It asks once for the admin accounts of MongoDB and
Rocket.Chat and stores neither; for the self check it leaves a personal access
token of the Rocket.Chat administrator in `.env`.

The two addresses below carry the version of this repository (1.0.2); the release
you install carries its own tag, so replace `1.0.2` with that tag. While the
repository is private, the download needs a token and the image needs
`docker login ghcr.io` first.

```bash
mkdir myrocketsearch && cd myrocketsearch
curl -fsSL https://raw.githubusercontent.com/PapooSoftware/myrocketsearch/v1.0.2/deploy/compose.example.yml \
  -o compose.yml

docker run --rm -it --network host \
  --user "$(id -u):$(id -g)" \
  -v "$PWD:/out" \
  -v /var/run/docker.sock:/var/run/docker.sock:ro \
  --group-add "$(stat -c '%g' /var/run/docker.sock)" \
  -e MRS_INIT_NAME="$(basename "$PWD")" \
  ghcr.io/papoosoftware/myrocketsearch:1.0.2 init
```

**2. Start the service.** OpenSearch, the service and the indexer start; the
indexer builds the first index by itself, and nothing has to be started by hand.

```bash
docker compose up -d
```

**3. Route one path through the reverse proxy.** Under the Rocket.Chat host name,
`/rc-search/` goes to the service; snippets for Apache, nginx, Traefik and Caddy
are in [`deploy/proxy/`](deploy/proxy/). The same host name is mandatory — only
then can the loader read the Rocket.Chat session and stay on the same origin.

Then check every point: `docker compose exec rc-search node src/cli/rcsearch.ts doctor`.
While the first build runs, the point "Index alias present" is still red and
`doctor` exits 1; both clear up by themselves when the build is done.

The complete guide, with the manual path, the reverse proxy in detail and the
integration into Rocket.Chat, is in [docs/install.md](docs/install.md).

### What `init` decides

`init` gives the installation its identity: a name (by default `mrs-` plus the
directory's name) from which Compose derives every container, volume and network
name, and a free port on `127.0.0.1` (`RCSEARCH_HOST_PORT`, 8080 when it is free).
A second installation on the same machine therefore starts beside the first. If a
name already belongs to another compose project, `init` names it and writes
nothing: `--overwrite` takes the names over, `--name` installs beside them. The
same rule covers the read-only database account: a second installation against
the same Rocket.Chat does not reset its password — `--overwrite` does, and the
other installation then needs `init` again.

`init` can run again at any time. It changes only what is missing or differs, and
a complete installation answers "nothing to change". Without the Docker socket it
asks for the addresses instead of discovering them; `--non-interactive` takes every
answer from the environment (`MRS_INIT_*`, see [docs/install.md](docs/install.md)).
An installation from before 1.0.0 keeps its old names and its data —
[docs/upgrade.md](docs/upgrade.md).

`MRS_VERSION` in `.env` is optional: without it, Compose uses the tag the compose
file was downloaded with. An update sets it to the new tag and runs
`docker compose pull && docker compose up -d`; a locally built image uses `local`.
Building the image yourself is the variant at the end of
[`deploy/compose.example.yml`](deploy/compose.example.yml).

### Optional extras

A German archive needs the analyzer word list; the one-shot service
`analyzer-resources` creates it on the first start (it fetches the distribution
packages once, needs network for that, and does nothing on later starts). `init`
copies the instance language from Rocket.Chat and says so. With the default `en`
no word list is read.

File contents are optional and live in the compose profile `files`:
`docker compose --profile files up -d` and `RCSEARCH_INDEX_EXTRACT_URL=http://xberg:8000`
in `.env`. Without the profile no extractor container starts and content
extraction is off.

## Documentation

English is the only documentation language. Every documentation page lives under
[docs/](docs/); the root holds the changelog, the feature list and the two policy
pages. The interface itself is bilingual (German and English) through
`web/i18n/`.

| File | Content |
|---|---|
| [CHANGELOG.md](CHANGELOG.md) | Version history and the rule for the public interface |
| [FEATURES.md](FEATURES.md) | All search features with their status |
| [SECURITY.md](SECURITY.md) | How to report a vulnerability, supported versions |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Setting up, tests, SPDX headers, language rules |
| [docs/architecture.md](docs/architecture.md) | How the search is built: diagram, flows, the one change in Rocket.Chat |
| [docs/install-flow.md](docs/install-flow.md) | Installation next to an existing Docker installation: eight steps with diagram |
| [docs/install.md](docs/install.md) | Installation next to an existing Rocket.Chat installation |
| [docs/config.md](docs/config.md) | Configuration reference, generated from `src/config/schema.ts` |
| [docs/security.md](docs/security.md) | Security notes for operation |
| [docs/operations.md](docs/operations.md) | Operation: index, reconciliation, memory, logs |
| [docs/upgrade.md](docs/upgrade.md) | Upgrading, including a full reindex |
| [docs/compatibility.md](docs/compatibility.md) | Tested Rocket.Chat versions and limits |
| [docs/user-help.md](docs/user-help.md) | User help: search and administration |
| [docs/dev-environment.md](docs/dev-environment.md) | Development and measurement environment |
| [docs/dev-i18n.md](docs/dev-i18n.md) | Languages of the interface |
| [docs/agent-backend.md](docs/agent-backend.md) | Agent search: interfaces for the interface |
| [deploy/](deploy/) | Compose example, proxy snippets for Apache, nginx, Traefik and Caddy |

## Development

```bash
npm ci
npm run typecheck        # TypeScript in src, web, lib, scripts and test
npm test                 # vitest
npm run test:native      # invariants without third-party packages
npm run check:spdx       # SPDX header in every source file
npm run build:web        # web/dist with the interface and loader.js
```

The German analyzer needs a word list that is not part of this repository:
`npm run analyzer:resources` generates it from locally installed Debian packages
(origin and licences: [NOTICE](NOTICE)). The first start does that by itself for
`RCSEARCH_INDEX_LANGUAGE=de` (`analyzer-resources` in the compose file); the
default `en` and every other language build the index without a word list.

The code follows the AGPL-3.0-only licence and every source file carries its SPDX
header; the rules for tests, language and commits are in
[CONTRIBUTING.md](CONTRIBUTING.md).

## Licence and copyright notice

MyRocketSearch is released under the GNU Affero General Public License, version 3
(AGPL-3.0-only). The full licence text is in [LICENSE](LICENSE).

Under §7(b) of the licence the copyright notice **„MyRocketSearch by Papoo
Software & Media GmbH"** applies in addition, with a link to the repository at
https://github.com/PapooSoftware/myrocketsearch. It must be preserved in every
version and is visible in the search interface and in the administration; it
cannot be switched off. Details: [NOTICE](NOTICE).

„Rocket.Chat" is a trademark of Rocket.Chat Technologies Corp. MyRocketSearch is
an independent application for Rocket.Chat and is not affiliated with that
company.
