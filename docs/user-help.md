<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# User help: search and administration

MyRocketSearch searches the messages you are allowed to see in Rocket.Chat. It
finds words inside messages, including word parts and compounds: "Kontrolle"
also finds "Kampagnenkontrolle", and "Rechnung" also finds "Rechnungen" (word <!-- lang-de -->
forms are reduced to the same stem, measured in `eval/REPORT.md`). From three
characters on, the search also looks at each word's beginning, in the message
text and in the content of files: `Kryo` thus finds
"Kryostatenschnittstelle", and `Wartungs Kryo` requires both words. A star at the
end of a word (`Rechn*`) searches the word beginning alone. A fragment from the
middle such as `schnitt` finds nothing, because the partial search only works at
the start of a word.

## Language

The interface and the text on the magnifier icon follow your **account
language** in Rocket.Chat (account → settings → language). If no language is
chosen there, the language of the installation applies, and if that is unset
too, English. German and English are maintained. A change applies on the next
load; while a login session is running, the previous language can remain until
the session is renewed.

## Opening

Rocket.Chat's own search field in the header is hidden; you search through the
**magnifier icon** in the top-left navigation bar, next to Home and Directory
(title "Search messages (Ctrl+Shift+F)"). The keys for it are in the
“Keyboard shortcuts” overview below, together with all the others.

| Way | Effect |
|---|---|
| Click the magnifier | opens the search on the start page, cursor in the search field |
| Click while the search is already open | brings it to the front; an open agent panel yields to the hit list |

When the start page is configured, every search lands there — even when started
from a channel. There is no overlay: the search fills the main area as soon as
the start page is drawn.

## Keyboard shortcuts

The overview opens with **?** over the page and closes with Escape; the button
**Show keyboard shortcuts** in the help does the same. The key that opens the
search is configurable in the administration (`ui.shortcut`); the table names
the default.

| Way | Effect |
|---|---|
| Ctrl+Shift+F / Ctrl+K | Open the search (from the chat page) |
| / | Cursor into the search field |
| ↓ / ↑ | Select a suggestion |
| Enter | Run the search, take the highlighted suggestion |
| Tab | Close the suggestions, move on to the next element (filter chips, more hits) |
| Esc | Close suggestions, filters, a source, or this overview |
| ? / Ctrl+/ | Open and close this overview |

The slash only jumps into the field when no input has the focus — inside the
field it stays a character, and there the question mark and Ctrl+/ do not open
the overview either. Rocket.Chat brings its own shortcuts: Shift+? for its
keyboard overview, Ctrl+K for its search. They act in the chat; on the search
page the shortcuts in this table apply.

## Closing

Clicking **Home** in the navigation bar ends the search: the start cards return
and the address carries no search term. The arrow at the top left of the search
page does the same. **Back** in the browser brings the search back as long as it
carried a term or filter.

## Searching

1. Type a term. Suggestions with hit counts appear below the field; the first
   line shows what your own input finds.
2. Enter or the **Search** button runs the search. Clicking a suggestion searches
   for that word.
3. **Recently searched** sits below the suggestions and is reachable with the
   arrow keys.

The suggestion list survives a focus change outside the search page: switching to
another window and back keeps it open, with the typed text and its suggestions. A
focus move to another element of the search page closes it, as do Escape, Tab and
a click outside the search field and the list.

Hits are grouped by day and show room, person, time and markers (attachment,
thread). **Open in chat** opens the message in Rocket.Chat; **Show context**
expands two messages before and after, read live from MongoDB. Each message gets
its own row like a hit, with rendered text and the search term highlighted; the
message itself is marked “This message”. The context stays about 60 percent of
the window high and scrolls in its own bar.

