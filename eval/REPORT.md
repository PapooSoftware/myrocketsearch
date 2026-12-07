# Measurement report phase 0

Answers the abort question from `docs/plan.md`, tasks 0.1 and 0.2: does OpenSearch
with the German analyzer close the measured gap of the Rocket.Chat search,
demonstrably on the same corpus?

All numbers were collected on this machine, each with the stated
command. The report contains hit counts and search words, but no
coherent message texts, names or IDs from the export.

## Environment

| Component | Version | Note |
|---|---|---|
| Node.js | v24.12.0 | TypeScript directly via the built-in type stripping |
| MongoDB | 8.0.38 | single-node replica set `rs0`, port 27017 |
| OpenSearch | 3.10.1 | one node, heap 512 MB, security plugin off, port 9200 |
| Docker / Compose | 29.10.1 / v5.8.1 | prefix `mrs-`, own network range `10.99.99.0/24` |

Heap 512 MB instead of 1 GB, because the machine runs next to around 20 foreign
containers and has only about 6 GB of free memory. The index is 90 to 160 MB
(see index section), 512 MB are enough for that.

## Corpus (subset of the export)

```bash
MRS_DATA_DIR=… node scripts/import-export.ts
```

| Size | Value |
|---|---|
| Rooms of type `c` and `p` | 226 (the export contains no `d` rooms) |
| Memberships | 1.261 |
| Users | 58 |
| Messages in the export | 288.701 |
| of which indexable (no `t`, no `_hidden`, room not encrypted) | 256.674 |
| Import duration | 31,1 s |

The import reads Extended JSON via `bson.EJSON`, so that ObjectId and date
stay typed.

## Analyzer profile

`opensearch/analyzers/de.json`. The analyzer `de` that the mapping uses for `msg`:

`standard` → `lowercase` → `dictionary_decompounder` (word list, parts from 8
characters in words from 8 characters) → `german_normalization` → `stemmer`
(`light_german`). Alongside: `de_exact` (lowercasing only, for precision),
`de_prefix` (edge n-grams, not used in the measurement run) and `de_compound`
(decomposition without stemming, for tests and diagnosis).

Acceptance tests from task 0.2, step 1 — what is checked is the analyzer that the
mapping actually uses:

```bash
npx vitest run eval/analyzer.test.ts
```

| Check | Result |
|---|---|
| `Kampagnenkontrolle` produces both word parts (`kampagn`, `kontroll`) | passed | <!-- lang-de -->
| `de_compound` decomposes without stemming into `kampagne` and `kontrolle` | passed | <!-- lang-de -->
| `Kündigung` and `Kuendigung` give the same token (`kundigung`) | passed | <!-- lang-de -->
| `Rechnungen` and `Rechnung` give the same token | passed | <!-- lang-de -->
| no decomposition leftovers (`troll`, `roll`, `ertrag`, `wort`) | passed | <!-- lang-de -->
| `de_exact` decomposes `Kampagnen-Kontrolle` without stemming | passed | <!-- lang-de -->

The tests report themselves as **skipped** when the container or the language
resources are missing — not as passed.

### Decomposition: thresholds and their effect

The decomposition via a word list decomposes every word that contains a dictionary
entry. How harmful too-small thresholds are depends on the word list also
containing inflected forms (`trollen`, `rollen`, `ertragen`): they pass a // lang-de
low threshold and are shortened by the downstream stemmer to `troll`, `roll`, // lang-de
`ertrag`. Then every message with "Kontrolle" carries the tokens `troll` // lang-de
and `roll`, and every query for it hits them. // lang-de

Measured on the running index (`POST rcsearch-messages/_analyze`):

| Threshold (part / word) | `Kontrollen` | `Vertragspartner` | `Passwörter` | <!-- lang-de -->
|---|---|---|---|
| 5 / 6 | `kontroll`, `troll`, `roll` | `vertrag`, `ertrag` | `passwort`, `wort` | <!-- lang-de -->
| 6 / 8 | `kontroll` …, `troll`, `roll` | `vertrag`, `ertrag` | `passwort`, `wort` | <!-- lang-de -->
| **8 / 8** | `kontroll` (3×) | `vertrag` | `passwort` | <!-- lang-de -->

With 8/8 the compound decomposition is preserved (`Kampagnenkontrolle` → <!-- lang-de -->
`kampagn` + `kontroll`) and the leftovers disappear: a count on the index
gives 0 hits for `Troll` (before: 258, with no document containing the word), for // lang-de
`Ertrag` 735 (only inflections such as `Erträge`, no decomposition leftover). // lang-de

