# MyRocketSearch features

As of 7 December 2026. This page lists every feature of the search with its status.

Legend: **done** = merged into `main` and verified on the system · **planned** =
described, not built yet; work starts on an explicit decision.

## Opening and operation

| Feature | Status |
|---|---|
| Magnifier in Rocket.Chat's navigation bar (click, Ctrl+Shift+F or Ctrl+K) opens the search on the home page; the cursor sits in the search field | done |
| Rocket.Chat's own search field and the arrows behind it are hidden | done |
| `/` jumps into the search field (only when no input has focus), `?` opens the shortcut overview; both come from the same source as the help page | done |
| The search fills the main area of the home page; without a click the home cards stay visible; "Back to the home page" brings them back | done |
| Clicking "Home" ends the search; browser "Back" restores it | done |
| No overlay on first open; the overlay remains only as a fallback without a home anchor | done |
| Switching channels no longer leaves an empty frame; the previous state is not redrawn | done |
| The administration entry stays inside Rocket.Chat's admin area; a click opens the administration in the content area of that page (no overlay), with `?mrs=admin` in the address so a reload and a shared link restore it, and the arrow or the browser's "Back" returns to the administration page | done |
| Switching to another entry in the admin menu closes the administration view and hands its page back, leaving no `mrs=admin` behind; while the view stands, the entry is marked as the active one (`aria-current="page"` and the sidebar's own selected style) | done |
| Search state (term, filters, sorting) lives in the browser's history entry, never in the address, while the display keys (`view`, `embed`, `back`) stay in the address: reload, forward and back restore it; an old shared link with `?q=…` opens once and is cleaned | done |
| The session is renewed automatically after a service restart, without a message | done |
| Calling the search page without signing in redirects to the login; without a frame it goes to the home page | done |
| The interface language follows the Rocket.Chat account language, then the setting, falling back to English | done |

## Search and result list

| Feature | Status |
|---|---|
| Search across channels, private groups and direct messages of one's own memberships, with German word decomposition (word parts, whole word, compounds) | done |
| Partial words from three characters automatically (every word, word beginning); `word*` forces it for longer words; fragments from the middle of a word are not found | done |
| Typo tolerance: fuzzy hits rank behind exact ones and count into the total; rooms, people, word beginnings and filters stay exact; configurable (`search.typoTolerance`: AUTO/OFF/1/2) | done |
| Results grouped by day, with initials, name, room, time, markers (thread, attachment, edited), term highlighted, "Open in chat" | done |
| An image in a hit appears as a small preview (120 px high, width from its proportions, rounded, loaded lazily) fetched straight from Rocket.Chat; a file that is not an image, a hit without the file identifier, or an image that does not load keeps the file block as before | done |
| One count line for the whole result: messages and rooms side by side ("12 messages · 2 rooms", "no messages · 3 rooms"), also valid in the agent band | done |
| Highlighting subdued in grey instead of a signal colour | done |
| Sorting newest, relevance, oldest | done |
| Ranking favours rooms the person wrote in recently and their own messages; weight configurable (`search.nearnessWeight`, 0 turns it off), relevance sorting only | done |
| Right column with rooms and people including hit count ("all 20"); collapsible on narrow windows | done |
| "No hits" with suggestions to loosen one filter after another, each with a hit count | done |
| Suggestion menu while typing: words in the index with a count per whole word, rooms with a count, agent row; the "Narrow down" section is a quiet hint line rather than a second row of buttons (the shortcuts still insert) | done |
| The suggestion menu needs content: an empty search field opens no window, not even with the cursor in it; a deliberate choice of the field (click, Tab, `/`) shows "Recently searched", and the list scrolls inside a cap of half the window height, at most 420 px | done |
| Suggestions appear 129 ms after the last character instead of 232 ms | done |
| Further hits load while scrolling; the "Load more hits" button remains only as a fallback | done |
| Result snippets stay readable for compounds (the match is highlighted inside composed words too) | done |
| Context view: neighbouring messages rendered, match marked, limited height | done |
| The display name follows Rocket.Chat's `UI_Use_Real_Name` setting; otherwise the user name appears — in hits, facet, suggestions, chips and agent citations from one decision point | done |
| A direct message is named with the counterpart of the requesting person, resolved per viewer from their own subscriptions (username or display name by `UI_Use_Real_Name`) — in hits, the room facet, the room chip, the room picker and the export; `in:<name>` and `-in:<name>` find a direct room by username or display name (a display name with a space is reached through the picker and the facet chip, and a group conversation carries the list of the others, so it is reached by its facet chip or its id) | done |
| Export hits as CSV, Markdown or JSON: same filters and sorting, at most 5,000 rows with a notice, rights per row, defused against formulas | done |
| Footer with copyright notice and "Index up to date · last message … ago" | done |
| Dark mode with a measured minimum contrast for links, chips and borders | done |

## Filters

| Feature | Status |
|---|---|
| Filters as chips: room, person, time range, with attachment, threads | done |
| Room chip shows the name; a choice puts the identifier into the address | done |
| Time range with presets (today, 7, 30, 365 days) and two date fields | done |
| Time range applies in the browser's time zone, not in UTC; "today" means today's day on site | done |
| Room and person lists load when the chip opens, scroll and load more while scrolling; typing narrows the loaded list and asks the service only when nothing matches locally | done |
| Person filter: suggestions are active real users only (no bot or integration accounts) with the number of shared rooms; plus the authors of the result facet | done |
| Free input in the person filter ("free") also filters inactive accounts | done |
| Search syntax in the field: `in:`, `author:`, `has:attachment`, `after:`, `before:`, quotes for an exact phrase, minus to exclude | done |
| Further operators as in Rocket.Chat itself: `from:me`, `on:<date>` (a single day), `is:pinned`, short forms `@name` and `#room` | done |
| Mentions and links: `mentions:name`, `mentions:me`, `has:link` — from dedicated index fields, not guessed from the text | done |
| Negated filters `-in:`/`-room:`, `-autor:`/`-from:`, `-mentions:`, `-hat:`, `-is:`; `dateiname:`/`filename:`; aliases `room:`=`in:`, `user:`/`u:`=`autor:`, `sort:`/`sortierung:`=`order:`, `has:thread`=`is:thread`, `is:mention`=`mentions:me`; `is:edited`; month/year/relative date bounds (`nach:2026-11`, `vor:2026`, `nach:gestern`) | done | <!-- lang-de -->
| `author:`/`from:` finds the intended person even when the user name contains a dot; a test proves the dot is not a wildcard | done |
| Full filter check with mouse and keyboard against the interface | done |

## Agent

| Feature | Status |
|---|---|
| Question line above the hits; the answer streams in with citation numbers | done |
| Panel in the main area: height draggable, "New conversation", "Collapse", stop | done |
| A citation number carries its source as a popup (room, person, time); a click jumps to the hit and highlights it | done |
| No standing source list any more; a toggle when needed | done |
| One quiet header line above the conversation names the basis ("Basis: 25 hits from the search") instead of attaching the sentence to every question | done |
| Code strings such as `<?php` or `</script>` are found with their punctuation instead of as the bare word — in messages and in the extracted content of attachments | done |
| File type in the search field: `filetype:pdf` / `dateityp:pdf,docx`, `has:bild` / `hat:bild`, `has:video` / `hat:video` | done |
| Citations stay unambiguous: numbers [n] are valid only in the run that issued them; in the history they are replaced by room, person and time, and questions about the conversation are answered from the history | done |
| The agent receives the whole conversation history; only the profile's context window limits it — if the history does not fit, the oldest turns are dropped and the answer says so | done |
| An empty provider answer is retried once ("Answer in text form now"); if it stays empty, the message names round count, finish reason and model instead of misleading advice | done |
| An answer the provider cut off at the output limit (no text, `finish_reason: length` or `max_tokens`) is retried once with double the limit, capped by the context window; if it stays empty, the message names the limit used and the tokens the provider reports, including the thinking part, and points at the boundary that actually applied; an answer that arrives cut off is marked as such in the run that produced it instead of passing as complete | done |
| Read-only tools only (search, context, thread, room list), only one's own readable rooms; direct messages only when the administration releases them for the agent (`agent.roomTypes`) | done |
| The agent uses the same filters as the search — `in:`, `autor:`, `mentions:`, `hat:`, `nach:`/`vor:`/`on:` (with `heute`/`gestern`), `is:pinned`, `is:edited`, `dateiname:`, `filetype:`, order — and can search without a term when a filter is set; it receives rooms whose topic or description matches (name, snippet, identifier) and can filter by that identifier. Room rows are no evidence for message content | done | <!-- lang-de -->
| The agent receives the visible hits of the search as context, each checked against one's own rooms | done |
| Provider local or external, marked in the panel; a warning for an external provider | done |
| Hint line: answers can be wrong, check the sources | done |
| Time limit 3 minutes and output limit 8192 as sensible values for models that think first | done |

## Saved searches

| Feature | Status |
|---|---|
| "Saved searches" block in the right column: term, filters, time, marker for agent history | done |
| A search lands in the list only through "Save search"; an agent run attaches its history to its entry by itself | done |
| An entry without a term is named by the first words of its agent question; "Without search term" only without both | done |
| A click restores the state of that moment (address and history); "Refresh search" reloads the hits | done |
| The last 20 per person; deleting an entry, "Delete history" | done |
| From five entries on, the list scrolls inside the block | done |
| Counter "new since your last look" per saved search; it covers the five most recently changed entries, older ones show no dot | done |

## Administration

| Feature | Status |
|---|---|
| Administration area in the style of the search page, access for the administrator role only, otherwise a notice | done |
| Six sections (General, Index, Search, Filters, Agent, Privacy) with 60 settings — 44 editable, 16 shown read-only as the infrastructure connection; plus the status card and the setup check | done |
| Every setting in plain text: effect, when a change applies, typical values, side effects; enumerations as labelled choices | done |
| Provider profiles: create, change, test the connection, set as default, delete; "Remove key"; context window | done |
| Operations: status, reindex with progress, hint about metrics | done |
| Entry "MyRocketSearch – open administration" in Rocket.Chat's admin menu (sidebar under `/admin/…`), administrators only | done |
| `agent.systemPrompt` as a wide multi-line text field | done |
| Infrastructure connection shown read-only as a table (MongoDB, OpenSearch, port, roles); changes only through Compose | done |
| Status card "Connection to Rocket.Chat" with doctor items and "Check again" | done |

## Rights and security

| Feature | Status |
|---|---|
| Every request with a login token; verified at Rocket.Chat; rooms from the memberships; 401 without a token; 503 when Rocket.Chat is down | done |
| A short-lived session token of the search service's own instead of the Rocket.Chat token on every call | done |
| Login limit before authentication (120 per token and minute, 600 per connection), address behind the proxy respected (`server.trustProxy`) | done |
| Rate limit per person for search, suggestions and agent — from one shared implementation, no copy per route | done |
| Block list between people (Rocket.Chat's block list) applied to hits, facets, suggestions, context and agent | done |
| Content security policy on page and loader; output sanitised in the browser (hit snippet, agent answer) | done |
| The service listens on the loopback address by default; database and index only on the internal network; a read-only database user | done |
| Access log without search term and person names while logging is off | done |
| Secrets encrypted (AES-256-GCM), masked in the administration; credentials in the provider address are rejected | done |
| Metrics endpoint only with an admin session or token (at least 32 characters), otherwise 404 | done |
| Provider text (finish reason) passes an allow list before it appears in a message to humans | done |

## Index and operations

| Feature | Status |
|---|---|
| Indexing via the database change stream, a nightly reconciliation, a reindex through alias switching | done |
| Attachments (title, description, file name) in the index; excluded rooms; selectable room types | done |
| Content of uploaded files searchable: PDF with a text layer, office documents, scanned PDFs and images via OCR; extraction in its own container (Xberg, image 1.3.2, 512 MB, no port), language from the Rocket.Chat setting, 20 MB limit, catch-up command `extract` | done |
| Room topic and description in the index; the search finds rooms through them and returns them as separate room rows in the response (proven by tests) | done |
| Show room rows from topic and description in the result list (name, snippet, "Open channel") | done |
| The room rows stay capped at five, but the response also carries the number of all matching rooms, so the count line can say "5 of 12 rooms" | done |
| Mentions (`mention_usernames`, `mention_ids`) and a link marker (`has_link`) as index fields — additive, no analyzers | done |
| The identifier of the uploaded file (`file_id`) as an index field, taken from the message — additive; an older index needs a reindex, and the indexer asks for it | done |
| Member cache for the person suggestions (p95 35 ms with 5,000 users) | done |
| Prometheus metrics (protected) | done |
| Tested against Rocket.Chat 8.9 and 9.1; compatibility check as a script and doctor item | done |
| Test indices clean themselves up: a script removes `rcsearch-it-*` older than an hour, tests register their index name before creating it | done |
| The stock test checks a dedicated test user without system rooms instead of the administration (Rocket.Chat otherwise creates direct-message rooms for administrators) | done |
| Local state checkable: a script compares service age, bundle and proxy and gives a verdict per line; a restart script keeps the existing secret | done |

## Installation and delivery

| Feature | Status |
|---|---|
| Container image (not root, healthcheck), compose example next to an existing installation, reverse proxy snippets for Apache, nginx, Traefik, Caddy | done |
| Guides for installation, configuration, security, upgrading, operations, compatibility (English), generated configuration reference | done |
| Fresh test: a complete installation from the delivered files, checked for login, search, filters, change stream | done |
| Licence AGPL-3.0, copyright notice, SPDX header check, CI file | done |
| `mrs-setup` (sets the three Rocket.Chat settings, saves their previous values), `mrs-doctor` (checks the connection), setup service in the compose example | done |
| Documentation in English only (`docs/`); the interface is bilingual (German and English) through `web/i18n/` | done |
| Internal working material (board, loop reports, test system, plan) stays out of the image and the release; the published repository holds project content only | done |
| Architecture and installation pages as Markdown with Mermaid diagrams (English) | in progress |
| Prepare the rollout to the production instance (compose, proxy, order, way back, backup, monitoring) — **do not roll out** | planned |

## Development and quality

| Feature | Status |
|---|---|
| 1,892 unit tests (124 files) and 62 native checks, all green (as of 4 December 2026) | done |
| 215 browser tests green: 206 in the full run, 9 from `person-filter.spec.ts` additionally against the work database `rocketchat_k018` (they create accounts and skip themselves otherwise) | done |
| Browser runs serialise through a lock and restore the instance's delivery state before and after each run | done |
| Browser runs build their bundle into a directory of their own; `web/dist` stays with the running service | done |
