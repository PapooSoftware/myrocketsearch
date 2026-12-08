// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Change stream of the indexer.
 *
 * Handles inserts, updates and deletes from `rocketchat_message` and
 * `rocketchat_room`. The resume token is written to SQLite after every event,
 * and a restart continues there. If the token has expired (the oplog does not
 * reach that far back), a new index is built and the alias is only moved
 * afterwards — the search keeps running.
 *
 * The stream never writes to the Rocket.Chat database (global constraints). It
 * detects room renames from its own room memory, not from pre-images: that
 * would require `changeStreamPreAndPostImages` in the Rocket.Chat database, and
 * that would be a write access.
 */

import { Client as OpenSearchClient } from "@opensearch-project/opensearch";
import type { Db, Document, MongoClient, Timestamp } from "mongodb";
import type { Settings } from "../config/settings.ts";
import type { SettingsStore } from "../config/store.ts";
import { aliasHolders, swapAlias } from "./alias.ts";
import { runBackfill } from "./backfill.ts";
import { claimBuild, readBuildProgress, type BuildLease } from "./build.ts";
import { EXTRACT_LIVE_TIMEOUT_MS } from "./extract.ts";
import { fileIdsOf, fileTextFields, fileTextForUpload, loadUpload, ocrLanguageFor, rcLanguage } from "./filetext.ts";
import { createIndex, codeTokenFieldsMapped, contentFieldsMapped, fileIdFieldMapped, mentionFieldsMapped, nextIndexVersion, resourcesPresent, roomFieldsMapped } from "./mapping.ts";
import { indexSettingsFor, MESSAGE_COLLECTION, roomIsIndexable, ROOM_COLLECTION, RoomDirectory } from "./rooms.ts";
import { toIndexDoc, roomDescriptionOf, roomTopicOf, type RcMessage, type RcRoom } from "./transform.ts";

export const RESUME_KEY = "stream.resumeToken";
export const LAST_EVENT_KEY = "stream.lastEventAt";
export const LAST_ERROR_KEY = "stream.lastError";

/** How often an expired token may trigger a rebuild in a row. */
export const MAX_CONSECUTIVE_REBUILDS = 3;
/** How often an ordinary error (network, timeout) is retried. */
export const MAX_TRANSIENT_ERRORS = 3;

/** Cluster time of the database, for `startAtOperationTime` after a rebuild. */
async function currentOperationTime(db: Db): Promise<Timestamp | undefined> {
  try {
    const hello = await db.command({ hello: 1 });
    return (hello as { operationTime?: Timestamp }).operationTime;
  } catch {
    return undefined;
  }
}

export interface StreamEventSummary {
  collection: string;
  operation: string;
  id?: string;
}

export interface StreamDeps {
  mongo: MongoClient;
  os: OpenSearchClient;
  settings: Settings;
  store: SettingsStore;
  /** Target index; without a value the index the alias currently serves. */
  index?: string;
  /** Rebuild on an invalid token; without a value it is carried out itself. */
  rebuild?: () => Promise<string>;
  onChange?: (event: StreamEventSummary) => void;
  /** Reports extraction findings and failures; operation sees them in the log. */
  report?: (message: string, error?: unknown) => void;
}

export interface StreamHandle {
  readonly index: string;
  /**
   * The index the stream writes to. It is known late when the first index has to
   * be built first (K-100): callers that need the name wait here instead of
   * polling `index`.
   */
  readonly ready: Promise<string>;
  /**
   * Resolves once the change stream is open — or once the indexer gave up. A
   * caller that reports "the indexer is streaming" or writes a message it wants
   * the stream to see waits here: events written before the stream opens are not
   * seen (docs/install.md names that window).
   */
  readonly live: Promise<void>;
  readonly closed: Promise<void>;
  lastError(): Error | undefined;
  close(): Promise<void>;
}

