<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Security

What MyRocketSearch protects, what it does not, and what operators have to do.

## Access to messages

Every search request carries the Rocket.Chat session (`X-User-Id`,
`X-Auth-Token`). The service validates it against `GET /api/v1/me` (cached for
`auth.cacheSeconds`, default 60 s) and derives the allowed rooms from
`rocketchat_subscription`. The index filter is always `rid ∈ allowed rooms`;
room IDs coming from the browser are only used as an intersection, never taken
over. If Rocket.Chat is down the service answers 503 instead of opening up
(fail-closed).

**Blocks between people** are respected (`search.respectBlocklist`, on by
default). Rocket.Chat 8.9 keeps them in `rocketchat_subscription`: in a direct
conversation the blocker's subscription carries `blocker: true`, the blocked
person's carries `blocked: true`. The service reads from that whom the requesting
person has blocked and excludes their messages through `u_id` — in hits,
suggestions, facets, context and agent tools, without rebuilding the index. The
source of the field names is the model of version 8.9 (`@rocketchat/models`,
`Subscriptions.setBlockedByRoomId`: `blocked` on the blocked person's row,
`blocker` on the blocker's), read in the running image; the test data contains no
block, so the proof runs on synthetic rows. If collection or fields no longer
match in a future version, the block list would stay empty without anyone
noticing.

Limits: a block works in the direction it was pronounced in (whoever is blocked
still sees the other person); it applies to all messages of the blocked person,
also in shared rooms; it hangs on the subscription row of the direct
conversation, so whoever deletes that conversation deletes the block with it; the
room selection still names the blocked person's direct conversation by name (no
content leak); and the block takes effect only after `auth.cacheSeconds` (default
60 s). For the same reason the switch `search.respectBlocklist` works within that
period. Other Rocket.Chat rules are still not modelled; membership, room type,
"not encrypted" and the block list remain the standard.

## Session token

The loader reads the session from the Rocket.Chat page's `localStorage`
(`Meteor.userId`, `Meteor.loginToken`) and exchanges it **once** for its own,
short-lived session token of the search service (`POST …/api/session`).
After that every request carries this token; the Rocket.Chat token
stays behind for the exchange and the renewal. The own token lives in the
`sessionStorage` (this origin only, this tab only), the service keeps only its
SHA-256 digest in process memory.

What that changes and what it does not:

- The Rocket.Chat token is still readable by any script on the same page (the
  loader must read it) — it just no longer travels with every request. If the
  exchange fails, the loader keeps working with it, so the search does not fail
  because of an exchange.
- The own token is valid for `auth.sessionSeconds` (default 900 s) and carries
  the context that applied when it was issued (roles, room memberships). A
  **revocation of rights therefore takes effect up to this period** instead of
  after `auth.cacheSeconds` (60 s) as before. Whoever wants or needs a shorter
  binding lowers `auth.sessionSeconds`: the loader renews after **half** the
  lifetime, so a shorter period works immediately and without another setting.
  Below 60 s it gets tight, because the loader renews 30 s before expiry; 120 s
  to 900 s is sensible.
- A restart of the service invalidates all tokens; the loader renews them in the
  background (after half the lifetime) and pushes them to the frame, so an open
  search page does not stay "not signed in" until reload. The window in between
  is at most half the lifetime. Several instances behind a load balancer do not
  share tokens.
- If the person signs out of Rocket.Chat or switches the account in the same
  tab, the own token is worthless: the loader notices the missing or different
  `Meteor.userId` and invalidates it at the service (`DELETE …/api/session`).

Two rules for operation follow:

- `Custom_Script_Logged_In` runs with every logged-in session. Setup puts the
  loader call in front of a script that is already there (only a directive
  prologue such as `"use strict";` keeps its place) and changes nothing else in
  it; whatever else stands in the field runs with the same rights, so review it
  like code.
- The administration area is bound to a Rocket.Chat role
  (`RCSEARCH_ADMIN_ROLES`, default `admin`); it is not a second login.

## Direct call of the results page

The results page can be opened and shared under its full address. It therefore
decides **before the first render** whether a call without a parent frame belongs
here; nothing is drawn from the page before that.

- Without `Meteor.userId` and `Meteor.loginToken` in the `localStorage` — or when
  the service rejects them with `GET …/api/client/session` — the page redirects to
  `/home`, with the filters carried in the tab (2.0.0). Rocket.Chat shows the login
  there; after logging in the loader opens the search with the same state.
