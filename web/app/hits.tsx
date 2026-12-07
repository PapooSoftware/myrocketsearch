// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Hit list split by days (design v6).
 *
 * The class `.rcs-hit` stays on the hit and `.rcs-link` on the actions: the
 * browser tests address these building blocks.
 */

import type { JSX } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { errorText } from "./i18n.ts";
import { ApiError, type ContextMessage, type ContextResponse, type ExportFormat, type RoomHit, type SearchHit, type SearchResponse } from "./api.ts";
import { sanitizeSnippet } from "./agent/sanitize.ts";
import { Icon } from "./icons.tsx";
import type { Translator } from "./i18n.ts";
import { MessageMarkdown } from "./markdown.tsx";
import { dayKey, dayLabel, formatDate, formatStamp, formatTime, permalink, roomLink } from "./state.ts";

/**
 * A citation of the agent points at a message. The agent view does not know the
 * hit list; it reports the id through this event, and the
 * list highlights the hit. The way over the state is necessary because a class
 * name that foreign code sets directly on the node would disappear again with the
 * next render.
 */
export const CITE_EVENT = "rc-search:cite";

/**
 * Extensions whose file the hit list shows as an image (K-090). Deliberately an
 * own, narrower list than `IMAGE_TYPES` of the search (there also svg and bmp for
 * `has:bild`): shown is only what the browser renders safely as a
 * raster image. SVG stays out, because it is markup.
 */
const PREVIEW_TYPES = new Set(["png", "jpg", "jpeg", "gif", "webp"]);

/**
 * Ids that may go into an address (K-090).
 *
 * `encodeURIComponent` leaves `.` standing: a `file_id` of `..` would give
 * `/file-upload/../x` and with that a fetch from another path. Rocket.Chat
 * assigns alphanumeric ids; everything else does not go into the address.
 */
const SAFE_FILE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The name under which the file is known in the row; `undefined` when there is none. */
function fileNameOf(hit: SearchHit): string | undefined {
  const name = (hit.contentFile ?? hit.attachmentNames ?? "").trim();
  return name.length > 0 ? name : undefined;
}

/**
 * Address of the image preview (K-090): Rocket.Chat serves a file under
 * `/file-upload/<id>/<name>`. Only the id is evaluated — the name
 * in the path is decoration (measured on 04.12.2026: a wrong name delivers
 * the image too, without a name the service answers 404). It stands in the path anyway,
 * because the browser offers it when saving.
 *
 * `undefined` means: no preview — no image, no id or no
 * image type. Then the file block stays as it is today.
 */
function previewSource(hit: SearchHit): string | undefined {
  if (!hit.hasFile || hit.fileId === undefined) return undefined;
  if (!SAFE_FILE_ID.test(hit.fileId)) return undefined;
  const isImage = (hit.fileTypes ?? []).some((type) => PREVIEW_TYPES.has(type.toLowerCase()));
  if (!isImage) return undefined;
  return `/file-upload/${hit.fileId}/${encodeURIComponent(fileNameOf(hit) ?? "bild")}`;
}

export interface CiteDetail {
  id: string;
}

export interface ContextState {
  id: string;
  data?: ContextResponse;
  error?: string;
}

/**
 * Result of a reload attempt. `stale` means: the answer belongs to
 * a list that is no longer shown — that is no error of the
 * current list.
 */
export type MoreResult = "loaded" | "failed" | "stale";

export interface HitListProps {
  t: Translator;
  language: string;
  result: SearchResponse;
  context: ContextState | undefined;
  onContext: (id: string) => void;
  /**
   * Loads the next page. `undefined` means: nothing was running (no
   * page pointer or a load is already under way). `failed` locks the
   * automatism and turns the button into the second attempt.
   */
  onLoadMore: () => void | Promise<MoreResult>;
  loadingMore: boolean;
  /**
   * The search that `result` belongs to (parameters without a page pointer). When it changes,
   * the list starts at the front; when it stays, a bigger list is appended.
   */
  listKey: string;
  /**
   * Loads a message that does not stand among the loaded hits. The
   * agent reads more than a search shows; without this way the jump
   * of a citation would run into the void.
   */
  loadCited?: (id: string) => Promise<SearchHit | undefined>;
  /**
   * Fetches the current hit set as a file (K-048). The call belongs
   * up: only the frame knows the search, the language and the login.
   */
  onExport: (format: ExportFormat) => Promise<void>;
}