A hit with an image shows a small preview, 120 pixels high and as wide as its
proportions give, loaded lazily as you scroll, and fetched from Rocket.Chat with
your own session — so you only see images from rooms you are in. The preview
itself neither enlarges nor navigates: the chat still opens through **Open in
chat**, as before. If the image cannot be loaded, or the file is not an image,
the row shows the file block as before. The preview comes straight from
Rocket.Chat and therefore appears only where the search runs under the
Rocket.Chat address (start page, overlay, content area) — on a separate host the
browser refuses the image, and the file block stays.

As you come near the end of the list, the next page loads by itself; the list
does not jump while it grows. The **Load more results** button sits below the
list. It stays the way for everyone working with a keyboard or a screen reader;
after a failure it reads **Try again**. If your system is set to reduce motion,
nothing loads by itself; only the button does. After a filter change or a click
on **Refresh search** the list starts again at the first page.

The address bar no longer carries the term or the filters. A link therefore does
not share a search — since 2.0.0 the search page keeps its state inside the
browser, so that no search term reaches the access log of a web server on the
way. Sharing a hit still works through the link on the message itself.

## Exporting the hits

Below the last row of the list a small footer offers the current hits as a file:
choose **CSV (spreadsheet)**, **Markdown (table)** or **JSON (data)** and press
**Export**. The footer only appears when the search has hits; a search without
hits has nothing to export.

The file carries the same term, filters and sort order as the list, and the same
permissions: every row is checked against your rooms and the block list before it
is written, so a file never holds more than you may see. One file holds at most
5,000 rows. Beyond that the download stops at 5,000 and says so in the file — a
short note at the end for CSV and Markdown, a `truncated` flag for JSON. Nothing
is cut silently.

Columns are time, room, person, text (shortened to 1,000 characters), message ID
and link. The time is in your time zone, as the list shows it; in the JSON file it
is ISO time in UTC, because there a machine reads. When the hit sits in the
content of a file, the text column carries the beginning of that content,
otherwise the description of the attachment or the file name — the same order as
in the list, so no row stays empty. The link is the path inside Rocket.Chat
(`/channel/room?msg=id`); the installation supplies its own address when you open
it. In the CSV file a cell that starts like a formula gets a leading apostrophe
(`=`, `+`, `-`, `@` — also behind whitespace — and tab or line break), so a
spreadsheet shows the text instead of running it. The CSV file starts with a byte
order mark, which is what keeps umlauts intact in Excel. An indented list item
such as "  - point" gets the apostrophe too; that is the price of the brake.

An export counts as one search for the rate limit, not as one per page; on top of
that a separate limit of six exports per minute applies, because one export
fetches up to ten pages from the index. If the export fails, the footer says so
with the service's message; the button starts a second attempt. If the connection
breaks during the transfer, the browser reports the download as failed — no file
appears that looks complete.

## Narrowing down

Below the search row, filters appear as chips:

| Chip | Effect |
|---|---|
| **Room** | only messages from selected rooms; the picker lists your rooms with hit counts and has its own search field |
| **Person** | only messages by selected people. Suggestions list active users who share at least one room with you; the number next to a name is the number of shared rooms. Enter without a suggestion takes the typed name as a free entry, marked "free" on the chip — that also reaches deactivated accounts when you know their name or username |
| **Period** | presets (7 days, 30 days, this year) or a custom range; "from" only or "to" only works too |
| **Attachments** | only messages with a file |
| **Threads** | include, exclude or only threads |
| **Sort** | newest (default), relevance, oldest |

The **Room** and **Person** lists are already there when you open the chip, with the first fifty entries; more load as you scroll. Typing narrows the lists.

Every active filter is a chip with a readable label and a remove cross. **Reset
filters** clears them all. Clicking a facet on the right (room or person) sets
the same filter.

## Search syntax