- Without a parent frame it also redirects there with `embed=home` and
  `embed=overlay`: those values describe the frame that only the loader sets.
  `embed=standalone` and the standalone page stay allowed.
- **Inside a parent frame it does not redirect.** There the login belongs to
  Rocket.Chat, a redirect would load the client page into the search frame; a
  rejected login appears as the search's error bar. That is also the operation
  with its own host name (`server.frameAncestors`): the `localStorage` of that
  origin holds no login at all, it arrives only as a message from the loader.

`/api/client/session` answers `{ok, userId}` and checks the headers (`X-User-Id`,
`X-Auth-Token`) through the same login check as every other route — it accepts
the loader's own session token and Rocket.Chat's. The endpoint delivers no
content, no roles and no rooms; it only serves the decision "show or redirect".
If the service does not answer at all (network error, 5xx) or throttles the
request (429), the page shows a short message instead of the search mask —
otherwise even a restart would send every logged-in person to the login. The
check runs behind the login cache (`auth.cacheSeconds`); normally it costs no
request to Rocket.Chat and warms the context for the first search.

The redirected state then rides in the history entry of the Rocket.Chat page, not
in its address (2.0.0). Until 1.1.1 it stood in the address (`/home?q=…`) and was
therefore written into the access logs of Rocket.Chat and of the reverse proxy,
where the rule for `privacy.logQueries` does not reach. An old link with `?q=…`
is still opened once and its address is cleaned in the same beat.

### Where the search state lives in the browser

No search term stands in an address (2.0.0). The state lives in three places, all
of them client-side:

- **`history.state` of the current history entry** (property `rcsSearch`). The
  browser keeps it per entry; it survives reload, forward and back, and no request
  ever carries it. The entry of the Rocket.Chat page and the entry of the frame
  each hold their own copy. Two limits belong to the operator's picture: a logout
  in the tab does not clear the entry, so a step back in the same tab shows the
  term again; and the state is same-origin with Rocket.Chat, whose client can read
  it — it could read the address before as well. Whoever shares a browser profile
  closes the tab, the same rule that applies to the recent searches.
- **`sessionStorage` `rcs:last`** — the tab-local copy that bridges the moment in
  which Rocket.Chat's client overwrites the history entry while booting. It is
  bound to the person who made the search: a copy that belongs to another person
  is not read, so a logout plus a login in the same tab does not pass the term on.
  It is removed as soon as the search ends over the home click; a step back leaves
  it standing until the next search, like the entry it mirrors.
- **`sessionStorage` `rcsHandoffSearch`** — carries the state across a document
  change (the redirect to the start page, the switch to the standalone page);
  read once and removed.

`sessionStorage` is per tab and per origin, so a second tab starts clean.

## Bind address and network

The service listens on all interfaces inside a container, otherwise the host port
cannot reach it. Two things bound it: the published port is bound to
`127.0.0.1` (`127.0.0.1:<RCSEARCH_HOST_PORT>:8080`), and the reverse proxy sits in
front.
`RCSEARCH_HOST` is the setting intended for this; this release does not
read it yet and listens on all interfaces anyway. Run without a container and
restrict the access at the network level (firewall or a private interface).

`/rc-search/metrics` is **not** readable without authentication. The
service requires one of two proofs: an administrator session or the access token
from `metrics.token` (encrypted at rest, or `RCSEARCH_METRICS_TOKEN`), presented as
`Authorization: Bearer <token>`. Without proof the path answers 404 and no figures
at all — not 401 or 403, and with the same body as an unknown route, so the answer
does not reveal that the endpoint exists. A `?token=` in the URL is not accepted:
the value then sits in the access log, in the reverse proxy's log and in the
browser history. The token needs at least 32 characters; guessing is not throttled,
because counting starts only after a successful proof.

`/rc-search/healthz` is public on purpose and also names the running
release in the field `version`. Anyone who reaches the path can map the
deployment to a release and its known issues. That is the price of checking an
update from outside without the image; limit `healthz` to the internal network
at the proxy if that trade-off is not wanted.