/**
 * What a list hangs on: the result and the search it belongs to.
 * `key` are the search parameters without a page pointer.
 */
interface ListIdentity {
  result: SearchResponse;
  key: string;
}

/**
 * True when `after` is the same list, only longer: the reload appends
 * hits. Another search, a list without a page pointer and a list
 * that has not grown are no append — there the list starts at the front.
 */
function isAppend(before: ListIdentity, after: ListIdentity): boolean {
  if (before.result === after.result) return false;
  if (before.key !== after.key) return false;
  if (before.result.nextCursor === undefined) return false;
  if (after.result.hits.length <= before.result.hits.length) return false;
  return before.result.hits.every((entry, index) => after.result.hits[index]?.id === entry.id);
}

/** The row for an id; without CSS.escape, which is not there everywhere. */
function rowOf(id: string): HTMLElement | null {
  for (const node of document.querySelectorAll<HTMLElement>("[data-rcs-hit]")) {
    if (node.dataset.rcsHit === id) return node;
  }
  return null;
}

const AVATAR_COLORS = ["#1d74f5", "#148660", "#e26d0e", "#9f22c7", "#d1a000", "#6c727a"];

function colorOf(value: string): string {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) hash = (hash * 31 + value.charCodeAt(index)) >>> 0;
  return AVATAR_COLORS[hash % AVATAR_COLORS.length] as string;
}

function initialsOfName(source: string): string {
  const parts = source.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return (parts[0] as string).slice(0, 2).toUpperCase();
  return `${(parts[0] as string)[0] ?? ""}${(parts[1] as string)[0] ?? ""}`.toUpperCase();
}

function initialsOf(hit: SearchHit): string {
  return initialsOfName(hit.author.name ?? hit.author.username ?? "?");
}

export function copyToClipboard(text: string): void {
  // Without clipboard access (older frames, refused permission) it stays
  // at the silent nothing: the visible link is the message next to it.
  void navigator.clipboard?.writeText(text).catch(() => undefined);
}

export function absoluteLink(hit: SearchHit): string {
  return `${window.location.origin}${permalink(hit)}`;
}

/**
 * Puts `run` into the next frame and returns the cancel (K-082).
 * The frame hangs on the passed window instead of the global: that way the
 * cancel still takes effect when the environment (jsdom) is already torn down and
 * there is no `window` any more.
 */
export function scheduleFrame(
  win: Pick<Window, "requestAnimationFrame" | "cancelAnimationFrame">,
  run: () => void,
): () => void {
  const frame = win.requestAnimationFrame(run);
  return () => {
    // When the window is gone at teardown already (jsdom takes its methods with it),
    // there is nothing left to cancel (K-082).
    if (typeof win.cancelAnimationFrame === "function") win.cancelAnimationFrame(frame);
  };
}

/**
 * This many room rows the list shows at most (K-070). The service caps
 * the same way; the cap here keeps the promise even when a foreign answer
 * carries more.
 */
export const ROOM_HITS_MAX = 5;