| Input | Meaning |
|---|---|
| `in:marketing`, `raum:marketing` or `room:marketing` | only in that room. A direct message is reached by the other person's user name or display name (one word); a display name with a space, or a group conversation, is reached through the room picker or the room facet | <!-- lang-de -->
| `#marketing` | short form of `in:marketing`. A word prefixed with `#` counts as a room — put quotes around a number sign meant as text: `"#123"` |
| `autor:anna` or `from:anna` (also `user:` / `u:`) | only from that person |
| `@anna` | short form of `autor:anna`. A word prefixed with `@` counts as a person; use quotes for text: `"@all"` |
| `from:me` or `autor:me` | only your own messages. If someone is really named `me`, use `@me` or the person filter to reach them |
| `nach:2026-10-01` or `after:2026-10-01` | from that date. A month (`nach:2026-11`) starts on its first day, a year (`nach:2026`) on 1 January; `nach:heute`, `nach:gestern`, `nach:vorgestern` work in your time zone | <!-- lang-de -->
| `vor:2026-11-01` or `before:2026-11-01` | up to that date. A month (`vor:2026-11`) ends on its last day, a year (`vor:2026`) on 31 December | <!-- lang-de -->
| `on:2026-11-01` | that single day (your day, your time zone) |
| `hat:datei` or `has:file` | only messages with an attachment | <!-- lang-de -->
| `dateiname:quartalsbericht` or `filename:...` | only messages whose attachment name contains the given word (repeat `dateiname:` for more; the index splits names on punctuation, not underscores) |
| `has:link` or `hat:link` | only messages with an address in the text (`https://`, `http://`, `www.`; a link inside a code block counts) |
| `mentions:mira` or `erwaehnt:mira` | messages in which that person is mentioned — not the messages they wrote (that is `from:`). Takes the user name, not the display name |
| `mentions:me` or `is:mention` | messages in which you are mentioned |
| `is:thread` or `has:thread` | only threads |
| `is:pinned` or `ist:angeheftet` | only pinned messages | <!-- lang-de -->
| `is:edited` or `ist:bearbeitet` | only edited messages | <!-- lang-de -->
| `order:relevance` / `order:old` (also `sort:` / `sortierung:`) | sort order for this search; a sort chosen in the summary line above the hits wins |
| `"exact phrase"` | that phrase only |
| `-word` | exclude messages containing the word, also where it only appears as a word beginning |
| `-in:marketing`, `-autor:anna`, `-mentions:mira`, `-hat:datei`, `-is:pinned` | a minus before a filter excludes that condition (`-from:me` excludes your own messages) | <!-- lang-de -->
| `word1 OR word2` | either of them |
| `rechn*` | only the word beginning |
| `<?php` | a string of code — it is searched with its punctuation and not as the word `php`. Covers messages and the extracted content of attached files |
| `filetype:pdf` or `dateityp:pdf,docx` | only attachments of that type; the extension decides, several separated by commas |
| `has:bild` or `hat:bild` | only images (`png jpg jpeg gif webp svg bmp`) |
| `has:video` or `hat:video` | only videos (`mp4 mov webm avi mkv`) |

A code string counts when it starts at a space or directly before a `<`; inside
a longer word (`<script></script>-Tags`) it stays part of it and is not found.
File **names** are not code: `index.php` is indexed as a name and is findable
without this rule. Files without extractable text (no text layer, over 20 MB,
not in GridFS) contribute nothing — there is nothing to find.

Mistyped operators are not an error: whatever cannot be interpreted is searched
as plain text, and the page tells you.

## No hits

When the search finds nothing with the current filters, it shows how many hits
there would be without the most restrictive filter — one click to drop it.
**Without all filters** repeats the search unrestricted.

## Administration

People with the administrator role reach the search administration through
Rocket.Chat's own administration: in the **Administration** sidebar, the entry
**MyRocketSearch** sits at the bottom. The search page itself carries no way
into the administration (since 1.1.0).

The entry opens the search administration in the content area of the page you are on —
with the same header, spacing and width as inside the search. Rocket.Chat's
sidebar and top bar stay where they are. The address gains `?mrs=admin`, so a
reload brings the administration back and the link can be shared. The arrow at
the top left leads back to the administration page you came from; the browser's
**Back** button does the same. Clicking another entry in the
**Administration** sidebar closes the view and gives that page back; while it
stands, the **MyRocketSearch** entry is marked as the active one. A click with a
modifier key opens the administration on the home page in a new tab instead.
Regular accounts do not see this entry.

