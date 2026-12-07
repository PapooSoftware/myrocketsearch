// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Coverage check: does the German analyzer lose messages that contain the
 * searched word as a whole word?
 *
 * The substring search is no use for that — it also matches inside other words
 * ("sign" in "design"). This check therefore compares against a
 * word-boundary-aware search (\b) and sets the complete result set of OpenSearch
 * against it. Lost documents are an exclusion criterion; additional hits of the
 * analyzer (inflection, compounds) are wanted and reported in a column of their
 * own.
 *
 *   node eval/run-coverage.ts [--os-limit 5000]
 */

import { Client } from "@opensearch-project/opensearch";
import { MongoClient } from "mongodb";
import { indexAlias, mongoDb, mongoUrl, openSearchUrl } from "../lib/config.ts";
import type { RcMessage } from "../src/index/transform.ts";
import { escapeRegExp, loadQueries, messageQuery, writeResult } from "./support.ts";

function argValue(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index === -1 ? undefined : argv[index + 1];
}

interface Row {
  id: string;
  query: string;
  substring: number;
  wordBoundary: number;
  openSearch: number;
  lost: number;
  lostIds: string[];
  analyzerOnly: number;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const osLimit = Number(argValue(argv, "--os-limit") ?? 5000);
  const roomTypes = (argValue(argv, "--room-types") ?? process.env.MRS_ROOM_TYPES ?? "c,p,d").split(",");

  const mongo = new MongoClient(mongoUrl);
  const os = new Client({ node: openSearchUrl });
  await mongo.connect();

  try {
    const db = mongo.db(mongoDb);
    const rooms = await db
      .collection<{ _id: string }>("rocketchat_room")
      .find({ t: { $in: roomTypes }, encrypted: { $ne: true } }, { projection: { _id: 1 } })
      .toArray();
    const roomIds = rooms.map((room) => room._id);
    const baseFilter = { t: { $exists: false }, _hidden: { $ne: true }, rid: { $in: roomIds } };

    const { queries } = await loadQueries();
    const rows: Row[] = [];

    for (const query of queries) {
      const words = query.query.split(/\s+/).filter(Boolean);
      const escaped = escapeRegExp(query.query);
      // One substring pattern per word with AND: the whole word sequence as a
      // single pattern would find the literal order only, 0 instead of 88 for
      // "Rechnung Vertrag". // lang-de
      const substringFilter =
        words.length === 1
          ? { ...baseFilter, msg: new RegExp(escaped, "i") }
          : { ...baseFilter, $and: words.map((word) => ({ msg: new RegExp(escapeRegExp(word), "i") })) };
      const substringIds = await db
        .collection<RcMessage>("rocketchat_message")
        .find(substringFilter, { projection: { _id: 1 } })
        .toArray();
      // Word boundaries per word: around the whole word sequence, \b would be a
      // pattern that never matches, 0 instead of 88 hits for
      // "Rechnung Vertrag". // lang-de
      const wordFilters = words.map((word) => ({
        msg: new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(word)}(?![\\p{L}\\p{N}_])`, "iu"),
      }));
      const wordIds = await db
        .collection<RcMessage>("rocketchat_message")
        .find(
          wordFilters.length === 1
            ? { ...baseFilter, ...(wordFilters[0] as object) }
            : { ...baseFilter, $and: wordFilters },
          { projection: { _id: 1 } },
        )
        .toArray();
      const wordSet = new Set(wordIds.map((doc) => doc._id));

      // Complete result set of OpenSearch (up to the limit).
      const wordQuery = messageQuery(query.query);
      const response = await os.search({
        index: indexAlias,
        body: { size: osLimit, _source: ["id"], track_total_hits: true, query: wordQuery },
      });
      const body = response.body as { hits: { total: { value: number }; hits: Array<{ _source: { id: string } }> } };
      const osIds = new Set(body.hits.hits.map((hit) => hit._source.id));

      // What does not stand in the first osLimit places is not automatically
      // lost — it may lie further back. Therefore the missing IDs are checked
      // one by one against the same query.
      const missingIds = [...wordSet].filter((id) => !osIds.has(id));
      let lostIds: string[] = [];
      if (missingIds.length > 0) {
        const check = await os.search({
          index: indexAlias,
          body: {
            size: missingIds.length,
            _source: ["id"],
            query: { bool: { must: [{ ids: { values: missingIds } }, wordQuery] } },
          },
        });
        const matched = new Set(
          (check.body as { hits: { hits: Array<{ _source: { id: string } }> } }).hits.hits.map((hit) => hit._source.id),
        );
        lostIds = missingIds.filter((id) => !matched.has(id));
      }

      const substringSet = new Set(substringIds.map((doc) => doc._id));
      const analyzerOnly = [...osIds].filter((id) => !substringSet.has(id)).length;

      rows.push({
        id: query.id,
        query: query.query,
        substring: substringIds.length,
        wordBoundary: wordSet.size,
        openSearch: body.hits.total.value,
        lost: lostIds.length,
        lostIds: lostIds.slice(0, 20),
        analyzerOnly,
      });
      process.stderr.write(`  ${query.id} ${query.query}: lost ${lostIds.length}\n`);
    }

    const path = await writeResult("coverage.json", { generatedAt: new Date().toISOString(), osLimit, rows });

    console.log("id   query                  substring  word bounds  OpenSearch  lost  analyzer-only");
    for (const row of rows) {
      console.log(
        `${row.id}  ${row.query.padEnd(20)} ${String(row.substring).padStart(11)} ${String(row.wordBoundary).padStart(12)} ${String(row.openSearch).padStart(11)} ${String(row.lost).padStart(9)} ${String(row.analyzerOnly).padStart(13)}`,
      );
    }
    const totalLost = rows.reduce((sum, row) => sum + row.lost, 0);
    const queriesWithLoss = rows.filter((row) => row.lost > 0).length;
    const totalAnalyzerOnly = rows.reduce((sum, row) => sum + row.analyzerOnly, 0);
    console.log("");
    console.log(`lost documents in total: ${totalLost} (queries with a loss: ${queriesWithLoss}/${rows.length})`);
    console.log(`the analyzer alone finds: ${totalAnalyzerOnly} documents (inflection, compounds, umlaut spelling)`);
    console.log(`results: ${path}`);
  } finally {
    await mongo.close();
  }
}

await main();