### Deviation from the plan: `dictionary_decompounder` instead of `hyphenation_decompounder`

The plan names hyphenation patterns plus a word list. Both together are not
usable with Lucene 10.6: the pattern set of German TeX hyphenation is loaded into
a `TernaryTree`, and this gives up at that amount of data.
Measured with an own check program against the Lucene classes from the
OpenSearch image, without OpenSearch in between:

| Pattern count | Result |
|---|---|
| 3.614 patterns (32 kB pattern sum) | loads |
| 3.666 patterns (32,5 kB) | `ArrayIndexOutOfBoundsException`, `TernaryTree.java:146` |
| complete set (64.959 patterns) | the same; in the running node additionally `StackOverflowError` in `TernaryTree.insert`, which terminates the node |

A larger thread stack (`-Xss16m`) changes nothing about that; the limit lies in
the data structure. Consequence: the prototype forgoes hyphenation patterns and
decomposes exclusively via the word list.

Word list (not versioned, origin and licences in `NOTICE`):

```bash
npm run analyzer:resources
```

| Source | Words |
|---|---|
| `hunspell-de-de-frami` (GPL-2 or GPL-3, stems) | 250.833 |
| `hyphen-de` (LGPL-2+, compound list) | 11.231 |
| after lowercasing and deduplication | 169.534 |

Known limit of the stem list: derived words such as `Kündigung` or // lang-de
`Passwort` are missing as an entry, because the dictionary carries only stems. // lang-de

## Index

```bash
node scripts/index-messages.ts
```

| Size | Value |
|---|---|
| Documents | 256.674 (= all indexable messages, none skipped) |
| Index size | 141,5 MB primary (six rebuilds with the same content gave 93–161 MB) |
| Initial fill | 27,4 s, 9.360 documents/s (six rebuilds: 28,8–36,4 s) |
| Alias | `rcsearch-messages` → `rcsearch-messages-v2` |

A second run picks the next free version number, builds it completely
and switches the alias only afterwards; the previous version is removed
after that. An index is never deleted before the build, and because the choice depends
on the existence of the index (not on alias membership), two
concurrent runs cannot pick the same name. The version number says nothing
about currency — the alias is authoritative.

## Baseline values

```bash
node eval/run-baseline.ts
```

Text index `msg_text` as in production (`default_language: english`). It is
created only with `--create-text-index`, because the service does not write into
the chat database. Condition for all paths: rooms `c,p,d`, no `t`, no
`_hidden: true`. Multi-word queries require **all** words in all three paths;
`$text` gets quotation marks for that, otherwise the paths would compare
different questions.

| Query | Substring | `$text` | Word boundaries |
|---|---|---|---|
| Kontrolle | 767 | 427 | 427 | <!-- lang-de -->
| Kampagne | 1.071 | 548 | 548 | <!-- lang-de -->
| Rechnung | 3.420 | 1.738 | 1.671 | <!-- lang-de -->
| Kunde | 15.732 | 4.989 | 4.980 | <!-- lang-de -->
| Vertrag | 746 | 575 | 485 | <!-- lang-de -->
| Cookie | 9.467 | 8.524 | 6.485 | <!-- lang-de -->
| Kündigung | 326 | 141 | 138 | <!-- lang-de -->
| Server | 5.831 | 4.474 | 4.354 | <!-- lang-de -->
| Passwort | 1.094 | 1.038 | 1.019 | <!-- lang-de -->
| Einsatz | 227 | 196 | 196 | <!-- lang-de -->
| Kuendigung | 4 | 1 | 1 | <!-- lang-de -->
| Rechnungen | 1.111 | 1.042 | 1.042 | <!-- lang-de -->
| Kampagnenkontrolle | 81 | 76 | 76 | <!-- lang-de -->
| Rechnung Vertrag | 88 | 100 | 27 | <!-- lang-de -->

The "Word boundaries" column: occurrences as a complete word, umlaut- and
inflection-tolerant. It is the clean reference quantity, because the pure
substring search also hits inside other words: 18 of the 326
"Kündigung" hits are in truth `Ankündigung`. // lang-de

The values of the subset are, as expected, below those of the full corpus from
the plan (Kontrolle 767 instead of 887, Kampagne 1.071 instead of 1.806), in the same // lang-de
ratio to each other — the subset behaves like production. // lang-de

## Does the analyzer lose documents?

```bash
node eval/run-coverage.ts
```

What is compared is against all messages that contain the word as a complete word,
and against the complete hit set of OpenSearch (missing IDs are
checked individually, not only the first page).