export function HitList({
  t,
  language,
  result,
  context,
  onContext,
  onLoadMore,
  loadingMore,
  listKey,
  loadCited,
  onExport,
}: HitListProps) {
  /** Id of the hit a citation points at (for the highlight). */
  const [cited, setCited] = useState<string | undefined>(undefined);
  /** A reloaded hit that does not stand among the loaded hits. */
  const [loaded, setLoaded] = useState<SearchHit | undefined>(undefined);
  /** True when the reload delivered nothing (permission, connection). */
  const [citeFailed, setCiteFailed] = useState(false);
  /** True when the reload of the next page has failed. */
  const [moreFailed, setMoreFailed] = useState(false);
  const asking = useRef<string | undefined>(undefined);
  /** Counts every new list; a late answer of an old one may not land. */
  const generation = useRef(0);
  /** The point at the end of the list where the next page is fetched. */
  const sentinel = useRef<HTMLDivElement | null>(null);
  /** Lock for a running load, before the next scroll comes. */
  const askingMore = useRef(false);
  /** The list of the last frame: the reload only appends. */
  const previousList = useRef<ListIdentity>({ result, key: listKey });

  // The call stands in a ref: the observer hangs over several frames,
  // and an answer to an old page pointer may no longer run.
  const loadMoreNow = useRef(onLoadMore);
  loadMoreNow.current = onLoadMore;

  const askMore = async (): Promise<void> => {
    if (askingMore.current) return;
    askingMore.current = true;
    try {
      const answer = await loadMoreNow.current();
      // "stale" leaves the state standing: the answer was for an old list.
      if (answer === "loaded") setMoreFailed(false);
      else if (answer === "failed") setMoreFailed(true);
    } catch {
      setMoreFailed(true);
    } finally {
      askingMore.current = false;
    }
  };

  useEffect(() => {
    // Preact runs effects delayed; in the test jsdom is torn down by then
    // and `window` is gone. The window the listener hangs on is therefore
    // remembered: the teardown releases it on the object and does not need the global (K-082).
    const win = window;
    let cancelFrame: (() => void) | undefined;
    const onCite = (event: Event): void => {
      const id = (event as CustomEvent<CiteDetail>).detail?.id;
      if (typeof id !== "string" || id.length === 0) return;
      // Reset first, so that the same number highlights a second time.
      setCiteFailed(false);
      setCited(undefined);
      // A new jump replaces the old one: its callback would otherwise still run into
      // the tree after the teardown.
      cancelFrame?.();
      cancelFrame = scheduleFrame(win, () => setCited(id));
    };
    win.addEventListener(CITE_EVENT, onCite);
    return () => {
      // The remembered window carries against the missing global. When the object
      // itself is already torn down (jsdom takes its methods with it), there is nothing
      // left to detach — the access may then not throw (K-082).
      if (typeof win.removeEventListener === "function") win.removeEventListener(CITE_EVENT, onCite);
      cancelFrame?.();
    };
  }, []);

  // A new search brings a new list: the reloaded row and the
  // running jump belong to the old one and disappear with it. The reload
  // on the other hand only appends: otherwise the list would start anew with every further page,
  // and the jump of a citation (K-022) would fall away in the middle of reading.
  useEffect(() => {
    const before = previousList.current;
    previousList.current = { result, key: listKey };
    if (isAppend(before, { result, key: listKey })) return;
    setLoaded(undefined);
    setCiteFailed(false);
    setMoreFailed(false);
    setCited(undefined);
    asking.current = undefined;
    generation.current += 1;
  }, [result, listKey]);

  // When the end of the list comes closer, the next page loads by itself. The
  // lead of two screen heights lets it grow along
  // already during scrolling; with reduced motion this is left out, there the
  // button carries (K-036).
  useEffect(() => {
    const node = sentinel.current;
    if (node === null) return;
    // After a failed attempt nothing loads by itself any more: otherwise
    // the list would run into the same error with every scroll. The button offers
    // the second attempt.
    if (moreFailed) return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true) return;
    const Observer = window.IntersectionObserver;
    if (Observer === undefined) return;
    const observer = new Observer(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        void askMore();
      },
      { root: null, rootMargin: "200% 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
    // `loadingMore` hangs on it too: when a running load has blocked the attempt
    // (onLoadMore -> undefined), the observer has to take hold again after its end.
    // An IntersectionObserver otherwise reports nothing more, because
    // the sentinel stays visible and nothing changes at the intersection.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- askMore only reads refs
  }, [result, moreFailed, loadingMore]);

  // The inputs of the jump stand in a ref: when they hang in the
  // dependencies, the effect runs again with every render of the frame and
  // tears the focus back to the hit row while somebody types into the search
  // field.
  const inputs = useRef({ result, loadCited });
  inputs.current = { result, loadCited };

  useEffect(() => {
    if (cited === undefined) return;
    const { result: current, loadCited: loader } = inputs.current;
    const element = rowOf(cited);
    if (element === null) {
      const known = current.hits.some((entry) => entry.id === cited);
      if (known || loader === undefined || asking.current === cited) return;
      asking.current = cited;
      const turn = generation.current;
      void loader(cited)
        .then((found) => {
          // An answer to an old list does not belong in the new one.
          if (generation.current !== turn) return;
          if (found !== undefined) {
            setLoaded(found);
            return;
          }
          // Not fetchable: the click may not run into the void permanently.
          asking.current = undefined;
          setCited(undefined);
          setCiteFailed(true);
        })
        .catch(() => {
          if (generation.current !== turn) return;
          asking.current = undefined;
          setCited(undefined);
          setCiteFailed(true);
        });
      return;
    }
    element.scrollIntoView?.({ block: "center", behavior: "smooth" });
    element.focus({ preventScroll: true });
    // Long enough that scrolling and the focus check fit in
    // one after the other safely; on a busy machine 1.8 s were too tight.
    // As with the listener above the timer hangs on the remembered window (K-082).
    const win = window;
    const timer = win.setTimeout(() => setCited(undefined), 4000);
    return () => {
      if (typeof win.clearTimeout === "function") win.clearTimeout(timer);
    };
  }, [cited, loaded]);

  const groups: Array<{ key: string; label: string; hits: SearchHit[] }> = [];
  for (const hit of result.hits) {
    const key = dayKey(hit.ts);
    const last = groups[groups.length - 1];
    if (last !== undefined && last.key === key) last.hits.push(hit);
    else groups.push({ key, label: dayLabel(hit.ts, language), hits: [hit] });
  }

  const roomRows = (result.roomHits ?? []).slice(0, ROOM_HITS_MAX);

  return (
    <>
      {/* Room rows stand above the hit list (K-070): a hit in the topic
          or in the description of a room is no message hit, and
          the list stays untouched by it. */}
      {roomRows.length > 0 ? (
        <section class="rcs-roomhits" aria-label={t("roomhits.heading")}>
          <h2 class="rcs-roomhitshead">{t("roomhits.heading")}</h2>
          {roomRows.map((room) => (
            <RoomRow key={room.rid} t={t} hit={room} />
          ))}
        </section>
      ) : null}
      <div class="rcs-results">
        {citeFailed ? (
          <p class="rcs-notice rcs-notice--hint" data-rcs-cite-failed="true">
            {t("results.citedUnavailable")}
          </p>
        ) : null}
        {loaded !== undefined && !result.hits.some((entry) => entry.id === loaded.id) ? (
          <section class="rcs-citedrow" aria-label={t("results.cited")} data-rcs-cited-hit={loaded.id}>
            <HitRow
              t={t}
              language={language}
              key={loaded.id}
              hit={loaded}
              list={result}
              cited={loaded.id === cited}
              plainSnippet
              context={context?.id === loaded.id ? context : undefined}
              onContext={() => onContext(loaded.id)}
            />
          </section>
        ) : null}
        {groups.map((group) => (
          <section key={group.key} aria-label={group.label}>
            {group.label ? <h2 class="rcs-day">{group.label}</h2> : null}
            {group.hits.map((hit) => (
              <HitRow
                key={hit.id}
                t={t}
                language={language}
                hit={hit}
                list={result}
                cited={hit.id === cited}
                context={context?.id === hit.id ? context : undefined}
                onContext={() => onContext(hit.id)}
              />
            ))}
          </section>
        ))}
      </div>
      {result.total > 0 ? <ExportBar t={t} listKey={listKey} onExport={onExport} /> : null}
      {result.nextCursor ? (
        <>
          <div class="rcs-more">
            {loadingMore ? (
              // Visible for everybody: the loading indicator is the feedback that
              // the click has arrived, and stands in the live area of <main>.
              <p class="rcs-moreloading">{t("results.loadingMore")}</p>
            ) : null}
            {/* No `disabled`: whoever stands here with the keyboard would lose the focus
                with the next reload. The lock sits in the ref. */}
            <button type="button" class="rcs-button" onClick={() => void askMore()}>
              {moreFailed ? t("results.retry") : t("results.more")}
            </button>
          </div>
          {/* The observer hangs on this point at the end of the list (K-036). */}
          <div class="rcs-sentinel" ref={sentinel} aria-hidden="true" />
        </>
      ) : null}
    </>
  );
}