The service counts per address and per proof (token or person), 60 fetches per
minute: without proof the answer is always 404, never 429, and no budget is spent;
two scrapers or an administrator do not lock each other out. Without
`server.trustProxy` set, the address behind a proxy is the same for everyone — then
only the proof separates callers. The response carries `cache-control: no-store`,
the rejected one too: otherwise a cache in front could store a 404 and block the
authorised fetch.

The path does not belong on the internet; the snippets in `deploy/proxy/` refuse
`/rc-search/metrics` before the general `/rc-search/` rule applies (404 on nginx
and Caddy, 403 on Apache and Traefik). Prometheus fetches the figures directly
from the service on the internal network (`http://rc-search:8080` in the compose
network) and carries the token there. If you need the detour through the proxy,
restrict it to the monitoring server's address; a whole network (say
`10.0.0.0/8`) is too wide: with a cloud load balancer, a second proxy or a VPN in
front, every request arrives from that network and the exception matches
everyone.

## MongoDB

The service gets its own account with the `read` role on Rocket.Chat's database
and nothing else (`deploy/scripts/create-reader-user.sh`,
`deploy/scripts/verify-reader-user.js`). The verification proves three things:
reading works, writing is refused with an authorization error, and a database
change stream can be opened.

The service never writes to Rocket.Chat's database. The verification script
`verify-reader-user.js` attempts exactly one write to prove that; it must fail
with code 13. If it succeeds the account is too powerful, and the single probe
document in `mrs_verify_write_probe` is deleted by an administrative account.
MongoDB should still stay in an internal network: the `read` role covers all messages, including those a
requesting person may not see — filtering happens inside the search service.

The setup is the one writer, and only of three settings: `init` (and
`rcsearch setup` with `RCSEARCH_SETUP_MONGO_URL`) writes
`Custom_Script_Logged_In`, `Layout_Home_Body` and
`Layout_Home_Custom_Block_Visible` in `rocketchat_settings` with the MongoDB
administrator the operator names for that run. The connection string is kept
nowhere and appears in no message. Then `init` restarts the Rocket.Chat container
through the Docker socket — the only write it makes there; discovery itself only
reads. No Rocket.Chat account, password or personal access token is involved.

## OpenSearch

The production example enables the security plugin but runs the REST layer
without TLS, because the service authenticates with basic auth and has no CA of
its own. Authentication then protects against other processes in the network, not
against eavesdropping. Three ways to tighten it:

1. **Dedicated account instead of `admin`:** a user allowed to write `rcsearch-*`
   and read cluster health (`PUT _plugins/_security/api/internalusers`,
   `PUT _plugins/_security/api/roles`), then change `RCSEARCH_OPENSEARCH_USER`
   and `-PASSWORD`.
2. **TLS on the REST layer:** a certificate with the container name as subject
   alternative name, the CA mounted into the service and `NODE_EXTRA_CA_CERTS`
   pointing at it — the client verifies certificates like any Node request.
3. **Separate network:** OpenSearch inside the compose network only, no published
   port.

The index holds the full message text. Anyone with OpenSearch access has access
to every message.

## Provider keys and secrets

Agent provider credentials are stored encrypted in `data.sqlite` (AES-256-GCM,
per-secret key derived with scrypt from `RCSEARCH_SECRET_KEY`). The UI only shows
"set"; no key is part of the delivered JavaScript. Keep the key separate from a
copy of that file. `.env` belongs to mode `600` and never into version control.

`600` protects the file, not the running containers: Compose passes the values
through as environment, so `docker inspect <container>` (`Config.Env`) and
`docker exec <container> env` show the MongoDB password, the service key and the
OpenSearch admin password. Anyone with access to the Docker socket is
root-equivalent anyway, so the file mode is not secrecy against that group. An
exit is to hand the values to the service as files instead of environment
variables; this release still reads them from the environment.

## Limits of the agent

The agent is an add-on and off by default (`agent.enabled`). When enabled:

- Tools are read-only (`search_messages`, `get_context`, `get_thread`,
  `list_rooms`); it cannot post or fetch links.
- Direct messages are not sent to a model by default (`agent.roomTypes` = `c,p`).
- Message content enters the context as labelled, untrusted data. Prompt
  injection is made harder, not impossible: an answer can be wrong. Citations
  `[n]` are checked server-side against the messages delivered in that run;
  invented citations are removed.
- Requests per person and day are limited (`agent.requestsPerDay`, default 50)
  and only one request per person runs at a time.