| Size | Value |
|---|---|
| lost documents over all 14 queries | **85 of 21.449 (0,4 %)** |
| largest groups | 37 for `Cookie`, 29 for `Server`, 15 for `Kunde` |
| cause of these groups | domains, host names and written-together identifiers — `cookie.newego.de`, `your-server.de`, `OtherCookies`, `exclamation:kunde`. The tokenizer keeps them together as one token, so there is no single word. |
| further cases | file names (`vertrag.pdf`) and a missing word-list entry (`Passwort:…`, `passwort` is missing as a stem) | <!-- lang-de -->
| documents that only the analyzer finds | at least 6.304 (counted up to the upper limit of 5.000 hits per query, so a lower bound) |

The losses are not an error of the search, but of the word-boundary definition
or of the word list. Whoever wants to close them treats domains and
file paths separately when indexing and completes the stem list — both
phase 1.

## Precision@10 — the leading metric

```bash
node eval/run-opensearch.ts && node eval/compare.ts
```

Precision@10 is the share of the first ten hits that contain the search word as a
complete word — regardless of case, of the
umlaut spelling (ä/ae, ß/ss) and of the usual inflection endings (`e`, `en`, // lang-de
`er`, `em`, `es`, `n`, `s`, `nen`). What is checked is `msg`, `att_text` and
`file_names`. Compounds (`Kampagnenkontrolle` for // lang-de
`Kontrolle`) and other words that contain the search word do not count as hits (`Ankündigung` for // lang-de
`Kündigung`); a form with a/o/u instead of the umlaut does not count either, otherwise // lang-de
"Bär" would equal "Bar". The definition stands as a test in `test/relevance.test.ts`. // lang-de

| Query | `$text` | OpenSearch |
|---|---|---|
| Kontrolle | 1,00 | 1,00 | <!-- lang-de -->
| Kampagne | 1,00 | 1,00 | <!-- lang-de -->
| Rechnung | 1,00 | 1,00 | <!-- lang-de -->
| Kunde | 1,00 | 1,00 | <!-- lang-de -->
| Vertrag | 1,00 | 1,00 | <!-- lang-de -->
| Cookie | 1,00 | 1,00 | <!-- lang-de -->
| Kündigung | 1,00 | 1,00 | <!-- lang-de -->
| Server | 1,00 | 1,00 | <!-- lang-de -->
| Passwort | 1,00 | 1,00 | <!-- lang-de -->
| Einsatz | 1,00 | 1,00 | <!-- lang-de -->
| Kuendigung | 1,00 | 0,80 | <!-- lang-de -->
| Rechnungen | 1,00 | 1,00 | <!-- lang-de -->
| Kampagnenkontrolle | 1,00 | 1,00 | <!-- lang-de -->
| Rechnung Vertrag | 0,90 | 1,00 | <!-- lang-de -->
| **Mean** | **0,993** | **0,986** |

The two deviations are explainable and not the analyzer's fault:
for `Kuendigung` the OpenSearch hits contain forms such as // lang-de
`Kündigungsfristen`; the analyzer finds that document correctly, the definition // lang-de
counts it away. For `Rechnung Vertrag` `$text` loses one place because one // lang-de
hit contains only one of the two words. // lang-de

### Query used for the measurement

`eval/support.ts` (`messageQuery`), four clauses, OR-combined:
`msg.exact` with weight 4 (whole word), `msg` with 1 (inflection, compounds),
`att_text` with 0,5 (attachment texts), `file_names` with 0,5 (file names); all with
`operator: and`. The weighting is necessary because the analyzer also hits word
parts: with an equal weight `Passwort` found every message with "Wort" // lang-de
(13.830 instead of 1.094). `$text` and the substring search have no counterpart to
this weighting; the comparison is in that respect in favour of OpenSearch, and the
numbers are to be read with corresponding caution.

In addition, for completeness: Recall@200 against the full corpus
OpenSearch 0,3578, `$text` 0,3237; recall@10 against the substring set
OpenSearch 0,0623, `$text` 0,0436, substring baseline 0,0980.

**Recall@10 against the substring set is no usable leading metric**: with 767 to
15.732 expected hits and ten places every search path reaches at most
10/|GT|, and the difference stems solely from `Kuendigung`, where the // lang-de
equivalence of `Kuendigung` and `Kündigung` is counted as an error. The // lang-de
number is here because the plan names it as a criterion. Against the text index that
actually searches in production, OpenSearch is ahead with 0,0623 against 0,0436.

## Compounds: hit counts per query variant