function HitRow({
  t,
  hit,
  list,
  language,
  cited,
  context,
  onContext,
  plainSnippet,
}: {
  t: Translator;
  hit: SearchHit;
  /** The answer the row belongs to; when it changes, the preview is tried anew. */
  list: SearchResponse;
  language: string;
  cited: boolean;
  context: ContextState | undefined;
  onContext: () => void;
  /** True when `snippet` is plain text (reloaded message, no HTML). */
  plainSnippet?: boolean;
}): JSX.Element {
  const who = hit.author.name ?? hit.author.username ?? "";
  // The service already masks the excerpt; the cleanup is the second
  // barrier. It runs once per hit, not with every render of the list.
  const snippet = useMemo(() => sanitizeSnippet(hit.snippet), [hit.snippet]);
  const thumb = previewSource(hit);
  // An image that does not load (403, network error, foreign origin) disappears
  // again — then the file block stands there. An empty box never comes about.
  // What is remembered is the FAILED address, not a yes/no: a new list
  // (new hit object) tries it again, and another address
  // likewise.
  const [failed, setFailed] = useState<{ list: SearchResponse; src: string } | undefined>(undefined);
  // What is remembered is the FAILED address WITH its list, no yes/no and no
  // reset effect: a new answer (new search) no longer fits the
  // remembered pair, and the preview is tried again. An effect is not suitable
  // for that — Preact bundles effects after the paint, a delayed
  // resetter would delete the error that was just remembered.
  const shownThumb = thumb !== undefined && (failed === undefined || failed.src !== thumb || failed.list !== list) ? thumb : undefined;
  // The accessible name is the file name; when it is missing, it says what the
  // image is — translated, not with a fixed German word.
  const thumbLabel = fileNameOf(hit) ?? t("hit.attachmentShort");
  return (
    <article class={`rcs-hit${cited ? " rcs-hit--cited" : ""}`} tabIndex={0} data-rcs-hit={hit.id}>
      <div class="rcs-avatar" style={{ background: colorOf(hit.author.username ?? who) }} aria-hidden="true">
        {initialsOf(hit)}
      </div>
      <div class="rcs-hitbody">
        <div class="rcs-hmeta">
          <span class="rcs-who">{who}</span>
          <a class="rcs-roomlink" href={permalink(hit)} target="_blank" rel="noopener noreferrer">
            <Icon name="hash" />
            {hit.roomName ?? hit.rid}
          </a>
          {hit.ts ? (
            <time dateTime={hit.ts} title={formatDate(hit.ts, language)}>
              {formatStamp(hit.ts, language)}
            </time>
          ) : null}
          {hit.isThreadReply ? (
            <span class="rcs-tag">
              <Icon name="thread" />
              {t("hit.thread")}
            </span>
          ) : null}
          {hit.hasFile ? (
            <span class="rcs-tag">
              <Icon name="clip" />
              {t("hit.attachment")}
            </span>
          ) : null}
          {hit.editedAt ? <span class="rcs-tag">{t("hit.edited")}</span> : null}
        </div>
        {hit.contentFile ? (
          <p class="rcs-filetitle" title={hit.contentFile}>
            <Icon name="clip" />
            {hit.contentFile}
          </p>
        ) : null}
        {plainSnippet === true ? (
          <p class="rcs-snippet">{hit.snippet}</p>
        ) : (
          <p class="rcs-snippet" dangerouslySetInnerHTML={{ __html: snippet }} />
        )}
        {shownThumb !== undefined ? (
          // Fixed height, width by aspect ratio (CSS): the row does not jump
          // while loading, and the image is never shown in original size.
          <img
            class="rcs-thumb"
            src={shownThumb}
            alt={thumbLabel}
            title={thumbLabel}
            height={120}
            loading="lazy"
            referrerpolicy="no-referrer"
            onError={() => setFailed({ list, src: shownThumb })}
          />
        ) : null}
        {hit.hasFile && hit.attachmentNames && !hit.contentFile && shownThumb === undefined ? (
          <div class="rcs-file">
            <span class="rcs-fileicon">{t("hit.attachmentShort")}</span>
            <span class="rcs-filename">{hit.attachmentNames}</span>
          </div>
        ) : null}
        <div class="rcs-hitactions">
          <a class="rcs-link rcs-link--primary" href={permalink(hit)} target="_blank" rel="noopener noreferrer">
            <Icon name="open" />
            {t("hit.open")}
          </a>
          <button
            type="button"
            class="rcs-link"
            aria-expanded={context !== undefined ? "true" : "false"}
            onClick={onContext}
          >
            <Icon name="context" />
            {t("hit.context")}
          </button>
          <button
            type="button"
            class="rcs-link rcs-iconlink"
            aria-label={t("hit.copyLink")}
            title={t("hit.copyLink")}
            onClick={() => copyToClipboard(absoluteLink(hit))}
          >
            <Icon name="link" />
          </button>
        </div>
        {context ? (
          <ContextBlock
            t={t}
            language={language}
            state={context}
            room={{
              rid: hit.rid,
              ...(hit.roomName !== undefined ? { name: hit.roomName } : {}),
              ...(hit.roomType !== undefined ? { type: hit.roomType } : {}),
            }}
            onClose={onContext}
          />
        ) : null}
      </div>
    </article>
  );
}