- Providers marked "external" receive message content outside your
  infrastructure; the UI warns about it (`privacy.warnExternal`).

## Logging and privacy

Search terms are not logged by default (`privacy.logQueries=false`). What the
service does log are requests in the service log, which Docker keeps per container;
both compose templates bound it to 10 files of 10 MB (about two weeks at the
measured rate) — see [operations.md](operations.md#retention-of-the-service-logs).
There is no separate audit log, and 2.0.0 removed the setting
`privacy.auditRetentionDays` that suggested one: it was never read by any consumer.

**Known limitation:** the access log contains the display
names of hit authors even when query logging is switched off. Keep the log
readable inside the internal network only.

## Rate limiting

- Suggestions: limited per person and window; beyond the limit the service
  answers 429 with a readable message.
- Agent: `agent.requestsPerDay` per person and day. The size of a request is the
  second cost lever: the conversation history the page sends along is the whole
  open chat, bounded only by the profile's `contextWindow` and the 8 MB request
  body. Per run and person, up to (`contextWindow` − `maxTokens` − 10 %, with
  `maxTokens` counted at most half the window) tokens of input can therefore
  leave the service; with a large context window that is
  far more than the number of requests alone suggests. An operator who wants to
  cap cost sets `contextWindow` and `maxTokens` at the profile — they are the
  only brake, there is no separate token budget. A run whose
  answer died at the output limit repeats the request once with at most double
  the limit (bounded by the context window), so one request can carry up to
  twice the output tokens; the daily counter still counts it as one request.
- Search: 120 requests per person and minute; the 121st answers 429 with a
  readable message.
- Export: six per person and minute on its own counter, and every export also
  counts as one search on the counter above — not as one per row. The
  own counter bounds the work, not the requests: one export fetches up to ten
  pages of 500 hits with full message text, so the search counter alone would
  have turned it into a tenfold amplifier.
- Rejected logins: 120 per minute, counted per connection **and** presented
  token. The counter applies on all signed-in endpoints (search, suggestions,
  status, context, rooms, agent, administration, the login check of the home
  path and the display configuration, which checks a supplied session
  voluntarily) and takes effect before the check at Rocket.Chat.

  Why these three parts belong together: the connection alone would be one
  bucket for everyone behind a proxy or NAT (a stranger switches the
  installation off); the identifier would be open to everyone (it appears in
  hits and subscriptions) and would allow blocking a person on purpose; the
  token is known only to whoever holds it. A valid, already checked session is
  never rejected — the counter sits behind the login cache, the limit only hits
  new logins.

  On top of that there is a second, wider counter per connection (600 per
  minute) for all requests that have to sign in anew. Without it the way named
  by the card would stay open: a client that changes the token on every request
  would get a fresh entry per request. Measured, the switching therefore ends
  after 600 attempts per minute and connection.

  The price, stated plainly: whoever shares a common address can block new
  logins behind that address for a minute. With `auth.cacheSeconds = 0` (check
  on every request) the limit also applies to valid tokens; the default 60 s
  leaves checked sessions free. An already checked session is not affected
  because both counters sit behind the login cache. Note in particular: if the
  service runs behind a proxy **without** a configured `server.trustProxy`,
  `request.ip` is the proxy address for everyone — then this counter hits the
  whole installation. Whoever runs the service behind a proxy therefore enters
  it.
- Person suggestions are limited per person (600 per minute); the member set of
  the user's own rooms is cached per person (`search.userCacheSeconds`, default
  60 s, at most 3600). The cache is keyed to the fingerprint of the allowed
  rooms, so a revoked right takes effect immediately; a membership someone leaves
  stays visible to co-members until the window expires. The block list is still
  checked per request.
- Loader endpoints are limited per connection: 10 anchor reports and 3000
  configuration reads per minute. A failing configuration read is not an error
  for the user — the loader falls back to its defaults.

## Export of hits

`POST /api/search/export` returns the current hit list as a file. `format` is
`csv` (default), `md` or `json`; `language` (`de` or `en`, default `en`) sets the
column headers, the note and the file name (`hits-…` or `treffer-…`). All other parameters are the filters of <!-- lang-de -->
`POST /api/search`; `cursor` and `size` are rejected with 400 — they belong to
paging on screen, and accepting them silently would deliver a different file than
the one asked for.

