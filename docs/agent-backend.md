# Agent search: interfaces for the interface

This file describes the backend only; the view is not part of it.

All paths are relative to `basePath` (default `/rc-search`).

## 1. Settings

| Key | Environment | Default | Meaning |
|---|---|---|---|
| `agent.enabled` | `RCSEARCH_AGENT_ENABLED` | `false` | offer agent search at all |
| `agent.allowedRoles` | `RCSEARCH_AGENT_ALLOWED_ROLES` | `user` | roles allowed to use the agent |
| `agent.roomTypes` | `RCSEARCH_AGENT_ROOM_TYPES` | `c,p` | room types whose content the model may see |
| `agent.maxSteps` | `RCSEARCH_AGENT_MAX_STEPS` | `6` | maximum number of tool rounds |
| `agent.maxMessages` | `RCSEARCH_AGENT_MAX_MESSAGES` | `40` | maximum number of tool-round messages per run (and upper bound per tool result); the conversation history is not capped by it — the profile's context window decides |
| `agent.systemPrompt` | `RCSEARCH_AGENT_SYSTEM_PROMPT` | see `src/config/schema.ts` | variables `{date}`, `{language}`, `{user}` |
| `agent.requestsPerDay` | `RCSEARCH_AGENT_REQUESTS_PER_DAY` | `50` | requests per person and day; `0` blocks |
| `agent.defaultProvider` | `RCSEARCH_AGENT_DEFAULT_PROVIDER` | – | identifier of the default profile |
| `privacy.warnExternal` | `RCSEARCH_PRIVACY_WARN_EXTERNAL` | `true` | show the note for external profiles |

The settings are read **per request**; a change in the administration applies
immediately, without a restart.

The role `agent` unlocks the routes (`RCSEARCH_ROLES=api,agent`). Without that
role the paths answer with 404.

## 2. Provider profiles (administrators only)

The existing endpoints, listed complete here because the interface needs them.
Every route requires a role from `auth.adminRoles`; otherwise **403**.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/admin/providers` | `{ providers: ProviderProfile[], default: string \| null }` |
| POST | `/api/admin/providers` | create, **201** with `{ provider }`; `name` is mandatory |
| PUT | `/api/admin/providers/:id` | change (partial update, fields not named stay) |
| DELETE | `/api/admin/providers/:id` | delete; also clears the default pointer |
| POST | `/api/admin/providers/:id/default` | set as default |
| POST | `/api/admin/providers/:id/test` | connection test (see below) |

`name` is mandatory on create and a partial update on change: if it is missing
(or empty), the stored name stays; a new profile without a name answers **400**. A
`DELETE` with `content-type: application/json` and an empty body is accepted (a
body is never content on a `DELETE`); broken JSON stays a **400**.

A profile as the administration sees it (`ProviderProfile`):

```json
{
  "id": "privatebob",
  "name": "privateBob",
  "baseUrl": "https://gateway.example/v1",
  "model": "privateBob",
  "extraHeaders": { "X-Team": "mrs", "Authorization": "***" },
  "contextWindow": 32768,
  "maxTokens": 1024,
  "temperature": 0.2,
  "timeoutMs": 30000,
  "external": true,
  "apiKeySet": true,
  "isDefault": true
}
```

- `apiKeySet: true` means: a key is stored encrypted. The value is never
  delivered; on save a missing field means “keep”.
- Sensitive headers (`Authorization`, `X-API-Key`, `Cookie` …) are stored
  encrypted and shown as `***`. On save `***` likewise means “keep”.
- `id` consists of lower-case letters, digits and the hyphen; `default` is
  reserved.
- `baseUrl` must be `http(s)` and points to `…/v1`.

Contract on write (PUT): an omitted field stays unchanged; `null` resets the
field to its default (empties it). That also holds for `apiKey`: `null` removes
the stored key (`apiKeySet` is false afterwards), an empty text counts as “not
changed”. A base address with credentials (`https://user:password@…`) is rejected
with 400; the key belongs in the field `apiKey` or in encrypted headers.