/**
 * A room row (K-070): the hit sits in the topic or in the description
 * of a room. The whole row is the reference to the channel; the own
 * short sign, the label of the origin and the target “Open channel”
 * make it recognisable as a room, so that nobody expects a message text
 * that does not stand here at all.
 *
 * Own window as with the hit link: in the overlay and on the start page the
 * search stands in the frame of the loader, and that knows no way to open a channel in the
 * main window. Without `target` the click loads the full client into
 * the search frame — the search would be gone.
 */
function RoomRow({ t, hit }: { t: Translator; hit: RoomHit }): JSX.Element {
  const name = hit.roomName ?? hit.rid;
  // As with a hit: the service masks, the cleanup is the second
  // barrier and runs once per row.
  const snippet = useMemo(() => sanitizeSnippet(hit.snippet), [hit.snippet]);
  return (
    <a
      class="rcs-roomhit"
      href={roomLink(hit)}
      target="_blank"
      rel="noopener noreferrer"
      data-rcs-roomhit={hit.rid}
    >
      <span class="rcs-roomhiticon" aria-hidden="true">
        <Icon name={hit.roomType === "d" ? "user" : "hash"} />
      </span>
      <span class="rcs-roomhitbody">
        <span class="rcs-roomhithead">
          <span class="rcs-roomhitname">{name}</span>
          <span class="rcs-roomhitfield">{hit.field === "topic" ? t("roomhit.topic") : t("roomhit.description")}</span>
        </span>
        <span class="rcs-roomhitsnippet" dangerouslySetInnerHTML={{ __html: snippet }} />
        <span class="rcs-roomhitopen">
          <Icon name="arrow" />
          {t("roomhit.open")}
        </span>
      </span>
    </a>
  );
}