- **The parameters travel in the body.** Since 2.0.0 the six endpoints the
  search page uses read a JSON body over POST instead of the query string:
  `/api/search`, `/api/search/suggest`, `/api/search/export`,
  `/api/context/:messageId`, `/api/rooms` and `/api/users/suggest`. A `GET` on one
  of those paths answers 405. Reason: a search term in an address is written into
  the access log of every web server on the way (the DSFA review measured it on the
  production proxy), and the consent behind this service promises no content
  logs. **One endpoint is still unconverted:** `GET /api/header/rooms?q=…` (the
  room hit counter behind the header field) reads its term from the address. No
  page of this release calls it, so no browser request carries a term today; a
  client that uses it does, and a header search built on it would put the term
  back into a browser address.

- **Same access control, per row.** The query carries the allowed rooms and the
  block list. On top of that every row is checked again before it is written: a
  document from a room outside the allowed set, or from a blocked person, is
  dropped instead of written. A file is harder to recall than a list.
- **Limit.** At most 5,000 rows per file, fetched in pages of 500 with
  `search_after`. Beyond the limit the file ends at 5,000 and says so inside the
  file (a comment line in CSV, a paragraph in Markdown, a `truncated` flag in
  JSON) and in the `x-export-total` / `x-export-limit` headers. Nothing is cut
  silently, and the full hit set is never held in memory.
- **Rate limit.** Six exports per person and minute on their own counter, and one
  export counts as one search on the search counter — not as one per row. The own
  counter bounds the index work: one export is up to ten page fetches of 500
  documents each, and a hard cap of 20 fetches ends a run whose rows are all
  dropped by the per-row check.
- **CSV injection.** Every cell is quoted (RFC 4180, inner quotes doubled). A cell
  that begins like a formula gets a leading apostrophe: `=`, `+`, `-`, `@` (also
  behind whitespace), tab, carriage return, line feed. A spreadsheet then shows
  `=cmd|' /C calc'!A0` as text instead of running it. The file starts with a byte
  order mark so that UTF-8 umlauts survive in Excel.
- **Markdown.** Cells are escaped like the hit snippet (HTML entities), plus `|`,
  line breaks and square brackets. Without the brackets, reference and image
  syntax cannot form, and a file meant to be passed on would otherwise carry a
  clickable link with freely chosen label text.
- **Links are relative.** The link column carries `/channel/<room>?msg=<id>`, the
  same shape as the permalink in the page. The service does not know the
  installation's `Site_Url` and does not trust the `Host` header of a request, so
  it does not build an absolute address; the installation supplies its own when
  the file is opened.
- **No caching.** The response carries `Cache-Control: no-store`: it is a snapshot
  of hits the person may see at that moment.

## Saved searches

`GET /api/saved`, `GET /api/saved/:id`, `POST /api/saved`, `POST /api/saved/:id/seen`,
`DELETE /api/saved`, `DELETE /api/saved/:id` and `DELETE /api/saved/:id/agent` store a
person's search state and — only when the person clicks **Save search** — the history
of the agent answer that stands on screen. Limits:

- **Own entries only.** Every entry carries the person who created it, and every
  query filters on `userId`. A foreign entry cannot be found: deleting it
  answers 404 without revealing that it exists.
- **Login required.** Without a valid login all seven routes answer 401. No role
  decides here: whoever may search may save their searches.
- **Rate limit as for search.** 120 writes and 120 reads per person and minute,
  one bucket per operation. Counted per person, not per connection, with
  `server.trustProxy` respected.
- **"What is new" counter.** `GET /api/saved` counts the hits since the
  sighting timestamp (`lastSeen`) for at most five entries, bundled into one
  multi-search. Counting runs with the requesting person's rights — allowed rooms
  and the block list sit in every query. A loss of rights therefore lowers the
  number by itself; nothing is caught up and nothing is stored. The result is kept
  in memory for one minute per person, keyed by `lastSeen` and the rights. If the
  index fails, the list stands without numbers rather than without entries.
  `POST /api/saved/:id/seen` sets `lastSeen` to now.
- **The run alone writes nothing.** A finished agent run is held in memory, one
  slot per person, keyed by the search it was asked in, replaced by the next run,
  dropped after one hour and never written to disk. The click on **Save search**
  sends `agent: true` — one bit, no content — and the service moves that slot into
  the store, consuming it. A run whose answer names no source is not kept at all:
  its text could never be checked again.
