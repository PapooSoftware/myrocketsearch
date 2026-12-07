<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Interface languages

The MyRocketSearch interface exists in German and English. This file describes
**which language applies when**, **how a language is added** and **which tests
hold it in place**.

## Which language applies

The order is fixed:

| Rank | Source | Comes from |
|---|---|---|
| 1 | The person's account language | field `language` from `GET /api/v1/me` of Rocket.Chat |
| 2 | Setting `ui.language` | administration, file/environment `RCSEARCH_UI_LANGUAGE` |
| 3 | English | fixed fallback |

- **Maintained** are `de` and `en`. Any other value of the account (`fr`, `zh-CN`)
  is not a choice; then the next source decides. Region and spelling are dropped:
  `en-US` is English, `DE` is German.
- **Without an account** (standalone operation, no login) ranks 2 and 3 apply.
- **A missing key** in the chosen language shows the English text; if it is
  missing there too, the key itself (`filters.clear`). The completeness test
  reports every gap before it becomes visible.

The language is resolved **in the service**, not in the browser: `resolveLanguage`
in `src/client/language.ts` takes the account language and `ui.language` and
returns `de` or `en`. `GET /api/client/config` delivers the result in the field
`language`; the search page (`web/app/app.tsx`) and the loader (`web/loader`) read
only that value. Logging in on this route is optional: without it the route
answers with `ui.language`.

**Delay.** The account language sits in the person record the service caches
(`auth.cacheSeconds`, default 60 seconds) and — for the loader's session token —
keeps until that token is renewed. The loader renews after half the lifetime of
`auth.sessionSeconds`, but at most every five minutes (`renewalDelayMs`). A change
of the account language therefore applies after the next load, but may take up to
five minutes. That is the same compromise as with roles.

**Before loading** the configuration the page shows this fallback (English):
`web/app/app.tsx` sets the language only once the response is there, and
`web/app/index.html` carries a static `lang="en"`. On a German installation the
first paint is therefore English and flips with the response; visible only where
something draws without configuration (relative times, for example).

## The loader

The loader has no language files of its own; it knows two terms (the tooltip of
the magnifier symbol, the note next to the administration entry). It takes the
same language as the page: `GET /api/client/config` with its own login. If the
language is missing from the response (service unreachable), the language of the
host document applies (`document.documentElement.lang`), so the label does not
stay empty.

The home page and the administration follow the same language as the search; the
administration is bilingual like the search, not multilingual.

**One exception:** the message “The search service is not answering right now”
before the first paint (`web/app/main.tsx`). Without a service there is no
configuration and no account language; it therefore follows the browser language
(`de` for a German browser, English otherwise).

## Where a text comes from

The service speaks English, the interface speaks the person's language.
The boundary is the **code**:

- A rejected request carries `{ statusCode, error, message, code }`. The `message`
  is English prose for the log, for `curl` and for the tests — the interface never
  shows it. The `code` (`src/http/codes.ts`) is what the interface translates
  (`errors.<code>`, `errorText` in `web/app/i18n.ts`). A code the interface does
  not know becomes the general sentence with the status; the message stays in the
  browser console. A framework error (invalid JSON body, too large request) takes
  its code from the status (`codeForStatus` in `src/server.ts`). **One exception:**
  the body of an unknown path carries no code — the masked metrics route answers
  with the same body, and a field that only one of the two carries would say that
  the route exists. This body is a wrong address, never a failed action.
- A note of the search line travels as `{ code, params }` (`src/search/warnings.ts`)
  and is rendered as `warnings.<code>`; the agent's tool result gets an English
  sentence (`warningText`), because a model reads it, not a person.
- The administration gets setting keys and option values, no descriptions and no
  labels: the interface derives `settings.<key>.effect|when|typical|limits` and
  `settings.<key>.option.<value>` from the key, and `admin.section.<id>` for the
  headings.
- German that is a **feature** stays German and sits in marked data modules
  (`lang-de-fixture`): the search aliases (`src/search/germanAliases.ts`), the
  German syntax line of the search tool, the German words of an export file and
  the German patterns of the chip logic (`web/app/syntaxMarks.ts`). Everything
  else under `src/` and `web/app/` is English; `tools/check-language.mjs` reports
  what is left, comments included.

## Adding a language

1. **Create the file:** `web/i18n/<language>.json` with **the same keys** as
   `de.json` (651 today). German is the source: new keys first there, then
   translate. Among the keys are four families that are derived from a name
   rather than written at the place of use: `errors.<code>` (one sentence per
   error code of `src/http/codes.ts`), `warnings.<code>` (one per note of the
   search line, `src/search/warnings.ts`), `settings.<key>.effect|when|typical|limits`
   and `settings.<key>.option.<value>` (administration) and `admin.section.<id>`
   (the headings of the administration). The tests below hold every family
   against its source, so a new code or setting without a text fails.
2. **Hook up the table:** in `web/app/i18n.ts` import the file, add it to
   `TABLES` and add the language to `UiLanguage`.