/**
 * The room of the context rows: all messages come from the room of the hit.
 */
interface ContextRoom {
  rid: string;
  name?: string;
  type?: string;
}

/**
 * The context of a message as a small history (card K-040): head line with
 * number and close, below it one row per message as in the
 * hit list, the find spot marked. The height is limited by the CSS, so that a
 * long history does not cut off the hit list.
 */
function ContextBlock({
  t,
  language,
  state,
  room,
  onClose,
}: {
  t: Translator;
  language: string;
  state: ContextState;
  room: ContextRoom;
  onClose: () => void;
}): JSX.Element {
  const data = state.data;
  const messages: ContextMessage[] = data === undefined ? [] : [...data.before, data.message, ...data.after];
  // Without an answer the number is not fixed yet: the head line then names only
  // the title, instead of claiming a zero.
  const count = messages.length;
  return (
    <div class="rcs-context" role="group" aria-label={t("context.title")}>
      <div class="rcs-contexthead">
        <span class="rcs-contexttitle">
          {t("context.title")}
          {count > 0 ? ` · ${count === 1 ? t("context.countOne") : t("context.count", { n: count })}` : null}
        </span>
        <button type="button" class="rcs-link" onClick={onClose}>
          {t("context.close")}
        </button>
      </div>
      {state.error !== undefined ? (
        <p class="rcs-notice rcs-notice--error">{t("app.error")}</p>
      ) : data === undefined ? (
        <p class="rcs-meta">{t("app.loading")}</p>
      ) : (
        <ol class="rcs-contextlist">
          {messages.map((message) => (
            <ContextRow
              key={message.id}
              t={t}
              language={language}
              message={message}
              room={room}
              target={message.id === data.message.id}
              terms={data.terms ?? []}
            />
          ))}
        </ol>
      )}
    </div>
  );
}