- **What is stored:** the search state (term, rooms, people, period,
  attachment, threads, sort order) and — when a history exists — question,
  answer text and sources (id, room, person, time). The answer text is content:
  it may quote messages the person is allowed to read, and now sits a second
  time in the service's store.
- **Limit and retention:** at most 20 entries per person, the oldest falls out.
  A history keeps for `saved.agentRetentionDays` (default 30, `0` keeps it until
  the person deletes it), counted from the click. Past the period the service
  delivers neither the answer nor its question, and the sweep removes the text
  from the table; the saved search stays.
- **Every open re-checks the sources.** `GET /api/saved/:id` looks up each cited
  message with the reader's current rights (allowed rooms, block list). If any
  source is gone or no longer readable, the answer text is withheld — the entry
  shows the question and a notice, plus only the readable sources; which one
  vanished is not revealed. Answers stored before this behaviour fall under the
  same rule, which is why an old history without a source now opens without text.
- **Deletion reaches the file.** People delete every entry and every history
  themselves; a history never outlives its search. The store runs with
  `secure_delete` and truncates its write-ahead log after a sweep and after a
  delete, so a removed answer does not survive in free pages or in the log.
- **Location:** table `saved` in the same SQLite file as settings and runtime
  state (`RCSEARCH_DATA_DIR`). A backup of that file therefore also contains
  saved searches including answer texts; the section on logging and privacy
  applies accordingly.
- **No caching:** the list is personal and answers with `cache-control: no-store`.
- **A restart drops the slot.** The answer on screen cannot be moved into the
  store after the service restarted between the run and the click; the click then
  saves the search alone.
- **One API process.** The slot lives in the memory of the process that served the
  run. The shipped topology runs a single `api` container; more than one would
  make the click a matter of luck.

## Address behind the reverse proxy (trustProxy)

`request.ip` is the address to which the service attaches its per-connection
limits (anchor report, configuration reads, rejected logins). Behind the reverse
proxy that is the proxy's address without further configuration: a per-person
limit becomes a shared bucket, and one person can stall the message for everyone.

Hence `server.trustProxy` (`RCSEARCH_TRUST_PROXY`, default off): a list of **own**
proxies, not a switch. Allowed are `loopback`, `linklocal`, `uniquelocal` and
addresses or networks (`127.0.0.1`, `10.0.0.0/8`), comma-separated. A "trust
everyone" switch would be wrong: the service would then read the leftmost
`X-Forwarded-For` entry, which the client itself may have set — every request
would get a fresh bucket and no limit would apply any more. With the list the
service reads the address the proxy entered or appended.

The setting takes effect at start, like address and port. Without a proxy it stays
empty; then the connection address applies, and a claimed header is ignored.

## Content-Security-Policy (L2)

The results page and the loader are delivered with the same policy:

```
default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline';
img-src 'self'; font-src 'self'; connect-src 'self'; object-src 'none';
base-uri 'self'; form-action 'self'; frame-ancestors 'self'
```

**Resources of the built page.** `web/dist/app/index.html` references exactly two
files (`assets/index-*.js`, `assets/index-*.css`), both under its own origin.
There is no inline script. The bundle contains no external address except a link
to the repository (navigation, not a resource) and the XML namespaces of
SVG/MathML. `'self'` therefore suffices for script, style, image, font and
connections.

**Why `style-src` needs `'unsafe-inline'`.** Preact sets state as a `style`
attribute (avatar colour, order of the filter fields, bar width of the facets).
Hashes and nonces do not cover attributes; without `'unsafe-inline'` for styles
the page would be visibly broken. The permission applies to styles only — scripts
stay limited to `'self'`, `object-src 'none'` and `base-uri 'self'` prevent
embedding and base-URL tricks.

**Embedding.** `frame-ancestors 'self'` carries the modes `home` and `overlay`
(frames of the same origin) and `standalone`. Whoever runs the service under its
own host name that is framed by the Rocket.Chat page enters that origin in
`server.frameAncestors` (`RCSEARCH_FRAME_ANCESTORS`, comma-separated). The policy
is built at start, like address and port: a change of the setting takes effect
after a restart.