The administration has one card per area: **General**, **Index**, **Search**,
**Filters**, **Agent**, **Privacy** and **Operations**. Each card has its own
**Save** button: it sends only that card's values, and the answer appears right
next to it ("Saved."). After a reload the saved value is still there; an
unsaved change is gone.

- **Connection to the infrastructure.** Below the cards a table lists the values
  that connect the service to MongoDB, OpenSearch and Rocket.Chat or decide how
  it runs itself. It is read-only: each row shows the value in effect, where it
  comes from (environment variable with its name, store or default) and that a
  change needs a restart. It is changed at the service, through Compose or the
  environment variable; an attempt through the interface is rejected. Passwords
  appear only as a mask, including a password inside an address.

- **Locked values.** Anything set by an environment variable is greyed out and
  names the environment variable; it wins. Such values are changed at the
  service, not here.
- **Secrets.** Keys and passwords are never displayed. A note like "key is set"
  means one is stored; a new value replaces it, an empty field keeps it.
- **Clearing.** An emptied field resets the value; the service's default applies
  again. The exception is the key: its field is never pre-filled, so empty means
  "do not change". A stored key is removed with **Remove key** on the
  provider profile; the button asks first.
- **Load errors.** If the service does not answer, the card says so and offers
  **Try again** instead of an endless "search running". Without the
  administrator role the view stays quiet.
- **Descriptions.** Below each field it says what the field does, in the language
  of the interface.

## Provider profiles for the agent

The **Agent** card holds the provider profiles. A profile has an ID, a name, a
base address (OpenAI format, usually ending in `/v1`), a model and optionally a
key, a timeout, a context window, an output limit and a temperature. The
**external** marker denotes providers where content leaves your own
installation.

The **context window** states how many tokens the model can process at once
(large models take 262144, for example). The value is stored on the profile; if
the field is left empty, the figure stays open.

- **Test connection** really calls the provider and reports at the profile
  whether it is reachable, whether tool calls are possible and how long the
  answer took.
- **Set as default** decides which profile the agent uses without a choice.
- **Delete** asks first.
- Models that think before they answer need an output limit of 4096 tokens or
  more; otherwise there is no room left for the actual answer.

## Operations

The **Operations** card shows the state: alias and index, documents against the
target, backlog of the message stream, time of the last event and of the last
reconcile. It also shows whether the client reports the search field. **Refresh
status** fetches the current state. **Rebuild index** creates a new index and
fills it; the progress runs in the card, and the search stays usable on the old
index until the switch. The metrics in Prometheus text format live under
`/rc-search/metrics` and are not public: they require the access token from the
setting `metrics.token` or an administrator session. A link therefore does not
open them; a monitoring server fetches them with the token
(docs/operations.md).

## What this help covers

This help describes the search page, the magnifier icon in the navigation bar,
the agent view, saved searches and the administration as they stand.

## Limits

- Opened directly without a login, the search page redirects to the Rocket.Chat
  login. An older shared link (`/home?q=…`) still opens that search once and the
  address is cleaned at the same time; a fresh link carries no search.

- Only indexed messages are searchable. New messages appear within seconds;
  after maintenance the index can lag briefly.
- Rocket.Chat **blocks** are not reflected: messages from a blocked person still
  appear if you are allowed to see them. What you may not see, search never
  shows.
- Encrypted rooms are not indexed.
- Agent answers can be wrong even though their citations are checked.

## Asking the agent

Above the hits there is a question line. It only works with what you may read
anyway: channels and private groups you are a member of, no direct messages.
What you ask goes to the provider the administration has registered; for an
external provider a notice appears above the history before your first question.
The answer appears while it is being produced. Small numbers in the answer are
sources: hovering or focusing shows room, person and time in a small window at
the number, a click jumps to the message in the list and highlights it. The
height of the view can be dragged at the grip at the lower edge (or changed with
Alt and the arrow keys). A running answer can be stopped; "New conversation"
clears the history, "Collapse" returns to the question line.

