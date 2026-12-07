<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Installation next to an existing Docker installation

Rocket.Chat stays as it is. Three containers are added — the search service, the
indexer and the index — and one command (`init`) sets the installation up
beforehand. The reverse proxy gets one location under the same host name, and
three settings are written into Rocket.Chat. The procedure in eight steps, with
what each step does technically.

| | |
|---|---|
| +3 | containers (service, indexer and index), set up by one command |
| 3 | settings in Rocket.Chat |
| 0 | changes to the Rocket.Chat image |

```mermaid
flowchart LR
  subgraph Existing["Existing installation (stays)"]
    RC["rocketchat (container)<br/>unchanged image"]
    DB[("rocketchat-db<br/>MongoDB, replica set")]
    Net["Docker network of the installation"]
  end

  subgraph Added["Added by this procedure"]
    Init["init (one command)<br/>finds the installation,<br/>creates the read-only account,<br/>writes .env"]
    Svc["rc-search (service)<br/>API, loader, agent,<br/>doctor check"]
    Idx["rc-search-indexer<br/>first build, change stream,<br/>reconcile"]
    OS[("opensearch (index)<br/>own volume")]
  end

  Browser["Browser<br/>Rocket.Chat page, signed in"]
  Proxy["Reverse proxy<br/>/rc-search/ to the service,<br/>everything else to Rocket.Chat"]

  Browser --> Proxy
  Proxy --> Svc
  Proxy --> RC
  Browser -. loader.js .-> Svc
  Init --> DB
  Init --> RC
  Svc --> DB
  Svc --> OS
  Idx --> DB
  Idx --> OS
  Svc -. attached to .-> Net
  Idx -. attached to .-> Net
```

## The eight steps

**1. One command.** Fetch `compose.yml` from the release and run `init` from the
image. It finds the network, MongoDB and the Rocket.Chat address, generates the
secrets, creates the read-only user in the existing MongoDB and proves it (reads,
no write, change stream), writes the three settings in Rocket.Chat's database
with the MongoDB administrator it does not keep, restarts Rocket.Chat once so it
serves them, and writes `.env` (mode 600). It asks once for the MongoDB
administrator and needs no Rocket.Chat account. Running it again changes only
what differs and answers "nothing to change".

**2. Compose.** `deploy/compose.example.yml` holds
the services `rc-search`, `rc-search-indexer` and `opensearch`; run it as its own
project next to Rocket.Chat. The search service joins its own `default` network,
which carries OpenSearch, and the network of the Rocket.Chat installation.

**3. Reverse proxy: one location.** Under the Rocket.Chat host name, `/rc-search/`
is routed to the service (snippets for Apache, nginx, Traefik and Caddy in
`deploy/proxy/`; 300 s time limit for the agent stream,
buffering off). The same host name is mandatory: only then can the loader read the
login token and stay on the same origin.

**4. First start.** `docker compose up -d` starts OpenSearch and the service; the
entries in Rocket.Chat are already there, and the self check reads them with the
read-only account.

**5. First index build.** The indexer builds the first index by itself when the
alias points at none: create, fill, swap, with progress in its log
(`docker compose logs -f rc-search-indexer`) and in the administration's status
card. `docker compose exec rc-search node src/cli/rcsearch.ts rebuild` is the
manual variant; afterwards the indexer follows the change stream, reconciles at
night and the doctor check reports every point green.

**6. Use.** On the next load of the Rocket.Chat page the magnifier appears in the
navigation bar; a click opens the search in the main area of the home page.
Administrators find the administration in the Rocket.Chat admin menu.

**7. Updates of the search service.** Switch the image,
`docker compose pull && docker compose up -d`. The entries in Rocket.Chat stay,
because the script and the anchor live there, not in the container; run `init`
once after the update so the self check has a token again.

**8. Updates of Rocket.Chat.** After the update run the compatibility check from
a checkout (it needs its development dependencies and a browser):
`npm run compat -- --url … --admin … --password-stdin`. It verifies the measured
assumptions against the new version (setting identifiers, API fields, places in
the client). A red point means: adjust the loader.

## What is changed in Rocket.Chat

- Three settings (script, home-page anchor, custom block visible); previous values
  are saved.
- One read-only MongoDB user in the existing database.
- No change to the image, no fork, no file in the container.

## Security and separation

- The service reads MongoDB only; OpenSearch is closed from outside; metrics only
  with an admin session or a token.
- Own volumes for index and store; the backup is separate from Rocket.Chat.
- Removal: `setup --restore`, remove the Compose project, delete the read-only
  user. The [security page](security.md) and the
  [operations page](operations.md) carry the details.