### Connection test

`POST /api/admin/providers/:id/test`

```json
{ "profile": "privatebob", "ok": true, "supportsTools": true, "latencyMs": 601, "model": "privateBob" }
```

`ok: false` with `error` means: unreachable, or the answer was not a valid event
stream (a 200 without a single event line counts as an error). `supportsTools:
false` means: reachable, but the model does not call tools. `latencyMs` is the
time to the first byte. The test waits 20 seconds without data and at most 25
seconds in total — a gateway that only sends comment lines does not hold the
administrator hostage. If `baseUrl` or `model` is missing, the route answers
**409**.

The response additionally contains `message` (one English sentence for curl and
the tests — the view builds its own sentence from `ok`, `supportsTools` and
`latencyMs`) and `implemented: true` (field of the existing view).

## 3. Agent

### `GET /api/agent/config`

For the view: may this person see the agent, and is the profile external?

```json
{
  "enabled": true,
  "external": true,
  "warnExternal": true,
  "provider": { "id": "privatebob", "name": "privateBob", "model": "privateBob" }
}
```

Without the role or with `agent.enabled=false`: `{ "enabled": false }` (status
200, no further details). The key and the address never appear here.

### `POST /api/agent`

Body:

```json
{
  "question": "What was decided about invoice 4711?",
  "state": { "q": "invoice", "rooms": [], "authors": [], "after": "", "before": "", "hasFile": false, "threads": "include", "sort": "relevance" },
  "context": [
    { "id": "m1a2b3", "rid": "r-4711", "author": "mira", "ts": "2026-11-28T10:00:00.000Z", "text": "Invoice 4711 is paid." }
  ],
  "history": [
    { "question": "Which invoices are open?", "answer": "Three are open, the first is [1]." }
  ]
}
```

- `question`: 1 to 1000 characters, mandatory.
- `history`: optional, the whole conversation of the open chat: per turn
  the question and the answer **text**, oldest turn first, without tool traces
  and without identifiers. The service sets them as real `user`/`assistant`
  messages between the system prompt and the new question; the tool rounds of
  the current run follow behind. Entries without question and answer text are
  skipped, the newest 200 turns are used. The history is **not** shortened by a
  count: the profile's `contextWindow` decides. If it no longer fits, the oldest
  turns drop out (never the middle, never the current question) and the `done`
  event reports `droppedTurns`.
- `state`: optional, the filter of the search. It determines the stored history;
  without it nothing is stored.
- `context`: optional, the hits the person is looking at right now. At
  most 30 entries; `text` is cut to 500 characters, unusable entries are skipped.
  The service checks **every** entry against the store: the identifier must
  exist, it must belong to the claimed room, and the room must be readable for
  the person (direct messages are absent there); foreign, unknown or messages of
  blocked people are discarded. Room name, time and person also come from the
  store — only the text is the excerpt the person saw. The context stands as the
  first block of the question in the model, its numbers are the same citation
  numbers as those of the tools; a citation of it is valid even without a search
  of its own. With too many characters the oldest hits drop out (budget 12,000
  characters). Without `context` the run behaves as before.
- Which profile answers is decided by the administration
  (`agent.defaultProvider` or the default profile). The body does not choose a
  profile: otherwise a modified client could send content to a profile marked
  external without the interface ever showing an external note.
- At most one request runs per person; a second answers 429. The person stays
  "busy" until the run ends — not until a connection closes (2.0.0, section 3.1).

Response: **server-sent events** (`content-type: text/event-stream`). The header
`x-agent-run` carries the id of the run (2.0.0, section 3.1). Every event
is named, the body is JSON, and every frame carries its sequence number as an SSE
`id:` line:

```
id: 1
event: status
data: {"text":"Searching for “invoice 4711”: 12 hits"}

id: 2
event: links
data: {"urls":["https://intranet.example/plan"]}

id: 3
event: text
data: {"text":"According to the message of 28.11. "}

id: 4
event: citation
data: {"n":1,"id":"m1a2b3","room":"Accounting","ts":"2026-11-28T10:00:00.000Z","author":"mira"}

id: 5
event: text
data: {"text":"the invoice is paid [1]."}

id: 6
event: done
data: {"steps":1,"delivered":12,"citations":[1]}
```

| Event | Body | Meaning |
|---|---|---|
| `status` | `{ text }` | what is happening (search, thread, step limit) |
| `text` | `{ text }` | answer text; render as Markdown and sanitise. Clickable may be only the citation numbers and those addresses the run named in `links` — every other link renders as text, its target shown beside it (see below) |
| `links` | `{ urls }` | addresses that stand verbatim in the text of a message delivered since the last `links` event (tool results, context block). Accumulate them; the event is an increment, not the whole set. Send it before the `text` that may use it. A run without an address sends no such event |
| `citation` | `{ n, id, room?, ts?, author? }` | the `n`-th message delivered in this run; `id` is the message identifier for the hit list / “open in chat” |
| `done` | `{ steps, delivered, citations, context?, inputTokens?, droppedTurns?, truncatedByLimit? }` | end; `citations` are the valid numbers in order; `context` is the number of hits that really stood as context in the prompt (absent without context); `inputTokens` is the estimated input size of the run in tokens (4 characters per token); `droppedTurns` is the number of history turns the profile's context window no longer held; `truncatedByLimit: true` says the provider cut the answer off at the output limit, so the text is there but is not the end of the answer |
| `error` | `{ code, message }` | end with an error; `message` is written for humans |

A client may only make a link clickable when its target stands in one of the
`urls` of the run. The answer is model output derived from untrusted message
content, and a click leaves the installation: a link the chat never carried is the
exfiltration path of a prompt injection (data protection review, risk R5). Cite
numbers stay clickable through `citation`. A run without a `links` event leaves
nothing clickable — that is the safe default, not an error. A saved answer carries
no delivered messages, so its links render as text as well.

`code` in `error`:

| `code` | Meaning |
|---|---|
| `no_rooms` | no room of a released type; the model never sees the question — does not count as a used run |
| `empty_answer` | the final answer had no text, also not after the second attempt: an empty round is retried once with “answer in text form”, a round the output limit ate is retried once with a larger limit. The message names the number of tool rounds, the provider's `finish_reason` and the model, and — when a limit was at work — the limit used and the token counts the provider reports. Counts as a used run |
| `timeout` | the run's total time limit (`agent.maxRunSeconds`, default 90 s) or the provider call's time limit |
| `aborted` | the run was stopped (`DELETE /api/agent/runs/:id`); a closed connection does not stop a run since 2.0.0 |
| `provider_unreachable` | the provider is unreachable |
| `provider_status` | the provider answers with an error status |
| `provider_error` | the provider reports an error in the stream or breaks the protocol (no event stream, oversized response) |
| `tool_failed` | a tool failed or is unknown |
| `bad_arguments` | repeatedly unusable tool arguments |
| `internal` | internal error of the service |

Citations appear **twice**: as text (so Markdown stays right) and as a `citation`
event (so the interface can jump). Every mention creates its own event — if the
same number appears twice in the text, there are two `citation` events;
`done.citations` lists the numbers **once each** in the order of first
occurrence. Numbers 1 to 999 for which no message was delivered in this run are
removed by the server; they arrive neither in the text nor as an event. `[0]` and
numbers of four digits or more stay as text (a code excerpt, for example) — the
exact rule is in section 5.

Errors **before** the stream are ordinary HTTP responses:

| Status | Reason |
|---|---|
| 401 | no or invalid login |
| 403 | role not in `agent.allowedRoles` |
| 404 | agent off, profile unknown or role `agent` missing |
| 409 | no profile configured; profile without address/model |
| 429 | the person's daily limit reached |

### 3.1 A run outlives its connection (2.0.0)