/** A row of the history, built like a row of the hit list. */
function ContextRow({
  t,
  language,
  message,
  room,
  target,
  terms,
}: {
  t: Translator;
  language: string;
  message: ContextMessage;
  room: ContextRoom;
  target: boolean;
  terms: readonly string[];
}): JSX.Element {
  const who = message.author.name ?? message.author.username ?? "";
  const link = permalink({
    id: message.id,
    rid: message.rid,
    ...(room.name !== undefined ? { roomName: room.name } : {}),
    ...(room.type !== undefined ? { roomType: room.type } : {}),
  });
  return (
    <li
      class={`rcs-contextitem${target ? " rcs-contextitem--target" : ""}`}
      data-rcs-context={message.id}
      aria-current={target ? "true" : undefined}
    >
      <div class="rcs-avatar rcs-avatar--context" style={{ background: colorOf(message.author.username ?? who) }} aria-hidden="true">
        {initialsOfName(who)}
      </div>
      <div class="rcs-contextbody">
        <div class="rcs-hmeta">
          <span class="rcs-who">{who}</span>
          <a class="rcs-roomlink" href={link} target="_blank" rel="noopener noreferrer">
            <Icon name="hash" />
            {room.name ?? room.rid}
          </a>
          {message.ts ? (
            <time dateTime={message.ts} title={formatDate(message.ts, language)}>
              {formatTime(message.ts, language)}
            </time>
          ) : null}
          {message.tmid !== undefined ? (
            <span class="rcs-tag">
              <Icon name="thread" />
              {t("hit.thread")}
            </span>
          ) : null}
          {target ? <span class="rcs-contexthere">{t("context.thisMessage")}</span> : null}
        </div>
        <MessageMarkdown text={message.text} terms={terms} />
        {message.hasFile === true && message.attachmentNames !== undefined ? (
          <div class="rcs-file">
            <span class="rcs-fileicon">{t("hit.attachmentShort")}</span>
            <span class="rcs-filename">{message.attachmentNames}</span>
          </div>
        ) : null}
      </div>
    </li>
  );
}

/**
 * Footer of the hit list: the hits as a file (K-048).
 *
 * No dialog, no second page: a selection and a button. The button
 * deliberately gets no `disabled` during the run — Chromium takes the focus away from a
 * disabled button, and whoever stands here with the keyboard would lose
 * it during the export. The lock sits in the ref; the running attempt stands as
 * text.
 */
function ExportBar({
  t,
  listKey,
  onExport,
}: {
  t: Translator;
  /** The search the list belongs to; when it changes, the error falls away. */
  listKey: string;
  onExport: (format: ExportFormat) => Promise<void>;
}): JSX.Element {
  const [format, setFormat] = useState<ExportFormat>("csv");
  const [busy, setBusy] = useState(false);
  /** The text of the message; `undefined` means: no error. */
  const [failed, setFailed] = useState<string | undefined>(undefined);
  const running = useRef(false);

  // Another search is another list: the message of the old one does not belong
  // next to it. The remaining states of the list HitList resets
  // the same way when the search changes.
  useEffect(() => setFailed(undefined), [listKey]);

  const run = async (): Promise<void> => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setFailed(undefined);
    try {
      await onExport(format);
    } catch (error) {
      // The code says what is going on (for example 429: too many exports); the interface has
      // the sentence for it in its language. The English wording stays for
      // curl and the tests; it is not logged.
      setFailed(error instanceof ApiError ? errorText(error, t) : t("results.exportFailed"));
    } finally {
      running.current = false;
      setBusy(false);
    }
  };

  return (
    <div class="rcs-export">
      <label class="rcs-exportlabel" for="rcs-export-format">
        {t("results.exportFormat")}
      </label>
      <select
        id="rcs-export-format"
        class="rcs-exportselect"
        value={format}
        onChange={(event) => setFormat(event.currentTarget.value as ExportFormat)}
      >
        <option value="csv">{t("results.exportCsv")}</option>
        <option value="md">{t("results.exportMarkdown")}</option>
        <option value="json">{t("results.exportJson")}</option>
      </select>
      <button type="button" class="rcs-button" onClick={() => void run()}>
        {busy ? t("results.exporting") : t("results.export")}
      </button>
      {failed !== undefined ? (
        <p class="rcs-notice rcs-notice--error" role="status">
          {failed}
        </p>
      ) : null}
    </div>
  );
}
