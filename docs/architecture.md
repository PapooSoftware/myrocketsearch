<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# How the search works in Rocket.Chat

Four parts, one point of contact: Rocket.Chat itself stays unchanged. A search
service reads the messages, keeps an index current, and delivers hits, agent
answers and administration to the page in the browser. The only setting made in
Rocket.Chat loads a script.

| | |
|---|---|
| 1 | setting required in Rocket.Chat (three are written: script, home-page anchor, custom block visible) |
| 3 | containers besides Rocket.Chat (service, indexer, OpenSearch) |
| 0 | changes to the Rocket.Chat code |

```mermaid
flowchart LR
  subgraph RC["Rocket.Chat (unchanged)"]
    RCPage["Rocket.Chat page, signed in"]
    RCSetting["Custom_Script_Logged_In<br/>loads loader.js"]
  end

  subgraph Browser["Browser"]
    Loader["Loader (loader.js)<br/>magnifier in the navigation bar,<br/>page in the main area"]
    Page["Search page<br/>hits, filters, context, agent,<br/>administration; state in the history entry"]
  end

  Proxy["Reverse proxy<br/>/rc-search/ to the service,<br/>everything else to Rocket.Chat"]

  subgraph Service["MyRocketSearch service (rc-search)"]
    API["API (role api)<br/>search, suggestions, context,<br/>administration, agent stream"]
    Indexer["Indexer (role indexer)<br/>change stream, alias switch, reconcile"]
    Agent["Agent (role agent)<br/>read-only tools, citations checked"]
    Store[("Store<br/>settings, secrets,<br/>resume tokens (encrypted)")]
  end

  Mongo[("MongoDB of Rocket.Chat<br/>read-only account,<br/>change stream")]
  OS[("OpenSearch<br/>rcsearch-messages<br/>analyzer per index language")]
  Provider["AI provider<br/>local or external"]

  RCPage --> Loader
  RCSetting -.-> Loader
  Loader --> Proxy
  Page --> Proxy
  Proxy --> API
  API --> Mongo
  API --> OS
  Indexer --> Mongo
  Indexer --> OS
  Agent --> OS
  Agent --> Provider
  API --> Store
```

The browser talks only to the service through the proxy. It never reaches the
database or the index. The script setting and the home-page anchor are the only
touchpoints with Rocket.Chat.

## One search, step by step

1. **Rocket.Chat delivers the page with the script.** The setting
   `Custom_Script_Logged_In` makes the browser load `loader.js` from the service
   through the proxy, from the same origin.
2. **The browser asks the service.** Search, suggestion, context, agent or
   administration, always with the login token. The results page checks the
   session before the first render; without a valid login it sends the browser to
   the Rocket.Chat login.
3. **The service checks the token.** With Rocket.Chat itself: is it valid, which
   role does the person have. If Rocket.Chat is down, nothing is returned.
4. **The service reads the rooms.** Memberships, room types, encrypted rooms and
   blocks, read only.
5. **The service asks the index.** OpenSearch searches the messages of the allowed
   rooms, with German word splitting.
6. **The page shows the hits.** Only what the person may see; highlighting, context
   and facets come from the service.
7. **The index stays current.** The indexer reads the change stream of the
   database, reconciles at night and switches the alias on a rebuild.
8. **The agent answers in the stream.** It searches with the same rights and cites
   only delivered messages; direct messages never reach a model.
9. **The administration saves.** Settings in an encrypted store in the service;
   values from environment variables stay locked.

## The only touchpoint in Rocket.Chat

One setting, made with administrator rights: `Custom_Script_Logged_In`. Optionally
the anchor on the home page, so that the search fills the main area. Everything
else runs outside: service, index, agent, administration. Rocket.Chat stays a
standard image.

## What to check after a Rocket.Chat update

The loader knows three places in the client: the navigation bar (magnifier), the
home-page anchor and the administration menu entry. It hides Rocket.Chat's own
search field. The compatibility check queries the places against a running
instance and names what moved — [docs/compatibility.md](compatibility.md) lists
the assumptions and the [upgrade page](upgrade.md) the procedure.

## Installation next to an existing installation

- Service image and Compose example: `rc-search`, the indexer and OpenSearch on
  the internal network, the port only for the reverse proxy, one read-only
  database user including the change stream.
- Reverse-proxy snippets for Apache, nginx, Traefik and Caddy: `/rc-search/` on the
  same origin as Rocket.Chat.
- One setting in Rocket.Chat: `Custom_Script_Logged_In` loads `loader.js`; the home
  page gets the anchor for the main area. The magnifier in the navigation bar,
  hiding the Rocket.Chat search field and the administration entry come from the
  same script.

The guides for [installation](install.md), [configuration](config.md),
[security](security.md), [upgrades](upgrade.md) and [operation](operations.md)
are part of the documentation.

## What the browser never sees

- MongoDB and OpenSearch are reachable only on the internal network, not from the
  browser, not from outside.
- The service listens locally by default; the proxy is the only way in.
- Search terms and person names do not end up in the access log while logging is
  off.
- Hit texts and agent answers are sanitised in the browser; the page forbids
  foreign scripts.
- Opened directly without a login, the search page redirects to the Rocket.Chat
  login; without a frame it lands on the home page.

## Why no Rocket.Chat plugin

- Private apps are reserved for premium workspaces in Rocket.Chat from version 7.0;
  in the Community Edition they stay disabled.
- Apps cannot bring their own page into the admin menu and cannot run their own
  service.
- The way through the official script and an own service needs no licence question
  and no fork.
- The administration entry in the Rocket.Chat admin menu is provided as its own
  step.