The agent searches with the same filters as the field — `in:`, `autor:`,
`mentions:`, `hat:`, `nach:`/`vor:`/`on:`, `is:pinned`, `is:edited`, <!-- lang-de -->
`dateiname:`, `filetype:` — even without a search term, if a filter is set. And
it also receives rooms whose topic or description matches, with name, snippet and
identifier; it can filter by that identifier, which also works for rooms whose
name holds a space. A room row names the channel; it is no evidence about what
was written in it, so answers about message content still carry a citation
number.

## Saved searches
In the right-hand column, below the facets, there is a **Saved searches**
block. A search lands there when you click **Save search** — a search alone does
not. It stores the term, the filters and the sort order — at most the last 20 per
person, the oldest drops out. Entries you saved before this behaviour stay in the
list. Without a term and without a filter there is nothing to save: the button
stays off. An agent answer counts on its own — with an answer on screen the
button is on even without a term.

An agent answer is stored by the same click, and only by it. As long as the answer
stands in the panel, **Save search** takes it along with the question and the
sources; a run by itself writes nothing, and a restart of the service between the
answer and the click saves the search alone. An answer that names no source is not
stored at all — its text could never be checked against the messages it may
repeat. A second click on the same search does not attach the answer a second
time, and "New conversation" in the panel ends the offer. The stored answer is
bound to your reading rights: when you open the entry, the service checks every
cited message against what you may read today. If any of them is gone or no longer
readable, the answer text is not delivered — the entry then shows the question
with a notice instead of the text, and only the sources that are still readable.
The stored search itself stays untouched.

A stored answer keeps for 30 days, counted from the click; after that the entry
loses its answer and the question with it, and the saved search stays. The
administration can change the period or switch it off (`saved.agentRetentionDays`,
0 keeps it until you delete it). "Delete answer" drops it at once, and the text
leaves the database file, not only the list.

Each entry shows the term, the filters as short chips, the time ("2 hours ago")
and a small mark when an agent answer belongs to it. An entry without a term is
named by the first words of the question it was asked with, shortened with "…";
"Without search term" stands only on an entry that has neither a term nor a
question. A click opens that state:
term and filters are back in the field, and the hits are today's. **Refresh search** reloads hits and facets with exactly that state. If an
agent answer belongs to the entry, it appears above the list as a finished round
with its source numbers; "Ask again" sends the same question once more. The
cross on the entry deletes it, "Delete answer" only the answer and leaves the
search in place. "Delete history" at the top of the block empties the whole
list.

"Delete history" asks on the first click ("Really delete everything?") and
empties the whole list on the second.

**What is new?** Behind the label (the term, or the first words of the question)
there may be a dot with a number: that many hits
have matched the saved filter since you last looked at the entry. Clicking the
entry sets the timestamp and the number disappears. The service only counts, it
stores no hits — if you lose access to a room, the number drops accordingly, and
that is not an error. Counts cover the top five entries, usually once a minute
(immediately after a click or a change of rights).

Saved searches that name a person by **display name** instead of username count
only the messages that carry that name in the index; the dot may then sit lower
than the hit list. With the username it is exact.

A search with a **fixed** range ("vor:1.11.2026" or the range filter up to a date <!-- lang-de -->
that has already passed) can never report anything new, because the window stands
still. Instead of a permanent zero it shows "Fixed range: reports nothing new".
If the range ends in the future, the dot keeps counting normally — hits will keep
arriving until then.

A second window of the same login notices a change only on the next load; an
entry saved there is missing in this window until then. On a narrow window
(below 1180 pixels) the standalone page does not show the right-hand column at
all — saved searches are not reachable there, just like the facets.

Nobody else sees your saved searches.
