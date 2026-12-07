# Local development environment

The environment serves the measurement from phase 0 of the plan: MongoDB with the
data export, OpenSearch with the German analyzer, no Rocket.Chat instance.

## Start

```bash
npm ci
npm run analyzer:resources      # writes opensearch/resources/de/de_DE.words
docker compose -f compose.dev.yml up -d
```

Afterwards these are reachable:

| Service | Address | Note |
|---|---|---|
| MongoDB | `127.0.0.1:27017` | replica set `rs0`, single node, no authentication |
| OpenSearch | `127.0.0.1:9200` | one node, heap 512 MB, security plugin off |

Both ports are bound to `127.0.0.1`. Container and volume names carry the prefix
`mrs-`, the compose project is called `mrs-default` and uses the fixed range
`10.99.99.0/24` — on this machine the default ranges assigned by Docker are used
up by other projects.

## Data import

The export stays outside the repository:

```bash
MRS_DATA_DIR=/path/to/export node scripts/import-export.ts
```

The run creates the database `rocketchat` with the collections
`rocketchat_room`, `rocketchat_subscription`, `rocketchat_message` and `users`.
A second run aborts while documents are present; `--force` empties the
collections first. Measured: 290,246 documents in 31 s, of which 288,701
messages.

## Indexing and measuring

```bash
node scripts/index-messages.ts          # index rcsearch-messages-v<N> + alias
node eval/run-baseline.ts               # $text and RegExp in MongoDB
node eval/run-opensearch.ts             # the same question set against OpenSearch
node eval/run-coverage.ts               # what does the analyzer no longer find?
node eval/compare.ts                    # precision@10 and query variants
```

A second run builds a new version and switches the alias only after the build is
complete; the previous version is removed afterwards. An index that serves the
alias is never deleted beforehand — so search also answers during a rebuild.
`--room-types` overrides the released room types (default `c,p,d`).

Further switches: `--version <n>` picks the index version, `--force` empties the
collections before the import, `--create-text-index` creates the text index
`msg_text` (write access to the chat database), `--allow-remote` lifts the
import's restriction to the local machine — both only on purpose.

Result files with message IDs land under `.yesmem/tmp/` and do not belong in the
repository; the measurement report is in `eval/REPORT.md`.

## Connection string: directConnection

The replica set announces itself under the container name `mongo:27017`. The
machine cannot resolve that name, so import and measurement runs connect to the
published port with `?directConnection=true`. From a container in the same
compose project the string is `mongodb://mongo:27017/?replicaSet=rs0` instead.

## Language resources

Only the German profile (`RCSEARCH_INDEX_LANGUAGE=de`) reads a word list.
`opensearch/resources/de/de_DE.words` is generated from the Debian packages
`hyphen-de` and `hunspell-de-de-frami` and is not versioned; origin, licences and
the reason no hyphenation patterns are used are in `NOTICE` and in
`eval/REPORT.md`. The integration tests create German indexes and need the file;
`RCSEARCH_INDEX_LANGUAGE=en` (the default) or `neutral` indexes without it.

## Test system

Two inputs are local and not versioned, and the integration tests skip
themselves silently without them: `opensearch/resources/de/de_DE.words` (see
above) and `.yesmem/tmp/testsystem-manifest.json`. In a fresh worktree create
both before the first run:

    npm run analyzer:resources
    node scripts/build-manifest.ts

`build-manifest.ts` only reads the existing test database. It writes the
manifest, including the account without a room (`accounts.ohneRaum`) that the
access test needs for its check that a room created at login does not leak into
another person's list — but only if that account exists and its stored hash
matches `MRS_TEST_PASSWORD`; otherwise the entry stays out and the two checks
skip themselves. A separate helper creates the account (it never deletes
anything) and adds the entry to an existing manifest. Without the manifest the
run reports skipped files — green, and worth nothing.

Every worktree shares that test database. The section that grants and revokes a
membership takes a lock (`/tmp/myrocketsearch-test-db.lock`,
`test/support/lock.ts`), because one membership per room and person is all the
database allows: two suites running at the same time would take it from each
other.

The browser tests of the compose profile `e2e` are internal working material and
do not travel into a release: in a published checkout the profile has nothing to
run. The test system itself is published.

## Memory

The machine has about 6 GB of free RAM while roughly 20 foreign containers run.
Hence: OpenSearch heap 512 MB, no dashboards, one node. Before a run with a full
index a look at `free -g` is worth it.