3. **Allow it in the service:** add the language to `UI_LANGUAGES` in
   `src/client/language.ts` — without this step it stays a fallback.
4. **Loader:** extend `navButtonLabel` (`web/loader/index.ts`) and
   `adminEntryLabel` (`web/loader/admin-menu.ts`) with the new wording; both know
   only their two terms.
5. **Extend the tests:** `test/web/i18n.test.ts` reads the languages from a fixed
   list — add the new file there so key equality and empty texts are checked too.
   `test/client/language.test.ts` checks the order; a case with the new language
   belongs there.
6. **Have it proofread:** a translation without a native-speaker check is a
   placeholder, not a result.

The English configuration reference (`docs/config.md`) is generated from the
English book (`web/i18n/en.json`, keys `settings.<key>.*` and
`admin.desc.*`), so a new language of the **administration texts** is covered as
soon as its file exists: the generator reads English, the interface reads the
person's language. Both come from the same keys.

## Tests that hold it in place

| Test | Checks |
|---|---|
| `test/client/language.test.ts` | order: account set, empty, unknown; fallback English |
| `test/client/routes.test.ts` | `GET /api/client/config` with and without login, rejected login, `vary` |
| `test/auth/user.test.ts` | `language` from `/api/v1/me`, an empty account language stays empty |
| `test/web/i18n.test.ts` | same keys, no empty texts, no unused key, fallback English; every error code, every search note, every setting part and option label, every section heading |
| `test/http/errors.test.ts` | every code of `src/http/codes.ts` has a sentence in both books, and no sentence without a code |
| `test/web/loader.test.ts` | tooltip follows the language from the configuration |
| `test/web/admin-menu.test.ts` | administration entry follows the same language |
| Browser test of the test system (working material) | account in English → page and tooltip English; account without language → `ui.language` |

## The language check

English is the language of the repository outside the German interface. What is
still German is measured, not assumed: `tools/check-language.mjs` reports every
line that carries an umlaut or the sharp s, or a word from
`tools/german-words.txt`.

The gate runs in `npm run test:native` over the whole tree and is strict there —
any hit ends the run:

```bash
node tools/check-language.mjs . --strict
```

Without `--strict` the same command only reports and exits 0, which is how it is
used while working on a single tree (`node tools/check-language.mjs src`).

**A green run is a lower bound.** The check reads lines and knows two signals, an
umlaut and a list of words. A German word that is missing from the list and has
no umlaut stays invisible, and so does a German word right after an `\n` escape
inside a template literal (`\b` needs a non-word character before the word).
Whoever translates a file still reads it.

### What stays German, and how it says so

Five kinds of text stay German, each with its own form:

| Kind | Form | Examples |
|---|---|---|
| The German interface | the path `web/i18n/de.json` | every key of the interface |
| Data that has to be German to test German | the file marker `lang-de-fixture` | fixtures of the analyzer, the stemmer, the German aliases |
| German interface data outside `web/i18n` | the file marker `lang-de-fixture` | `web/loader/labels.de.ts` (the loader carries no language files), `web/app/syntaxMarks.ts` (the German patterns of the chip logic), `src/search/germanAliases.ts`, `src/search/exportTexts.de.ts`, `src/agent/searchToolDescription.de.ts` |
| A line that names a German search alias | the line marker `lang-de` | a comment or a documentation row with `dateiname:`, `ist:angeheftet`, `treffer-…` | <!-- lang-de -->
| A line that quotes German measurement data | the line marker `lang-de` | a query name or a term in a measured table (`eval/REPORT.md`, `eval/queries.yaml`) |

**The file marker** is a line of its own within the first three lines of the
file, written as a comment: `// lang-de-fixture`, `# lang-de-fixture` or
`<!-- lang-de-fixture -->`. The line has to be the marker alone; a sentence that
mentions it exempts nothing. The marker exempts the whole file, so it is a claim:
*this file is German because its subject is German, not because nobody translated
it.* The test names and comments of such a file are English all the same.

**The line marker** is a trailing comment that says exactly `lang-de`:
`// lang-de`, `# lang-de` or `<!-- lang-de -->`. It exists for the one line that
cannot be translated because its German is the subject:

- the line demonstrates a German alias — the alias is a feature
  (`src/search/germanAliases.ts`), so a row documenting `raum:` keeps the alias. <!-- lang-de -->
- the line quotes German measurement data — a query name, a term, a token of the
  corpus. Translating it would falsify the measurement, and the numbers beside it
  were measured with exactly that wording (`eval/REPORT.md`, `eval/queries.yaml`).

The marker covers the line, not the file: it says *this German is evidence*. It is
therefore set on the line that carries the German, not on a whole paragraph, and a
line whose German the check cannot see (a word outside `tools/german-words.txt`)
carries it all the same — the marker documents for a reader, and the check's
silence is no proof that the line is English. In Markdown the marker is an HTML
comment and therefore invisible in the rendered document. A mention in the middle
of a line exempts nothing.

Everything else is English: comments, identifiers, log messages, test names,
assertion messages and the quotes of a command's output in the documentation. A
quote of a German alias is not a quote of output.