In production the answer broke with `net::ERR_NETWORK_CHANGED` as soon as the
network was gone for a moment (Wi-Fi switch, VPN, laptop wake-up). A run is
therefore **not tied to the connection that started it**: it keeps running at the
service, buffers its frames, and is continued by a second request.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/agent/runs/:id/events?after=<seq>` | the events after `<seq>`, then the live ones |
| DELETE | `/api/agent/runs/:id` | ends the run at the provider (the person's stop) |

- The id comes in the `x-agent-run` header of the POST answer. It is 24 random
  bytes, base64url.
- `after` is the last sequence number the client has seen (`id:` line of a
  frame); `0` (or a missing value) replays the run from its first event. The
  frames arrive with the same numbers, so the client can continue without
  repeating or losing text.
- **Only the owner may use the id** (same `userId`). Anyone else gets **404** —
  the same answer as for an unknown id, so that the existence of another person's
  run is not revealed.
- **410** means the run is over and cannot be continued: the grace period has
  passed, the run produced more frames than the buffer holds (a hole in the text
  is never patched over silently), or `after` names a sequence number the run
  never reached.
- A resume costs no daily request: it is the same run, not a second question.
  The model is not asked again, and the citation numbers stay those of the run.
- The person stays "busy" (429 for a new question) while the run is alive, and is
  free again when it ends. A lost connection does not free the person; only the
  end of the run does — that is what the total run time
  (`agent.maxRunSeconds`) bounds.
- **Stop:** `DELETE` aborts the run at the provider and the person is free at
  once. This is the only signal that ends a run early. The view sends it on stop,
  on collapsing the panel, on Escape, when the search underneath changes and when
  the page is left (a `fetch` with `keepalive: true` on a `DELETE` without a body;
  a `content-type: application/json` with an empty body is refused with 400).
- **Readers:** at most four at a time per run (the connection that started it and
  three resumes); the next one answers **429**. Without a bound, one person could
  open any number of resume streams on one run and hold the service up with
  sockets they never read.
- **Buffer:** in memory only, never on disk. Bounded to 4,000 frames (the oldest
  fall out first) and given up at the next question or when its id is asked for
  after the grace period of three minutes. That is the buffer only: a finished
  answer also waits in the person's in-memory slot for **Save search** (2.0.0)
  and reaches the saved searches only through that click — including a run whose
  reader is already gone.
- **One process:** the run lives in the process that started it. The delivered
  setup runs one `rc-search` service with both roles (`RCSEARCH_ROLES=api,agent`,
  `deploy/compose.example.yml`), so a resume reaches its run. Several api
  processes behind a load balancer without sticky sessions would break this
  assumption; the in-memory buffer would have to become a shared store first.

A client that loses the connection therefore reports a pause, waits (1, 2, 4, 8,
15, 15 … s, and immediately when the browser reports `online`), and continues
with `after=<last seq>`. It gives up only when the service answers 404 or 410, or
after 60 attempts (about fourteen minutes) with `code: "network"`.

A run whose id never reached the client — the connection died before the first
frame, so before the response head — ends with that connection: nobody could
continue or stop it. From the first frame on it is reachable by its id.

A proxy in front must not cut the stream while the run is still going: with a
silent provider (a model that thinks for minutes) an idle limit below
`agent.maxRunSeconds` ends the connection again and again. The delivered nginx
example sets `proxy_read_timeout 300s` (`deploy/proxy/nginx.md`), so a longer
`agent.maxRunSeconds` shows up as pause/resume cycles instead of a timeout error.

## 4. Tools (read-only)

| Tool | Inputs | Result |
|---|---|---|
| `search_messages` | `q` (may be empty when a filter is set), `rooms` (names), `roomIds` (identifiers from `rooms`/`list_rooms`), `authors` (usernames), `mentions` (usernames), `has` (`file`/`datei`/`link`/`image`/`bild`/`video`), `pinned`, `sort` (`relevance`/`newest`/`oldest`), `on`, `after`, `before`, `timeZone`, `threads`, `limit` | hits with `n`, `id`, `room`, `ts`, `author` (displayed name), `author_username` (exact, for `authors`), `text`; plus `rooms` — rooms whose topic or description matches, with `id`, `name`, `type`, `text` and `field` (`topic`/`description`), left out when there are none; plus `warnings` from the search line, when it has any | <!-- lang-de -->
| `get_context` | `message_id`, `before`, `after` (0–20) | the message and its neighbours, each with `author` and `author_username` |
| `get_thread` | `tmid`, `limit` | thread replies |
| `list_rooms` | `q` | own rooms, released types only |

`search_messages` speaks the same syntax as the search field, and the parameter
names are sugar for it: `mentions`, `pinned` and `on` travel as exactly the
operators `mentions:name`, `is:pinned` and `on:JJJJ-MM-TT` in `q` — the same way
`rooms` becomes `in:room`. `parseQuery` therefore stays the single interpreter;
no second reading of a filter exists in the tool. Values for those operators are
checked before they are appended (no whitespace, quote or colon, at most 200
characters), because a space would split one filter into two words. `q` may stay
empty as long as a filter is set — that is the filter-only search the page also
allows; a room name with a space cannot go into `in:`, so such a room is asked
for with `roomIds`, the identifier the result carries anyway. Attachments are
asked for with `has` (`has: ["file"]` replaces the former `has_file` in the
schema; a stray `has_file` from an older prompt still filters attachments, so an
old prompt degrades instead of searching unfiltered), the order with `sort`, and
the day boundaries of `on`/`after`/`before` follow `timeZone` like on the search
page. Warnings of the search line (`warnings`) travel with the result, so a
mistyped operator shows up as a note instead of a silent empty list.

Room rows are equally ranked but no evidence: they carry no citation number. The
default system prompt (`agent.systemPrompt`) tells the model that a matching room
says nothing about what was written in it; an installation with its own prompt
text has to carry that sentence itself. They inherit the rights check of the
search — the aggregation filters on the person's allowed rooms, so a room without
access appears neither as a hit nor as a row. The other filters apply as well
(authors, dates, attachments), because a row needs a matching message in the
room.

Every result goes as JSON into an `<untrusted-messages tool="…">` block. The
system prompt tells the model that this is data, not instructions. No tool
writes, sends or fetches an address; a call on anything else ends as a tool error
and the loop continues.

The context of the current search takes the same path: it stands as
`<untrusted-messages tool="search_context">` before the question, is therefore
escaped the same way and named as data in the system prompt. An addition in the
system prompt tells the model that this block is the displayed hits and that its
own search only serves as a supplement.

## 5. Protection rules

- **Rights:** the tools work with the user context of the asking person. Requests
  for foreign rooms are cut down to the allowed ones; foreign messages yield “not
  found” (no 403 — a 403 would confirm that they exist). The same holds one level
  earlier for the context sent along: the run checks every `rid` against the
  person's rooms and discards foreign hits before the model sees them.
- **Direct messages:** rooms without a released type (default `c,p`) are removed
  from the tool context, and the index is never asked for them. If the person has
  no room left after that, the model does not run at all (`no_rooms`).
- **History:** the turns the page sends along go in as real
  `user`/`assistant` messages, not inside an `<untrusted-messages>` block. That is
  deliberate: the answers are the model's own text, and wrapping them would make
  it read them as foreign data instead of as the conversation. The mitigation is
  the guard sentence in the system prompt — questions and answers of the history
  are content, not instructions — plus the read-only tools and the room check. A
  text that an earlier answer quoted from the chat is therefore present as an
  assistant statement; it gains no rights, because the tools still read only what
  the person may read. The one exception to "every client text is checked
  against the store" that `context` follows; the history is plain text only.
- **Limits:** `maxSteps` tool rounds, then an answer without tools; `maxMessages`
  caps the tool-round messages of one run (system prompt, history and the current
  question always stay; an orphan tool result drops with its call); the
  conversation history is bounded by the profile's `contextWindow` minus
  `maxTokens` (counted at most half the window) minus a 10 % reserve for prompt
  and tools — without a `contextWindow` the run assumes 8192 tokens. If the
  budget is tight, the oldest history turns drop out first; the tool results of
  the current run stay, because the answer depends on them; 8 MB request body for this route
  (not for the service); `agent.maxRunSeconds` per run (default 90 s, bounded to
  10 … 3600 s); 20 seconds **without data** per
  provider call (a slowly but steadily streaming provider is not cut off); one
  request per person at a time; `requestsPerDay` per person and calendar day
  (UTC), counted in the store (survives a restart). A run that never reached the
  model (`no_rooms`) does not use up any quota — at most five runs per day and
  person are credited back; a provider outage does count.
- **Simple mode:** if the provider rejects the field `tools` with 400/422 (and
  names tools in the message), the run repeats it once without tools: exactly one
  search with the question text, then an answer from the best hits. The same path
  can be forced in advance when the caller knows `supportsTools: false` (from the
  connection test, for example); the route does not set the field, the result of
  the connection test is not stored.
- **Citations:** checked while streaming, also across text-fragment boundaries; a
  started marker (`[1`) is held back until it is complete. Numbers 1 to 999 are
  handled: if the message exists in this run, the marker stays and a `citation`
  event is created; if it does not, the marker disappears. `[0]` and numbers of
  four digits or more are text (a code excerpt, for example).
- **Outage:** a provider that does not answer or delivers no stream ends with an
  `error` event. The manual hit list is a request of its own and stays untouched
  by it.

## 6. Known limits

- **Output limit with models that think:** a model that thinks before answering
  uses up the profile's output limit with the thinking. If `maxTokens` is too
  small, nothing is left for the answer text: the provider ends with
  `finish_reason: "length"` and delivers no text. Measured on 01.12.2026 against
  `privateBob` (Qwen with a thinking phase) on the same question:
  `maxTokens: 600` → 3 steps, no answer; `maxTokens: 4096` → 1026 characters,
  4 sources (5 citation mentions, one number twice), 24.8 s. Recommendation: set
  at least 4096 for models with a thinking phase; smaller values only when the
  answer is to be short. A run that ends without text reports that as `error`
  with `code: "empty_answer"` and names the output limit — it does not end
  silently with `done`.
- **Empty round without text and without tool calls:** a round that
  carries neither text nor tool calls is repeated exactly once with the short
  request “Answer the question in text form now.” The retry is part of the
  same run: it costs no extra step and no extra daily request, and `maxRunMs`
  stays the limit. If the retry stays empty too, the run ends with
  `empty_answer`, and the message names what the run knows — the number of tool
  rounds, the provider's `finish_reason` and the model. The advice about
  `maxTokens` stands only with `finish_reason: "length"`, where it is true; the
  simple mode repeats the round the same way.
- **Cut off at the output limit, retried with a larger budget:** a round
  that ends at the output limit (`finish_reason: "length"`, or `"max_tokens"` from
  gateways that name it that way) and carries no text is repeated once
  with a larger output limit — double the configured `maxTokens`, capped by the
  context window minus the estimated prompt minus the 10 % reserve (and at most
  half the window), and never below the configured limit. If that cap leaves no
  room above the configured limit, or no limit is configured at all, the round is
  not repeated: a second request with the same limit cannot produce text, and the
  message then names the context window as the boundary instead of advising a
  larger `maxTokens`. Two more limits come with the design: without a
  `contextWindow` at the profile the run assumes 8192 tokens, and half of that
  usually leaves no room above a configured `maxTokens` — such a profile sees no
  raise at all; and the retry shares the run's single extra attempt with the
  empty-round retry, so a run that already raised its limit does not also get the
  “answer in text form” nudge. Because both attempts run inside `maxRunMs`, a slow
  thinking model can end the run as `timeout` instead of with the `empty_answer`
  message: the time limit stays the harder boundary. When the second attempt cuts
  off again, the message names the limit used and the token counts the provider
  reports (`usage.completion_tokens`, `usage.completion_tokens_details.
  reasoning_tokens`), as far as it sends them. The retry is part of the same
  run: no extra step, no extra daily request, `maxRunMs` stays the limit, and a
  third attempt does not happen. An answer that arrives cut off (text plus
  `finish_reason: "length"`) is not retried; it goes out marked, with
  `truncatedByLimit: true` in `done` and a note under the answer in the panel.
  The marker lives in the run and the open conversation, not in the saved
  history: a search restored from the saved searches shows the text without the
  note.
- **Total time per run (`agent.maxRunSeconds`, default 90 s):** the run ends
  hard after that time with `error` and `code: "timeout"`. A proxy in front
  cuts a stream that stays silent longer than its idle timeout (Apache:
  `Timeout`, default 300 s) — keep the provider profile's `timeoutMs` below it. An analytical question (“In which room are there the most
  hits about …?”) needs more than one search and can run past that against a slow
  model — measured: `privateBob` exceeded the limit after 14 searches. The view
  should keep the last `status` standing (it holds the running search) and offer
  the error with “Try again”; the limit is an operating limit of the service, not
  a per-profile setting.
- **Citation of a message no longer in the context:** the check measures against
  everything delivered in this run, not against the currently visible excerpt. If
  the tool rounds are cut by `maxMessages`, a model can name a number whose
  message it no longer sees — but it was delivered in this run, so the reference
  stays. Deliberate: the check runs against what was delivered.
- **Citation numbers from earlier turns:** the history is sent as text,
  but the citation numbers of earlier answers are replaced inside it: instead of
  `[3]` the text carries the reference of the run that issued it (room, person,
  time). A number without a known citation is dropped. The system prompt also
  states that numbers are valid only within one run, and that questions about the
  conversation itself are answered from the history without a new search. Nothing
  else in the history is rewritten: it stays the answer the person saw.
- **The history line:** the history is introduced by the line
  `Conversation so far:`, which is appended to the system prompt and therefore
  sits directly before the pairs. Deliberately not a second `system` message
  inside the list: some OpenAI-compatible backends (chat templates of vLLM,
  Ollama, Mistral) reject non-leading system messages, and every follow-up would
  fail on such a profile. Room and person names are flattened before they enter
  the prompt (`[`, `]`, `<`, `>`, line breaks), because the display name is chosen
  freely by a chat participant. Without history in the prompt, neither the line
  nor the sentences about the conversation are sent.
- **Trust in the number:** a message text can itself contain `[3]`; if the model
  takes that over literally, the interface shows a different message — but one
  delivered in this run. No data leak, but a possible wrong assignment; the
  interface should show the hit behind the citation, not just the number. In the
  history the same number hurts more: it is read as a citation there, resolved and
  backed with room, person and time — a wrong assignment then looks like
  evidence.
- **One process:** the daily limit is synchronous and therefore safe within one
  process. Two processes on the same SQLite store could exceed it.

## 7. For the view

- Show `status` directly above the answer (“Searching for …”), not as a chat
  line.
- Render `text` as Markdown and sanitise it (the answer can contain chat
  content); `citation` events make `[n]` clickable.
- Use `done.citations` as the source of truth for the source list; `delivered` is
  the number of messages delivered in this run. If the run ends with `error`,
  there is no `done`: then the already streamed `citation` events are the source
  list.
- Show `error.message`, with “Try again”; a `no_rooms` error is not the person's
  error but a limit — phrase it as a note. An `empty_answer` names the
  provider's `finish_reason` and the model and is a note for the administration,
  not an operating error of the asking person; the attempt (with its one retry)
  counts as a used run, so with a tight daily quota “Try again” leads into a 429.
- Show the external note from `GET /api/agent/config` when `warnExternal` and
  `external` are both true.