/** Errors that mean "the token is no longer usable", and no others. */
export function isResumeTokenError(error: unknown): boolean {
  const code = (error as { code?: number }).code;
  const message = String((error as Error)?.message ?? "");
  return (
    code === 260 || // ChangeStreamHistoryLost
    code === 280 || // ChangeStreamFatalError
    code === 286 || // ChangeStreamHistoryLost (older drivers)
    /resume token|resumeToken|ChangeStreamHistoryLost|Invalid resume/i.test(message)
  );
}

/** How often a waiting process checks whether the alias exists by now. */
export const FIRST_BUILD_POLL_MS = 1_000;
/** How long a waiting process leaves another build. */
export const FIRST_BUILD_TIMEOUT_MS = 30 * 60_000;
/** Interval of the progress report to the lease and to the log. */
const BUILD_PROGRESS_MS = 2_000;

/**
 * The holder that takes precedence over an own build.
 *
 * If a build is superseded during the fill (stale heartbeat), the new run may
 * already be finished. A second swap would throw the search back to an older
 * state. `undefined` means: swap.
 */
export function holderOverBuild(holder: string | undefined, built: string): string | undefined {
  return holder !== undefined && holder !== built ? holder : undefined;
}

/**
 * The part of a change stream event the indexer needs. The driver types events
 * as a wide union (up to `invalidate`, which carries neither `ns` nor
 * `documentKey`); the `$match` on `ns.coll` only lets the two collections
 * through.
 */
interface RelevantChange {
  operationType: string;
  ns?: { db: string; coll: string };
  documentKey?: Document;
  fullDocument?: Document | null;
  /** Resume token of the event. */
  _id?: unknown;
}