Only what a browser reads as an origin is accepted: `http` or `https`, a name of
labelled parts (letter, digit, hyphen, underscore), IPv4 or an IPv6 literal,
optionally a port above 0. Spaces, semicolons, apostrophes, paths, credentials,
wildcards and addresses such as `.example.org` or `example..org` are rejected —
otherwise a value in the header would become another directive, or the operator
would believe in a permission the browser does not apply. At most 63 characters
per part, at most 253 characters per name, at most ten origins.

On a script response (loader) the browser does not evaluate the policy; it stands
there so that both delivered artefacts carry the same headers. For the loader the
policy of the Rocket.Chat page is authoritative.

## Person suggestions

`POST /api/users/suggest` (body: `q`, `limit`) names, per hit, the username, display name and
the number of rooms in which the searching person and the named person are both
members. Limits:

- Only rooms from the searching person's `allowedRoomIds` in which the named
  person is likewise a member are counted — the same set every search filters
  against. The number is therefore not a means of finding out about foreign
  rooms.
- Inactive accounts, accounts with the role `bot` and accounts of type `app` do
  not appear; blocked people drop out. That is intended: the filter
  should show people whose messages one sees.
- Search term as a partial word, case-insensitive; the expression is escaped and
  at most 100 characters long. Limit 600 queries per person and minute (its own
  bucket, like the term suggestions).
- **Without a search term.** The endpoint then names the members of the
  allowed rooms, ordered by shared rooms and then by username, 50 per page. `limit` (1 to 50) and `offset` (0 to 10000) page the
  list and the answer carries `next` for the following page. The permission
  boundary is the same one; what changes is that the set no longer needs a
  guessed name fragment to be seen — it is the set of people the searching
  person shares rooms with, at most 600 queries per person and minute.
- Successful responses carry `cache-control: no-store` (the response is
  person-related); rejected requests (400, 429) arise before this header is set.
- **Login like the other routes.** Since 03.12.2026 the route accepts the
  same own session token (`rcs1.…`) as search, rooms, client and administration;
  before that it answered 401 to it and the suggestion list stayed empty in every
  frame. The same compromise window therefore applies here as on the other
  routes: roles, `allowedRoomIds` and the block list come from the context stored
  when the token was issued and are used until `auth.sessionSeconds` (default
  900 s) — whoever is removed from a room or blocks someone keeps seeing the
  affected person as a suggestion for up to about 15 minutes (name, username,
  number of shared rooms; no content). The same deadline is already stated for
  search and rooms in "Sessions and login" above; the choice is deliberate: the
  alternative would be a login check against Rocket.Chat per keystroke.

**Interaction with `search.includePublicRooms`:** if the setting is on,
`allowedRoomIds` contains all public channels, and the suggestions then in effect
cover all active people of the installation. That is a consequence of the
setting, not of the endpoint — whoever switches it on makes public rooms the
common base set.

**Known limits:**
- Display names with a comma cannot be set as a free filter; the address
  separates author values at the comma (`web/app/state.ts`, marker `~` for the
  free input).
- The shared throttle (`src/http/limiter.ts`) rejects new keys when the table is
  full instead of evicting running counters (fail closed). That is reachable only
  with more than 10,000 different people per minute and route; newcomers then get
  429 for up to a minute. Unreachable for this installation, a deliberate
  residual risk for very large stores.
- The people query caches the membership set of one's own rooms per person
  (`search.userCacheSeconds`, default 60 s, at most 3600): the aggregation runs
  only when the entry is missing. A revocation of rights takes effect immediately
  because the entry hangs on the fingerprint of the allowed rooms; whoever leaves
  an allowed room stays visible as a suggestion to co-members until the period
  expires. The block list is still checked per request. Measured p95 72.5 ms
  without and 45.3 ms with the cache at 5000 users.
- **Without a search term.** The cache entry also holds the member rows of that
  list and applies for the same period: an account deactivated or renamed within
  that window stays in the list under its old name until the entry expires.
  The block list continues to apply per request.

## Errors to the outside

An unhandled error answers with 500 and a fixed text ("The request failed.");
driver, path and address internals go to the log only. Rejected input (4xx)
carries the route's message, which comes from our own code.

## Reporting a vulnerability

Please do not open a public ticket. Contact the copyright holder (Papoo Software
& Media GmbH, see `NOTICE`).
