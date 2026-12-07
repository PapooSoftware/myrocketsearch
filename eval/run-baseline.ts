// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Baseline values from MongoDB (task 0.1, step 3 of the plan): Rocket.Chat's
 * English text index ($text) and the substring search (RegExp).
 *
 * Both run on the same corpus as the OpenSearch index: only rooms of the
 * released types, without system messages (no field t) and without
 * edit states (_hidden). The hits of the substring search are at the same time
 * the provisional ground truth (see eval/queries.yaml).
 *
 *   node eval/run-baseline.ts [--limit 200] [--room-types c,p]
 */

import { MongoClient } from "mongodb";
import { mongoDb, mongoUrl } from "../lib/config.ts";
import type { RcMessage, RcRoom } from "../src/index/transform.ts";
import { evaluate } from "./evaluate.ts";
import type { QueryOutcome } from "./evaluate.ts";
import { escapeRegExp, loadQueries, writeResult } from "./support.ts";

const TEXT_INDEX_NAME = "msg_text";

function argValue(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index === -1 ? undefined : argv[index + 1];
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const limit = Number(argValue(argv, "--limit") ?? 200);
  const roomTypes = (argValue(argv, "--room-types") ?? process.env.MRS_ROOM_TYPES ?? "c,p,d").split(",");

  const client = new MongoClient(mongoUrl);
  await client.connect();
  try {
    const db = client.db(mongoDb);
    const rooms = await db
      .collection<RcRoom>("rocketchat_room")
      .find({ t: { $in: roomTypes }, encrypted: { $ne: true } }, { projection: { _id: 1 } })
      .toArray();
    const roomIds = rooms.map((room) => room._id);
    const baseFilter = { t: { $exists: false }, _hidden: { $ne: true }, rid: { $in: roomIds } };

    const messageCount = await db.collection<RcMessage>("rocketchat_message").countDocuments(baseFilter);
    const roomCount = roomIds.length;

    const indexStarted = Date.now();
    const existingIndexes = await db.collection<RcMessage>("rocketchat_message").indexes();
    const hasTextIndex = existingIndexes.some((index) => index.name === TEXT_INDEX_NAME);
    if (!hasTextIndex) {
      // The service never writes into Rocket.Chat's database (global
      // constraints). So create it only on explicit instruction.
      if (!argv.includes("--create-text-index")) {
        throw new Error(
          `The text index ${TEXT_INDEX_NAME} is missing. Create it with --create-text-index (write access to the chat database), or use a copy that already has the index.`,
        );
      }
      // As in production: the English default analyzer, name msg_text.
      await db.collection<RcMessage>("rocketchat_message").createIndex(
        { msg: "text" },
        { name: TEXT_INDEX_NAME, default_language: "english" },
      );
    }
    const indexSeconds = hasTextIndex ? 0 : (Date.now() - indexStarted) / 1000;

    const { queries, provisional } = await loadQueries();
    const regexOutcome = new Map<string, QueryOutcome>();
    const textOutcome = new Map<string, QueryOutcome>();
    const counts: Array<{ id: string; query: string; regexTotal: number; textTotal: number }> = [];

    for (const query of queries) {
      // Multi-word queries: the substring baseline requires every word as a
      // substring, otherwise it would find only the literal word order for
      // "Rechnung Vertrag" and would be useless as ground truth. // lang-de
      const words = query.query.split(/\s+/).filter(Boolean);
      const substringFilter = {
        ...baseFilter,
        ...(words.length === 1
          ? { msg: new RegExp(escapeRegExp(words[0] as string), "i") }
          : { $and: words.map((word) => ({ msg: new RegExp(escapeRegExp(word), "i") })) }),
      };
      // The ground truth is the COMPLETE substring set. A truncated
      // list (an earlier version: .limit(limit)) would be an
      // arbitrary sample — no search path can know which 200 of
      // 3.420 hits those are, and recall@10 would be meaningless.
      // Mongo evaluates $text as OR. The substring baseline however requires all
      // words — without quotation marks the two paths compared
      // different questions ("Rechnung Vertrag": 2.278 versus 88 hits). // lang-de
      const textSearch = words.map((word) => `"${word}"`).join(" ");

      const regexDocs = await db
        .collection<RcMessage>("rocketchat_message")
        .find(substringFilter, { projection: { _id: 1 } })
        .toArray();
      const regexTotal = regexDocs.length;

      const textDocs = await db
        .collection<RcMessage>("rocketchat_message")
        .find({ ...baseFilter, $text: { $search: textSearch } }, { projection: { _id: 1, score: { $meta: "textScore" } } })
        .sort({ score: { $meta: "textScore" } })
        .limit(limit)
        .toArray();
      const textTotal = await db
        .collection<RcMessage>("rocketchat_message")
        .countDocuments({ ...baseFilter, $text: { $search: textSearch } });

      const regexIds = regexDocs.map((doc) => doc._id);
      const textIds = textDocs.map((doc) => doc._id);
      // Ground truth = all substring hits; the substring search path itself
      // returns only the first page, otherwise it would compare against itself at
      // full length and be artificially perfect.
      regexOutcome.set(query.id, { expected: regexIds, retrieved: regexIds.slice(0, limit) });
      textOutcome.set(query.id, { expected: regexIds, retrieved: textIds });
      counts.push({ id: query.id, query: query.query, regexTotal, textTotal });
      process.stderr.write(`  ${query.id} ${query.query}: substring ${regexTotal}, text index ${textTotal}\n`);
    }

    const at10 = { text: evaluate(textOutcome, 10), regex: evaluate(regexOutcome, 10) };
    const atLimit = { text: evaluate(textOutcome, limit), regex: evaluate(regexOutcome, limit) };

    const path = await writeResult("baseline.json", {
      generatedAt: new Date().toISOString(),
      provisional,
      limit,
      roomTypes,
      roomCount,
      messageCount,
      textIndex: { name: TEXT_INDEX_NAME, language: "english", existedBefore: hasTextIndex, buildSeconds: indexSeconds },
      counts,
      text: { recallAt10: at10.text.recallAtK, mrrAt10: at10.text.mrr, recallAtLimit: atLimit.text.recallAtK },
      regex: { recallAt10: at10.regex.recallAtK, mrrAt10: at10.regex.mrr, recallAtLimit: atLimit.regex.recallAtK },
      outcomes: { text: Object.fromEntries(textOutcome), regex: Object.fromEntries(regexOutcome) },
    });

    console.log(`Corpus: ${roomCount} rooms, ${messageCount} visible messages`);
    if (indexSeconds > 0) console.log(`Text index ${TEXT_INDEX_NAME} created: ${indexSeconds.toFixed(1)} s`);
    console.log("");
    console.log("id   Query                 Substring       Text");
    for (const row of counts) {
      console.log(`${row.id}  ${row.query.padEnd(20)} ${String(row.regexTotal).padStart(10)}  ${String(row.textTotal).padStart(9)}`);
    }
    console.log("");
    console.log(`Recall@10 (ground truth = substring): text index ${at10.text.recallAtK.toFixed(4)}, substring ${at10.regex.recallAtK.toFixed(4)}`);
    console.log(`MRR@10:                               text index ${at10.text.mrr.toFixed(4)}, substring ${at10.regex.mrr.toFixed(4)}`);
    console.log(`Recall@${limit}:                           text index ${atLimit.text.recallAtK.toFixed(4)}, substring ${atLimit.regex.recallAtK.toFixed(4)}`);
    console.log(`Results: ${path}`);
  } finally {
    await client.close();
  }
}

await main();