export async function startStream(deps: StreamDeps, resumeToken?: string): Promise<StreamHandle> {
  const { mongo, os, settings, store } = deps;
  const db = mongo.db(settings.mongo.db);
  const rooms = new RoomDirectory(db);
  const indexSettings = indexSettingsFor(settings);

  // K-043: contents of uploaded files. Without an address the extraction stays
  // off and the indexer behaves as before. The language is read once and
  // reported, not determined anew per file.
  const extractEndpoint = settings.index.extractUrl;
  const ocrLanguage =
    extractEndpoint.length > 0 ? ocrLanguageFor(await rcLanguage(db, deps.report), settings.index.ocrLanguages) : "";

  /**
   * Reports whether the index carries the fields of the more recent cards. The
   * checks only run once the target index exists (K-100): before the first
   * build there is none they could read.
   */
  const reportIndexShape = async (index: string): Promise<void> => {
    if (extractEndpoint.length > 0) {
      deps.report?.(`file contents: extraction via ${extractEndpoint}, text recognition ${ocrLanguage}`);
      // An index from before K-043 does not have the fields with a language
      // analyzer (K-096); the content would then only be findable verbatim.
      if (!(await contentFieldsMapped(os, index))) {
        deps.report?.("index without content fields (file_text): a rebuild with the current mapping is needed");
      }
    }
    // K-047: room topic and description. An index from before that would get
    // the fields dynamically and without an analyzer; the search would then find
    // the topic only verbatim. The check applies regardless of file extraction.
    if ((await roomFieldsMapped(os, index)) === false) {
      deps.report?.("index without room fields (room_topic): a rebuild with the current mapping is needed");
    }
    // K-059: mentions. Without the keyword field it is created dynamically as
    // `text`; `mentions:name` would then only match by chance. The reindex is
    // the operator's business, the indexer only reminds of it.
    if ((await mentionFieldsMapped(os, index)) === false) {
      deps.report?.("index without mention fields (mention_usernames): a rebuild with the current mapping is needed");
    }
    // K-071: code strings. Without the field it is created dynamically with the
    // standard analyzer; `<?php` would fall apart into `php` there and match
    // thousands of messages. The reindex is the operator's business.
    if ((await codeTokenFieldsMapped(os, index)) === false) {
      deps.report?.("index without a field for code strings (code_tokens): a rebuild with the current mapping is needed");
    }
    // K-090: file identifier for the image preview. Without a reindex only the
    // documents written since the deployment carry the field: the same search
    // then shows some of the images with a preview and the others without, and
    // nobody sees why. The ALIAS is checked, not the resolved index — an alias
    // can span several indices, and each of them must carry the field. The
    // reindex is the operator's business.
    if ((await fileIdFieldMapped(os, deps.index ?? deps.settings.index.alias)) === false) {
      deps.report?.("index without a file identifier (file_id): a rebuild with the current mapping is needed");
    }
  };

  /**
   * Already extracted content per file; `null` means "no text". The cache saves
   * the extraction when the same message is written again (edit, room rename),
   * and keeps it out of the event stream on a reindex.
   */
  const fileTexts = new Map<string, string | null>();
  const MAX_CACHED_FILES = 500;

  const fileTextOf = async (message: RcMessage): Promise<string | undefined> => {
    if (extractEndpoint.length === 0) return undefined;
    const texts: string[] = [];
    for (const fileId of fileIdsOf(message)) {
      if (!fileTexts.has(fileId)) {
        try {
          const upload = await loadUpload(db, fileId);
          if (upload === undefined) {
            fileTexts.set(fileId, null);
          } else {
            const outcome = await fileTextForUpload({
              db,
              upload,
              endpoint: extractEndpoint,
              language: ocrLanguage,
              timeoutMs: EXTRACT_LIVE_TIMEOUT_MS,
              report: deps.report,
            });
            fileTexts.set(fileId, outcome.text ?? null);
            // Reason only once per file: the cache keeps the result.
            if (outcome.reason !== undefined) deps.report?.(`file content ${fileId}: ${outcome.reason}`);
          }
        } catch (error) {
          // A failure while reading the upload must not end the event stream;
          // the message stays findable via name and description.
          deps.report?.(`file content ${fileId} not determinable`, error);
          fileTexts.set(fileId, null);
        }
        while (fileTexts.size > MAX_CACHED_FILES) {
          const oldest = fileTexts.keys().next().value;
          if (oldest === undefined) break;
          fileTexts.delete(oldest);
        }
      }
      const text = fileTexts.get(fileId);
      if (typeof text === "string" && text.length > 0) texts.push(text);
    }
    return texts.length > 0 ? texts.join("\n\n") : undefined;
  };

  /**
   * Target index. If it is not fixed, this process builds it (K-100) — see
   * `ensureTarget`.
   */
  let target = deps.index ?? "";
  let closed = false;
  let stop: (() => void) | undefined;
  let fatal: Error | undefined;
  let activeStream: { close(): Promise<void> } | undefined;
  let consecutiveRebuilds = 0;
  /** Rooms that have already been cleaned up as not indexable. */
  const pruned = new Set<string>();
  let aliasCheckedAt = 0;
  /** The target index as soon as it exists; `handle.ready` waits for it. */
  let readyResolve: (index: string) => void = () => undefined;
  const ready = new Promise<string>((resolve) => {
    readyResolve = resolve;
  });
  /** The stream is open; `handle.live` waits for that. */
  let liveResolve: () => void = () => undefined;
  const live = new Promise<void>((resolve) => {
    liveResolve = resolve;
  });

  const done = new Promise<void>((resolve) => {
    stop = resolve;
  });

  /**
   * Follow the target index with the alias. A second process may run `rebuild`
   * or `swap`; without this check the stream would write to the old index
   * forever and the search over the alias would never see new messages. A
   * one-second interval would be load without benefit; ten seconds are fast
   * enough for a rebuild.
   */
  const refreshTarget = async (): Promise<void> => {
    if (deps.index) return; // fixed target index, intended by the caller
    if (Date.now() - aliasCheckedAt < 10_000) return;
    aliasCheckedAt = Date.now();
    try {
      const holders = await aliasHolders(os, settings.index.alias);
      const holder = holders[0];
      if (holder && holder !== target) target = holder;
    } catch {
      // The alias query failed: keep writing to the known index, the next
      // interval tries again.
    }
  };

  /**
   * The running build of this process, for `close()`: a stopped process should
   * release its lease instead of making the next start wait five minutes.
   */
  let activeLease: BuildLease | undefined;

  /** Fills a new index; this step does not touch the alias. */
  const buildInto = async (
    index: string,
    onProgress?: (progress: { indexed: number; total: number }) => void,
  ): Promise<Awaited<ReturnType<typeof runBackfill>>> =>
    runBackfill({ mongo, os, settings, index, ...(onProgress === undefined ? {} : { onProgress }) });

  /**
   * Waits while another process is building. Returns the alias once it exists,
   * or `null` if the other one has lost its heartbeat (then this process may
   * take over).
   */
  const waitForOtherBuild = async (): Promise<string | null> => {
    deps.report?.("Another process is building an index; waiting for its alias.");
    let aliveAt = Date.now();
    while (!closed) {
      await new Promise((resolve) => setTimeout(resolve, FIRST_BUILD_POLL_MS));
      const holder = (await aliasHolders(os, settings.index.alias))[0];
      if (holder !== undefined) return holder;
      if ((await readBuildProgress(os, settings.index.alias)) !== null) {
        aliveAt = Date.now();
        continue;
      }
      // Without a heartbeat the other run is gone: take over the lease.
      return null;
    }
    return null;
  };

  /**
   * Rebuild after an expired resume token. Takes the same lease as the first
   * build: a manual `rebuild` or the administration's rebuild must not create a
   * second index for the same state alongside it.
   */
  const rebuild = async (): Promise<string> => {
    if (deps.rebuild) return deps.rebuild();
    // Loop instead of recursion: if another process takes over and dies, the
    // lease is claimed again — without stacking calls.
    for (;;) {
      if (closed) throw new Error("The indexer was stopped before the rebuild could start.");
      const lease = await claimBuild(os, settings.index.alias);
      if (lease === null) {
        const holder = await waitForOtherBuild();
        if (holder !== null) return holder;
        continue;
      }
      activeLease = lease;
      try {
        const version = await nextIndexVersion(os, settings.index.alias);
        const next = await createIndex({
          client: os,
          alias: settings.index.alias,
          version,
          lang: settings.index.language,
        });
        await lease.update({ index: next, stage: "backfill" });
        await buildInto(next);
        await lease.update({ stage: "swap", index: next });
        await swapAlias(os, settings.index.alias, next);
        return next;
      } finally {
        await lease.release();
        activeLease = undefined;
      }
    }
  };

  /**
   * One build attempt for the first index (K-100). `null` means: another
   * process holds the lease and builds itself.
   *
   * The same path as `rebuild` — create, fill, swap the alias — so that there
   * is no second build path. Progress goes to the log and to the lease; the
   * status card and the search read it there.
   */
  const buildFirstIndex = async (): Promise<string | null> => {
    if (deps.rebuild) return deps.rebuild();
    const lease = await claimBuild(os, settings.index.alias);
    if (lease === null) return null;
    activeLease = lease;
    // A slow block must not let the lease go stale while it runs: the interval
    // keeps the heartbeat fresh, independent of the progress.
    const heartbeat = setInterval(() => void lease.update({}), 30_000);
    heartbeat.unref?.();
    try {
      if (!(await resourcesPresent(settings.index.language))) {
        throw new Error(
          `The analyzer "${settings.index.language}" needs the word list under opensearch/resources/${settings.index.language}, ` +
            "and it is missing. The one-shot service analyzer-resources creates it on start; see docs/install.md, appendix A.",
        );
      }
      const version = await nextIndexVersion(os, settings.index.alias);
      const index = await createIndex({
        client: os,
        alias: settings.index.alias,
        version,
        lang: settings.index.language,
      });
      await lease.update({ index, stage: "backfill" });
      deps.report?.(`Building the first index ${index} ...`);
      let reportedAt = 0;
      const stats = await buildInto(index, ({ indexed, total }) => {
        const now = Date.now();
        if (now - reportedAt < BUILD_PROGRESS_MS) return;
        reportedAt = now;
        deps.report?.(`First index ${index}: ${indexed} of ${total} messages`);
        void lease.update({ indexed, total });
      });
      // A manually started rebuild may have finished in the meantime: then its
      // alias stays, instead of jumping back to an older state.
      const kept = holderOverBuild((await aliasHolders(os, settings.index.alias))[0], index);
      if (kept !== undefined) {
        deps.report?.(
          `Another process completed its build first: the alias keeps ${kept}; the stream follows it.`,
        );
        return kept;
      }
      await lease.update({ stage: "swap", index, indexed: stats.indexed, total: stats.indexed });
      await swapAlias(os, settings.index.alias, index);
      deps.report?.(`First index ${index} built: ${stats.indexed} of ${stats.read} messages indexed.`);
      return index;
    } finally {
      clearInterval(heartbeat);
      await lease.release();
      activeLease = undefined;
    }
  };

  /**
   * The first index: build it, or wait while another process builds. If its
   * heartbeat stops (crashed run), this process takes over with the next
   * attempt.
   */
  const ensureFirstIndex = async (): Promise<string> => {
    let aliveAt = Date.now();
    for (;;) {
      if (closed) throw new Error("The indexer was stopped before the first index existed.");
      const holder = (await aliasHolders(os, settings.index.alias))[0];
      if (holder !== undefined) return holder;
      if (Date.now() - aliveAt > FIRST_BUILD_TIMEOUT_MS) {
        throw new Error(
          `${settings.index.alias} still has no index and no build made progress for ` +
            `${Math.round(FIRST_BUILD_TIMEOUT_MS / 60_000)} minutes; see the administration's status card.`,
        );
      }
      const built = await buildFirstIndex();
      if (built !== null) return built;
      const waited = await waitForOtherBuild();
      if (waited !== null) return waited;
      aliveAt = Date.now();
    }
  };

  /**
   * Target index and shape check. Both run in the background (`run`), because
   * the first build can take minutes: `startStream` should not hold the caller
   * that long, and `handle.ready` is the place where someone who needs the name
   * waits.
   */
  const ensureTarget = async (): Promise<void> => {
    if (target.length === 0) {
      const holder = (await aliasHolders(os, settings.index.alias))[0];
      target = holder ?? (await ensureFirstIndex());
    }
    await reportIndexShape(target);
    readyResolve(target);
  };

  const removeDoc = async (id: string): Promise<void> => {
    await os.delete({ index: target, id }, { ignore: [404] });
  };

  const rewriteRoom = async (room: RcRoom): Promise<void> => {
    // Make what was just written visible before the room-wide change:
    // update_by_query is a search and only sees refreshed segments. Without
    // this step a message indexed in the same moment would keep the old room
    // name.
    await os.indices.refresh({ index: target });
    await os.updateByQuery({
      index: target,
      refresh: true,
      conflicts: "proceed",
      body: {
        query: { term: { rid: room._id } },
        script: {
          source:
            "if (params.name != null) { ctx._source.room_name = params.name }" +
            " else { ctx._source.remove('room_name') }" +
            " if (params.type != null) { ctx._source.room_type = params.type }" +
            " if (params.topic != null) { ctx._source.room_topic = params.topic }" +
            " else { ctx._source.remove('room_topic') }" +
            " if (params.description != null) { ctx._source.room_description = params.description }" +
            " else { ctx._source.remove('room_description') }",
          params: {
            name: room.name ?? null,
            type: room.t ?? null,
            topic: roomTopicOf(room) ?? null,
            description: roomDescriptionOf(room) ?? null,
          },
        },
      },
    });
  };

  const dropRoom = async (rid: string): Promise<void> => {
    await os.deleteByQuery({
      index: target,
      refresh: true,
      conflicts: "proceed",
      body: { query: { term: { rid } } },
    });
  };

  /**
   * Content that is already in the index. `""` is the mark "processed without
   * text" and is returned as it is: dropping it on an edit would put the message
   * back into the candidate set of the next extract run, which would then upload
   * the very file the extractor already refused.
   */
  const existingFileText = async (id: string): Promise<string | undefined> => {
    try {
      const response = await os.get({ index: target, id }, { ignore: [404] });
      const source = (response.body as { _source?: { file_text?: unknown } } | undefined)?._source;
      const text = source?.file_text;
      return typeof text === "string" ? text : undefined;
    } catch {
      // A read error is no reason not to write the message.
      return undefined;
    }
  };

  const applyMessage = async (change: RelevantChange): Promise<StreamEventSummary> => {    const id = String(change.documentKey?._id ?? "");
    if (change.operationType === "delete") {
      await removeDoc(id);
      return { collection: MESSAGE_COLLECTION, operation: "delete", id };
    }
    if (change.operationType === "drop" || change.operationType === "dropDatabase") {
      return { collection: MESSAGE_COLLECTION, operation: change.operationType };
    }
    const message = change.fullDocument as unknown as RcMessage | null;
    if (!message) return { collection: MESSAGE_COLLECTION, operation: change.operationType, id };
    const room = await rooms.get(message.rid ?? "");
    const doc = toIndexDoc(message, room, indexSettings);
    if (doc === null) {
      // The message does not belong in the index (any more) — for instance
      // because the room is encrypted by now. An old hit must then disappear.
      await removeDoc(message._id);
      return { collection: MESSAGE_COLLECTION, operation: change.operationType, id };
    }
    if (doc.has_file) {
      const text = await fileTextOf(message);
      if (text !== undefined) {
        Object.assign(doc, fileTextFields(text));
      } else {
        // No text determinable (failure, time limit, file without writing):
        // keep the content already written. Without this step an edit would
        // delete the content just because the extractor is not answering right
        // now.
        const existing = await existingFileText(doc.id);
        if (existing !== undefined) Object.assign(doc, fileTextFields(existing));
      }
    }
    await os.index({ index: target, id: doc.id, body: doc, refresh: false });
    return { collection: MESSAGE_COLLECTION, operation: change.operationType, id };
  };

  const applyRoom = async (change: RelevantChange): Promise<StreamEventSummary> => {
    const rid = String(change.documentKey?._id ?? "");
    if (change.operationType === "delete") {
      rooms.forget(rid);
      await dropRoom(rid);
      return { collection: ROOM_COLLECTION, operation: "delete", id: rid };
    }
    const room = change.fullDocument as unknown as RcRoom | null;
    if (!room) return { collection: ROOM_COLLECTION, operation: change.operationType, id: rid };

    // Compare only the remembered state, do not reload: a reload already
    // delivers the new name and would swallow the rename. If the room is
    // unknown (restart, first hit), it is rewritten once — that costs one run
    // per room, not per message.
    const previous = rooms.peek(rid);
    rooms.put(room);
    if (!roomIsIndexable(room, settings)) {
      if (!pruned.has(rid)) {
        await dropRoom(rid);
        pruned.add(rid);
      }
      return { collection: ROOM_COLLECTION, operation: "prune", id: rid };
    }
    pruned.delete(rid);
    // Rocket.Chat writes `lastMessage` into the room for every message. Without
    // this comparison an update_by_query over the whole room would run for
    // every message. Since K-047 the topic is part of it: it stands on every
    // message and must follow a change.
    const renamed =
      !previous ||
      previous.name !== room.name ||
      previous.t !== room.t ||
      roomTopicOf(previous) !== roomTopicOf(room) ||
      roomDescriptionOf(previous) !== roomDescriptionOf(room);
    if (renamed) await rewriteRoom(room);
    return { collection: ROOM_COLLECTION, operation: change.operationType, id: rid };
  };

  const pump = async (token?: string, startAt?: Timestamp): Promise<void> => {
    let resumeAfter: Record<string, unknown> | undefined;
    if (token) {
      try {
        resumeAfter = JSON.parse(token) as Record<string, unknown>;
      } catch {
        // A corrupted token is as good as an expired one: resume further up
        // instead of failing permanently.
        store.delete(RESUME_KEY);
        throw Object.assign(new Error("the resume token is not valid JSON"), { code: 260 });
      }
    }
    const changeStream = db.watch(
      [{ $match: { "ns.coll": { $in: [MESSAGE_COLLECTION, ROOM_COLLECTION] } } }],
      {
        ...(resumeAfter ? { resumeAfter } : {}),
        // After a rebuild, read from the point in time before the fill:
        // otherwise what was written during the initial fill is lost.
        ...(resumeAfter || !startAt ? {} : { startAtOperationTime: startAt }),
        fullDocument: "updateLookup",
      },
    );
    activeStream = changeStream;
    liveResolve();
    try {
      while (!closed && (await changeStream.hasNext())) {
        const change = (await changeStream.next()) as unknown as RelevantChange | null;
        if (!change || !change.ns) continue;
        await refreshTarget();
        const summary =
          change.ns.coll === ROOM_COLLECTION ? await applyRoom(change) : await applyMessage(change);
        consecutiveRebuilds = 0;
        store.set(RESUME_KEY, JSON.stringify(change._id));
        store.set(LAST_EVENT_KEY, new Date().toISOString());
        deps.onChange?.(summary);
      }
    } finally {
      activeStream = undefined;
      await changeStream.close().catch(() => undefined);
    }
  };

  const run = async (): Promise<void> => {
    try {
      await ensureTarget();
    } catch (error) {
      // Without a target index there is nothing to stream. The error belongs in
      // the operational state, so that `status` and `lastError` name it.
      if (!closed) {
        fatal = error as Error;
        store.set(LAST_ERROR_KEY, (error as Error).message);
        deps.report?.(`No index: ${(error as Error).message}`);
      }
      return;
    }
    let token = resumeToken ?? store.get(RESUME_KEY);
    let startAt: Timestamp | undefined;
    let transientErrors = 0;
    while (!closed) {
      try {
        await pump(token, startAt);
        startAt = undefined;
        return;
      } catch (error) {
        if (closed) return;
        if (!isResumeTokenError(error)) {
          // Dropouts (MongoServerSelectionError, timeout) are normal and must
          // not stop the indexer permanently. After three failures in a row it
          // is no dropout any more.
          transientErrors += 1;
          if (transientErrors <= MAX_TRANSIENT_ERRORS) {
            store.set(LAST_ERROR_KEY, (error as Error).message);
            await new Promise((resolve) => setTimeout(resolve, 1_000 * transientErrors));
            continue;
          }
          fatal = error as Error;
          store.set(LAST_ERROR_KEY, (error as Error).message);
          return;
        }
        // Expired token: without a rebuild the indexer would fail permanently.
        // The alias stays on the old index until the end of the fill, so the
        // search sees a complete state throughout.
        consecutiveRebuilds += 1;
        if (consecutiveRebuilds > MAX_CONSECUTIVE_REBUILDS) {
          // Break the endless loop: if the rebuild does not fix the error (for
          // instance because the source database is gone), another attempt is
          // only load without prospect.
          fatal = new Error(
            `change stream still without a valid token after ${MAX_CONSECUTIVE_REBUILDS} rebuilds: ${(error as Error).message}`,
          );
          store.set(LAST_ERROR_KEY, fatal.message);
          return;
        }
        store.delete(RESUME_KEY);
        // Remember the point in time before the fill: after the switch-over
        // reading starts here, otherwise everything written during the rebuild
        // is missing.
        startAt = await currentOperationTime(db);
        target = await rebuild();
        token = undefined;
      }
    }
  };

  void run().finally(() => {
    // A failed build also resolves `ready`: otherwise the caller would hang on
    // a promise forever that nobody redeems any more.
    readyResolve(target);
    liveResolve();
    stop?.();
  });

  return {
    get index() {
      return target;
    },
    ready,
    live,
    closed: done,
    lastError: () => fatal,
    async close() {
      closed = true;
      // Release a running lease, otherwise the next start waits up to five
      // minutes for a heartbeat nobody sends any more.
      await activeLease?.release().catch(() => undefined);
      await activeStream?.close().catch(() => undefined);
      await done;
    },
  };
}
