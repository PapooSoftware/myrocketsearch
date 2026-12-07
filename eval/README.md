# Relevance measurement

Answers the abort question from the plan: does OpenSearch with the German
analyzer find at least as many of the relevant messages as MongoDB's substring
search — and fast enough?

## Question set

`queries.yaml` contains fourteen queries. It is **provisional**: the fifty
real search queries of the team with a known target are not yet available. Until
then the ground truth for a query is the set of messages that the
substring search finds on the same corpus. That is a lower bound: the
German analyzer additionally finds word forms and compounds that do not
occur in the substring. Such hits are unverified, not wrong. As soon as real
queries are available, `expected_ids` is filled and `provisional: false`
is set; the format takes them unchanged. IDs do not belong in the repository
— they stay in `.yesmem/tmp/` or are pointed at a file outside the
project.

## Metrics

The leading metric is **precision@10**: the share of the first ten hits that contain
the search word as a complete word — regardless of case,
umlaut spelling (ä/ae, ß/ss) and the usual <!-- lang-de -->
inflection endings. Compounds and other words that contain the search word
do not count as hits. The definition is implemented in `support.ts`
(`matchesWordBoundary`) and pinned down in `test/relevance.test.ts`.

**Recall@k against the substring set** (`evaluate.ts`) is reported
additionally, but is no good leading metric: with thousands of expected hits and
ten places every search path reaches at most 10/|GT|, and because every literal
hit counts as relevant, all paths sit at that upper bound. The number is in
the report because the plan names it.

`evaluate(results, k)` returns `recallAtK` and `mrr`, both related to the same
k window so that they do not evaluate different excerpts.

## Runs

```bash
node eval/run-baseline.ts     # MongoDB: $text (msg_text, English) and RegExp
node eval/run-opensearch.ts   # OpenSearch via the rcsearch-messages alias
node eval/run-coverage.ts     # coverage: what does the analyzer no longer find?
node eval/compare.ts          # precision@10 and hit counts per query variant
```

`run-baseline.ts` creates the text index `msg_text` only with
`--create-text-index` — otherwise the run would abort with a hint, because the
service does not write into the chat database. All runs are limited to rooms of the
types `c,p,d` (changeable via `--room-types`), to messages without field `t` and without
`_hidden: true`. Multi-word queries require all words in every path.

`run-opensearch.ts` requires `run-baseline.ts`, because it takes the ground truth
from there, and aborts when a query from `queries.yaml` is missing there.
The response time is collected over several rounds per query (`--rounds`,
default 20).

Result files contain message IDs, are written with mode 0600
and live under `.yesmem/tmp/` (see `.gitignore`). The report with all the
numbers is in `REPORT.md`.