A query such as `Kampagnenkontrolle` is decomposed into its parts in the analyzer; // lang-de
that way it also finds messages that contain only "Kampagne" *or* only "Kontrolle". // lang-de
How strongly that inflates the hit set is shown by the comparison of three
query variants (all against the index, condition as in the measurement run):

| Query | only `msg.exact` | `msg` AND all parts | combined (measured) | Word-boundary hits |
|---|---|---|---|---|
| Kampagnenkontrolle | 76 | 2.014 | 2.076 | 76 | <!-- lang-de -->
| Rechnung Vertrag | 27 | 103 | 105 | 27 | <!-- lang-de -->
| Passwort | 1.018 | 1.114 | 1.192 | 1.019 | <!-- lang-de -->

Recommendation for phase 1, not decided here: the exact subfield meets the
searched word sequence almost without loss (76 of 76, 27 of 27, 1.018 of 1.019)
and belongs in the query as its own, highly weighted stage — as it already
happens here with `boost: 4`. Whoever displays the hit count as a number
("2.076 Treffer") should name the exact stage for compounds, otherwise // lang-de
the display promises more than the person means. The ranking is untouched by that:
precision@10 = 1,00 for `Kampagnenkontrolle`. // lang-de

## Response time

```bash
node eval/run-opensearch.ts     # 14 queries × 20 rounds = 280 measurements
```

| Percentile | Value |
|---|---|
| p50 | 5,5 ms |
| p95 | 8,9 ms |
| Maximum | 66,7 ms |

Target from the plan: p95 at most 300 ms. Reached by a wide margin.

## Go/no-go

The plan's abort criterion reads: recall@10 below the substring baseline =
no-go. It has two reference quantities, and they come out differently:

| Comparison | OpenSearch | Reference | Result |
|---|---|---|---|
| against the substring set | 0,0623 | 0,0980 | criterion not met |
| against the production text index (`msg_text`) | 0,0623 | 0,0436 | criterion met |

The first comparison is methodologically unusable: the substring set is the
ground truth, so the substring search evaluates itself there, and its value
0,0980 is nothing more than Σ min(10,|GT|)/|GT|. Every ranker reaches this
maximum only if its first ten hits are exclusively substring hits
— that is, exactly when it does not use the improvement. The second comparison is
the meaningful one: against the search that runs in production today, OpenSearch
is clearly ahead at recall@10 (0,0623 against 0,0436), practically level at
precision@10 (0,986 against 0,993) and ahead at recall@200
(0,3578 against 0,3237).

Three errors of earlier versions of this report, all fixed and named here:
in the baseline run the ground truth was capped at 200 hits (arbitrary
sample), the recall number reported as "$text" was in truth the
self-evaluation of the substring set, and the decomposition threshold was chosen
too low, so that words such as "Troll" had thousands of hits without occurring in a
document.

The findings that hold:

- **Precision@10 0,986 against 0,993 of the text index** — practically level, the
  two deviations are named.
- **Little loss:** 85 of 21.449 word-boundary hits (0,4 %), predominantly
  domains and written-together identifiers that form no word of their own.
- **More found:** at least 6.304 messages that the substring does not
  find — inflection, compounds, ASCII spelling (`Kuendigung` finds 319 instead of // lang-de
  4). // lang-de
- **Fast:** p95 8,9 ms against a target of 300 ms.
- **Reproducible:** environment, import, index and measurement each with one command;
  42 tests run green, `tsc --noEmit` is clean.

Recommendation: **Go.** Compared with the search running today, OpenSearch is better at
recall and coverage and practically level at precision; the
literal criterion against the substring set it misses for the structural reason
named above, not because of a deficiency of the search. The condition remains to replace
the question set with real queries with a known target and to check the
precision again afterwards. That decision belongs to the client; it
has been reported to the orchestrator.

## Open items

- 50 real search queries with a known target are still missing; without them
  every relevance statement remains a lower bound.
- Complete the stem list (derived forms such as `Kündigung`, `Passwort`), so that // lang-de
  compounds with such heads are decomposed. // lang-de
- Treat domains, file paths and written-together identifiers separately when
  indexing, so that they do not disappear as one token.
- Hyphenation patterns stay unused as long as Lucene's `TernaryTree` does not
  carry the German pattern set.
- Present in the mapping but not queried: `msg.prefix` (type-ahead search),
  `u_name.text`, `u_username.text` (author search). Deliberately open, because not
  part of this measurement.
- The index is a prototype: no change streams, no access protection, no
  filter fields in the query — phase 1 and later.
