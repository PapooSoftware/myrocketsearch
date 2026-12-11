// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The agent view in the main area (card K-008, design v6).
 *
 * It has two states: collapsed it is a question line above the hit list,
 * expanded a field in the flow with header, history, sources and input.
 * No overlay: the hit list moves down instead of being covered.
 *
 * The stream is aborted via AbortController — on stop, on collapsing,
 * on leaving the page and as soon as the search beneath gets a different
 * state. A run that ends without an answer shows the error at the turn it
 * belongs to, with "Try again"; `no_rooms` and `empty_answer` are
 * hints, not operating errors (docs/agent-backend.md, section 7).
 */

import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { AgentConfig, Api, SavedAgent, SavedScope, SearchResponse } from "../api.ts";
import { contextOfResult } from "./context.ts";
import { CITE_EVENT } from "../hits.tsx";
import { countLabel, placeholderLabel, type HitCount } from "../hitcount.ts";
import { Icon, type IconName } from "../icons.tsx";
import { createTranslator, type Translator } from "../i18n.ts";
import { formatTime, periodLabel } from "../state.ts";
import { AgentMarkdown } from "./markdown.tsx";
import { snippetText } from "./sanitize.ts";
import { AGENT_MIN_HEIGHT, clampHeight, readHeight, writeHeight } from "./size.ts";
import { askAgent, type AgentCitation, type AgentEvent, type ConversationTurn } from "./stream.ts";

export interface AgentScope {
  q: string;
  rooms: string[];
  authors: string[];
  after: string;
  before: string;
  hasFile: boolean;
  threads: string;
  /** Display names of the selected rooms (identifier -> name). */
  roomNames: Map<string, string>;
  /** Display names of the selected people (username -> name). */
  authorLabels: Map<string, string>;
  /**
   * The hit counts of the search (K-078): messages and rooms from one
   * source, so that the band does not count itself. Absent as long as there is no
   * answer.
   */
  count: HitCount | undefined;
}

/** The browser's storage; in rare cases the access alone throws. */
function browserStorage(): Storage | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

export interface AgentViewProps {
  t: Translator;
  api: Api;
  basePath: string;
  getTokens: () => { userId?: string; token?: string };
  config: AgentConfig | undefined;
  scope: AgentScope;
  /** The current hit list: its excerpt serves as the text beginning of the source. */
  result: SearchResponse | undefined;
  language: string;
  /** Counts close requests from outside (click on the magnifier icon, card K-020). */
  closeSignal?: number;
  /** A saved history that is to appear as a finished turn (K-024). */
  restore?: SavedAgent;
  /** Every change restores the history, also the same entry twice. */
  restoreSignal?: number;
  /** Reports whether a finished answer stands on screen; the page offers "Save search" then. */
  onAnswer?: (available: boolean) => void;
  /** The search state the question belongs to (K-024); it goes along to the service. */
  savedState?: SavedScope;
}

type Phase = "running" | "done" | "error" | "aborted";

export interface Turn {
  id: number;
  question: string;
  answer: string;
  citations: Map<number, AgentCitation>;
  /**
   * The addresses that stand in the text of a message delivered in this run
   * (DSFA R5). Only they may stay clickable in the answer; a saved turn brings
   * none along, because its delivered messages are gone.
   */
  links: Set<string>;
  /** Text beginning per number, loaded afterwards from the message's context. */
  texts: Map<number, string>;
  status?: string;
  phase: Phase;
  /** The connection is gone; the run continues when it comes back (2.0.0). */
  paused?: boolean;
  /** Only the code: the sentence for it stands in web/i18n (K-101a). */
  error?: { code: string };
  /** Number of hits that went along as context (K-031); absent without hits. */
  contextCount?: number;
  /** Turns that the service did not send along for age reasons (K-067). */
  trimmedTurns?: number;
  /** Estimated input size of the run in tokens (K-067). */
  inputTokens?: number;
  /** True when the answer reached the upper limit and was shortened. */
  truncated?: boolean;
  /** True when the provider cut off the answer at the output limit (K-091). */
  truncatedByLimit?: boolean;
  /** True when the turn stems from a saved search (K-024). */
  restored?: boolean;
  /**
   * True when the saved answer was withheld because a cited source is gone
   * (2.0.0 point 3): the question stands, the text does not.
   */
  sourcesGone?: boolean;
}

/**
 * The sentence for a code of the agent band (K-101a).
 *
 * A code this version does not know becomes the general sentence: a
 * key on the screen would be worse than an imprecise information.
 */
function agentErrorText(code: string, t: Translator, provider?: string): string {
  const key = `agent.error.${code}`;
  const text = t(key, provider === undefined ? {} : { provider });
  return text === key ? t("agent.error.internal") : text;
}

/**
 * A turn from a saved history: finished, without streaming. The
 * citation numbers come along with their identifier, so that popup and jump work as after a
 * real run; the text beginnings of the sources `loadTexts` loads afterwards.
 * The sources are copied, not shared — the history belongs to the storage.
 */
export function restoredTurn(saved: SavedAgent, id: number): Turn {
  const citations = new Map<number, AgentCitation>();
  for (const citation of saved.citations) citations.set(citation.n, { ...citation });
  return {
    id,
    question: saved.question,
    // Without text the service withheld it: a source of the answer is gone
    // (2.0.0 point 3). The notice stands where the answer would be.
    answer: saved.answer ?? "",
    citations,
    // A restored turn carries no delivered messages, so nothing is proven to
    // have stood in the chat (DSFA R5): its links render as text.
    links: new Set<string>(),
    texts: new Map(),
    phase: "done",
    restored: true,
    ...(saved.sourcesUnavailable === true ? { sourcesGone: true } : {}),
  };
}

/**
 * Room, person and time of a citation, as a terse note in the text (card K-073).
 * A citation number points to the hit list of its run; in the next run
 * the same number means something else. What is not known about the citation is
 * dropped — without any note nothing remains, then the number is dropped.
 */
function referenceOf(citation: AgentCitation | undefined, language: string, t: Translator): string {
  if (citation === undefined) return "";
  const parts: string[] = [];
  const room = plainPart(citation.room);
  if (room.length > 0) parts.push(t("agent.citationRoom", { room }));
  const author = plainPart(citation.author);
  if (author.length > 0) parts.push(author);
  const stamp = stampOf(citation.ts, language);
  if (stamp.length > 0) parts.push(stamp);
  return parts.length > 0 ? `[${parts.join(", ")}]` : "";
}

/**
 * A name from the chat that afterwards stands in the prompt: brackets and angle
 * brackets fly out, line breaks become spaces, and the length is
 * capped. A room or display name is freely selectable — without this smoothing
 * it could close the reference or a marker in the prompt.
 */
function plainPart(value: string | undefined): string {
  if (value === undefined) return "";
  return value
    .replace(/[\[\]<>]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100);
}

/** Day and time in local time, as the source shows them below the answer. */
function stampOf(iso: string | undefined, language: string): string {
  if (iso === undefined) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const locale = language === "en" ? "en-GB" : "de-DE";
  const day = date.toLocaleDateString(locale, { day: "2-digit", month: "2-digit", year: "numeric" });
  const time = formatTime(iso, language);
  return time.length > 0 ? `${day} ${time}` : day;
}

/**
 * In a historical answer, replaces every citation number with the reference of the
 * run it belongs to; a number without a known supporting hit is dropped (card
 * K-073). `[0]` and longer numbers are text, that is how the
 * citation check of the service also reads them (src/agent/run.ts).
 */
function withReferences(answer: string, citations: ReadonlyMap<number, AgentCitation>, language: string): string {
  const t = createTranslator(language);
  return answer.replace(
    /( ?)\[(\d{1,3})\]( ?)/g,
    (whole: string, lead: string, digits: string, trail: string, offset: number, text: string) => {
      const n = Number(digits);
      if (n === 0) return whole;
      // `[1](target)` is the label of a reference, not a citation: there the
      // number stays, otherwise the reference breaks.
      const after = text[offset + whole.length] ?? "";
      if (after === "(") return whole;
      const reference = referenceOf(citations.get(n), language, t);
      if (reference.length > 0) return `${lead}${reference}${trail}`;
      // Without supporting hit the number drops out. If it stands at the line start, no
      // space goes along; otherwise two words would stick together.
      const before = text[offset - 1] ?? "";
      if (before === "" || /\s/.test(before)) return "";
      if (trail.length > 0) return trail;
      if (lead.length > 0) return "";
      return after === "" || /\s/.test(after) || /[,.;:!?)\]]/.test(after) ? "" : " ";
    },
  );
}

/**
 * The history for the next question (card K-067): all finished turns of the
 * conversation, oldest first, per question and answer text. Error turns and
 * aborts stay outside — they are no answer a follow-up question could
 * refer to. How much of it arrives at the model is decided by
 * the service at the context window of the profile.
 */
export function historyOf(turns: ReadonlyArray<Turn>, language: string): ConversationTurn[] {
  const list: ConversationTurn[] = [];
  for (const turn of turns) {
    if (turn.phase !== "done" || turn.answer.trim().length === 0) continue;
    const round = { question: turn.question, answer: withReferences(turn.answer, turn.citations, language) };
    // A saved run (K-024) appears as its own turn. If it is the same
    // as the one just conducted, the pair would stand twice in the prompt.
    const previous = list[list.length - 1];
    if (previous !== undefined && previous.question === round.question && previous.answer === round.answer) continue;
    list.push(round);
  }
  return list;
}

/** Hints that are not operating errors of the asking person. */
const HINT_CODES = new Set(["no_rooms", "empty_answer", "too_large"]);
/**
 * Upper limit for the received text. The service caps an answer at
 * 2 MB and 20 000 events; without its own limit a degenerated run
 * would block the tab with markdown evaluation.
 */
const MAX_ANSWER = 200_000;

export interface SourcesProps {
  t: Translator;
  language: string;
  /** The citations of a run, sorted by number. */
  citations: AgentCitation[];
  /** Text beginning per number. */
  texts: ReadonlyMap<number, string>;
  onJump: (citation: AgentCitation) => void;
}

/**
 * The source list below the answer. It does not stand there by itself: the
 * citation number in the text already carries the source (popup and jump). Whoever
 * wants to see the list switches it on here.
 */
export function Sources({ t, language, citations, texts, onJump }: SourcesProps) {
  const [open, setOpen] = useState(false);
  if (citations.length === 0) return null;
  return (
    <div class="rcs-agsrcs">
      <button
        type="button"
        class="rcs-agsrcstoggle"
        aria-expanded={open ? "true" : "false"}
        onClick={() => setOpen((current) => !current)}
      >
        {open ? t("agent.hideSources", { total: citations.length }) : t("agent.showSources", { total: citations.length })}
        <Icon name="caret" />
      </button>
      {open ? (
        <div class="rcs-agsrclist" data-rcs-sources="open">
          {citations.map((citation) => (
            <button
              type="button"
              class="rcs-agsrc"
              key={`${citation.n}-${citation.id}`}
              onClick={() => onJump(citation)}
              title={t("agent.jumpToHit")}
            >
              <span class="rcs-agcite">{citation.n}</span>
              <span class="rcs-agwho">{citation.author ?? t("agent.unknownAuthor")}</span>
              <span class="rcs-agtx">{texts.get(citation.n) ?? ""}</span>
              <span class="rcs-agm">
                {citation.room !== undefined ? `${citation.room} · ` : ""}
                {formatTime(citation.ts, language)}
              </span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function peekText(turn: Turn, t: Translator): string {
  if (turn.phase === "running") {
    return turn.paused === true ? t("agent.paused") : turn.status ?? t("agent.statusStart");
  }
  if (turn.phase === "error") {
    // The turn is closed; the sentence for the code stands in the language of the interface.
    return turn.error === undefined ? t("agent.statusStart") : agentErrorText(turn.error.code, t);
  }
  const partial = turn.answer.trim();
  if (partial.length === 0) return t("agent.aborted");
  const line = partial
    .replace(/\[(\d{1,3})\]/g, "")
    .replace(/[#*`>_-]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return line.length > 110 ? `${line.slice(0, 110)}…` : line;
}

export function AgentView(props: AgentViewProps) {
  const { t, api, basePath, getTokens, config, scope, result, language } = props;
  const [open, setOpen] = useState(false);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [draft, setDraft] = useState("");
  /** Height of the history in pixels; without an entry the design applies (420 px). */
  const [height, setHeight] = useState<number | undefined>(() => {
    const stored = readHeight(browserStorage());
    if (stored === undefined) return undefined;
    // A value stored on a large window must not make the panel
    // unusable on a small window.
    return clampHeight(stored, AGENT_MIN_HEIGHT, Math.max(AGENT_MIN_HEIGHT, window.innerHeight - 8));
  });
  const [gripping, setGripping] = useState(false);
  /** The source that is currently open at a citation number. */
  const [preview, setPreview] = useState<
    { turnId: number; n: number; top: number; left: number; above: boolean } | undefined
  >();
  const panelRef = useRef<HTMLElement | null>(null);
  const heightRef = useRef<number | undefined>(height);
  /** A running drag: starting height and pointer position. */
  const dragRef = useRef<{ startY: number; startHeight: number } | null>(null);
  const abort = useRef<AbortController | null>(null);
  /**
   * Whether the open run produced text, and whether it names a source. The
   * service keeps only answers with a source in its slot (it could never check
   * the text again otherwise, 2.0.0 point 3), so the page offers saving exactly
   * those — no offer for what the click cannot deliver.
   */
  const answered = useRef(false);
  const cited = useRef(false);
  const nextId = useRef(1);
  const convRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const peekRef = useRef<HTMLButtonElement | null>(null);
  const collapsedByUser = useRef(false);
  const lastScope = useRef<{ key: string } | undefined>(undefined);

  // The reference hangs on the conversation, not on the turn: the last question names
  // what last went along. Without hits the header stays empty.
  const contextCount = turns.length === 0 ? undefined : turns[turns.length - 1]?.contextCount;

  const running = turns.some((turn) => turn.phase === "running");
  /**
   * The run the service named, together with the attempt that owns it. The stop
   * needs the id to end the run there (2.0.0); the attempt is kept so that a
   * superseded attempt cannot wipe the id of a newer question.
   */
  const runRef = useRef<{ id: string; controller: AbortController } | undefined>(undefined);
  const scopeKey = [
    scope.q,
    scope.rooms.join(","),
    scope.authors.join(","),
    scope.after,
    scope.before,
    scope.hasFile ? "file" : "",
    scope.threads,
  ].join("\u0000");

  const stop = (): void => {
    abort.current?.abort();
    abort.current = null;
    // Since 2.0.0 a closed connection no longer ends a run at the service, so
    // the stop has to say so itself. `keepalive` lets the request outlive a page
    // that is being left.
    const run = runRef.current;
    runRef.current = undefined;
    const runId = run?.id;
    if (runId === undefined) return;
    const tokens = getTokens();
    const headers: Record<string, string> = {};
    if (tokens.userId && tokens.token) {
      headers["X-User-Id"] = tokens.userId;
      headers["X-Auth-Token"] = tokens.token;
    }
    void fetch(`${basePath}/api/agent/runs/${encodeURIComponent(runId)}`, {
      method: "DELETE",
      keepalive: true,
      headers,
    }).catch(() => undefined);
  };

  /** The largest height that still brings the panel onto the page. */
  const maxHeight = (): number => {
    const panel = panelRef.current;
    const conv = convRef.current;
    if (panel === null || conv === null) return Math.max(AGENT_MIN_HEIGHT, window.innerHeight - 8);
    return Math.max(AGENT_MIN_HEIGHT, window.innerHeight - (panel.offsetHeight - conv.offsetHeight) - 8);
  };

  /** The height of the history as it currently stands in the tree. */
  const currentHeight = (): number => {
    const conv = convRef.current;
    return conv === null ? (heightRef.current ?? AGENT_MIN_HEIGHT) : conv.offsetHeight;
  };

  const resizeTo = (target: number, persist: boolean): void => {
    const value = clampHeight(target, AGENT_MIN_HEIGHT, maxHeight());
    heightRef.current = value;
    setHeight(value);
    if (persist) writeHeight(browserStorage(), value);
  };

  const stepHeight = (delta: number): void => {
    const current = currentHeight();
    // If the history is shorter than three lines, there is nothing to shrink;
    // without this lock Alt+ArrowUp would enlarge the panel.
    if (delta < 0 && current <= AGENT_MIN_HEIGHT) return;
    resizeTo(current + delta, true);
  };

  // The upper limit hangs on the window. It is determined outside of rendering:
  // during reception the tree renders per text piece, a layout read
  // there would be expensive.
  const [maxPx, setMaxPx] = useState(AGENT_MIN_HEIGHT);
  useEffect(() => {
    if (!open || turns.length === 0) return;
    const update = (): void => {
      const next = maxHeight();
      setMaxPx(next);
      // A stored height that no longer fits onto the page is
      // pulled along: otherwise input and grip lie below the edge.
      if (heightRef.current !== undefined && heightRef.current > next) resizeTo(next, false);
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [open, turns.length, height]);

  // Alt plus arrow changes the height also when the focus stands in the input
  // field: otherwise one would have to take the focus out of the field to drag. The
  // listener hangs on the panel, not on the window — outside the panel the
  // key combination has no business.
  useEffect(() => {
    const panel = panelRef.current;
    if (!open || turns.length === 0 || panel === null) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return;
      if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
      event.preventDefault();
      stepHeight(event.key === "ArrowUp" ? -24 : 24);
    };
    panel.addEventListener("keydown", onKey);
    return () => panel.removeEventListener("keydown", onKey);
  }, [open, turns.length]);

  // If a drag ends outside the grip (context menu, lost
  // pointer capture), no residue remains: the height is written and the
  // drag movement ended.
  useEffect(() => {
    if (!gripping) return;
    const end = (): void => {
      if (dragRef.current === null) return;
      dragRef.current = null;
      setGripping(false);
      writeHeight(browserStorage(), currentHeight());
    };
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    return () => {
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
    };
  }, [gripping]);

  // After a window size change the stored height no longer fits
  // onto the page; it is pulled along so that the grip stays in the picture.
  useEffect(() => {
    if (height === undefined) return;
    const onResize = (): void => resizeTo(heightRef.current ?? AGENT_MIN_HEIGHT, false);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [height === undefined]);

  // A click on the magnifier icon in the header brings the hit list to the front.
  const closeSignal = props.closeSignal ?? 0;
  useEffect(() => {
    if (closeSignal === 0) return;
    setOpen(false);
  }, [closeSignal]);

  // After collapsing, the line above the question line carries the focus: otherwise
  // it falls to the page body when the button is hidden. If there is no
  // history (and thus no line), the input field takes the focus.
  useEffect(() => {
    if (open || !collapsedByUser.current) return;
    collapsedByUser.current = false;
    if (peekRef.current !== null) peekRef.current.focus();
    else inputRef.current?.focus();
  }, [open, turns.length]);

  // A new search state beneath ends the run: otherwise the
  // agent answered questions about filters that no longer apply.
  useEffect(() => {
    if (lastScope.current === undefined) {
      lastScope.current = { key: scopeKey };
      return;
    }
    if (lastScope.current.key === scopeKey) return;
    lastScope.current = { key: scopeKey };
    // stop(), not abort(): since 2.0.0 a dropped connection does not end the run
    // at the provider, so the explicit stop has to be sent here too.
    stop();
    setTurns([]);
    setOpen(false);
    // The run belonged to the search above; the offer to save it goes with it.
    props.onAnswer?.(false);
  }, [scopeKey]);

  // When leaving the page the request is also aborted at the provider.
  useEffect(() => {
    const onHide = (): void => stop();
    window.addEventListener("pagehide", onHide);
    return () => {
      window.removeEventListener("pagehide", onHide);
      stop();
    };
  }, []);

  // The history stays at the end: new pieces do not push it out of the picture.
  useEffect(() => {
    const element = convRef.current;
    if (element === null) return;
    element.scrollTop = element.scrollHeight;
  }, [turns]);

  const patch = (id: number, change: (turn: Turn) => Turn): void => {
    setTurns((current) => current.map((turn) => (turn.id === id ? change(turn) : turn)));
  };

  /**
   * Text pieces are collected and written into the state at most every 50 ms.
   * Taking over every piece immediately would mean: per event a
   * full markdown pass and a new tree — with a fast provider
   * the tab hangs on that. 50 ms are faster than the eye follows.
   */
  const buffered = useRef(new Map<number, string>());
  const flushTimer = useRef<number | null>(null);

  const flushText = (): void => {
    if (flushTimer.current !== null) {
      window.clearTimeout(flushTimer.current);
      flushTimer.current = null;
    }
    const waiting = buffered.current;
    if (waiting.size === 0) return;
    buffered.current = new Map();
    for (const [id, text] of waiting) {
      patch(id, (turn) => {
        const grown = turn.answer + text;
        if (grown.length <= MAX_ANSWER) return { ...turn, answer: grown };
        return { ...turn, answer: grown.slice(0, MAX_ANSWER), truncated: true };
      });
    }
  };

  const queueText = (id: number, text: string): void => {
    buffered.current.set(id, (buffered.current.get(id) ?? "") + text);
    if (flushTimer.current !== null) return;
    flushTimer.current = window.setTimeout(flushText, 50);
  };

  useEffect(() => () => {
    if (flushTimer.current !== null) window.clearTimeout(flushTimer.current);
  }, []);

  /** Text beginnings of the sources: from the hit list or from the context. */
  const loadTexts = async (id: number, citations: Map<number, AgentCitation>): Promise<void> => {
    await Promise.allSettled(
      [...citations.entries()].slice(0, 20).map(async ([n, citation]) => {
        const hit = result?.hits.find((entry) => entry.id === citation.id);
        if (hit !== undefined) {
          patch(id, (turn) => ({ ...turn, texts: new Map(turn.texts).set(n, snippetText(hit.snippet)) }));
          return;
        }
        const context = await api.context(citation.id).catch(() => undefined);
        if (context === undefined) return;
        patch(id, (turn) => ({ ...turn, texts: new Map(turn.texts).set(n, context.message.text) }));
      }),
    );
  };

  /**
   * A saved history appears as a finished turn (K-024). Deliberately without
   * focus: the person opened the entry, not the input field. An
   * earlier restored turn yields to the new one — also when the
   * opened entry has no history; self-asked questions remain.
   */
  const restoreRef = useRef(props.restore);
  restoreRef.current = props.restore;
  const restoreSignal = props.restoreSignal;
  useEffect(() => {
    if (restoreSignal === undefined) return;
    const saved = restoreRef.current;
    setTurns((current) => current.filter((entry) => entry.restored !== true));
    if (saved === undefined) return;
    const id = nextId.current;
    nextId.current += 1;
    const turn = restoredTurn(saved, id);
    setTurns((current) => [...current, turn]);
    setOpen(true);
    void loadTexts(id, turn.citations);
    // What stands on screen now is the stored history, not a run: the offer
    // belongs to a run and would otherwise let a click overwrite the entry with
    // a different answer (2.0.0 point 1).
    answered.current = false;
    cited.current = false;
    props.onAnswer?.(false);
  }, [restoreSignal]);

  const onEvent = (id: number, event: AgentEvent, sink: Map<number, AgentCitation>): void => {
    switch (event.type) {
      case "status":
        patch(id, (turn) => ({ ...turn, status: event.text }));
        return;
      case "paused":
        // The connection is gone, the run is not: no error, only a quiet note.
        patch(id, (turn) => ({ ...turn, paused: true }));
        return;
      case "resumed":
        patch(id, (turn) => ({ ...turn, paused: false }));
        return;
      case "text":
        if (event.text.length > 0) answered.current = true;
        queueText(id, event.text);
        return;
      case "links":
        patch(id, (turn) => ({ ...turn, links: new Set([...turn.links, ...event.urls]) }));
        return;
      case "citation": {
        const citation: AgentCitation = { n: event.n, id: event.id };
        if (event.room !== undefined) citation.room = event.room;
        if (event.ts !== undefined) citation.ts = event.ts;
        if (event.author !== undefined) citation.author = event.author;
        sink.set(event.n, citation);
        cited.current = true;
        patch(id, (turn) => ({ ...turn, citations: new Map(turn.citations).set(event.n, citation) }));
        return;
      }
      case "done": {
        // Before completion the collected text must stand in the state, otherwise
        // the last remainder of the answer is missing.
        flushText();
        patch(id, (turn) => {
          const next: Turn = { ...turn, phase: "done", status: undefined };
          // The effective number of context hits comes from the service: rights and
          // character budget can remove hits. Without them none stood in the
          // prompt, then the reference in the question line is dropped.
          if (event.context !== undefined) next.contextCount = event.context;
          else delete next.contextCount;
          // What the service shortened on the history and what the run
          // cost in estimated input (K-067); both stand below the answer.
          if (event.droppedTurns !== undefined && event.droppedTurns > 0) next.trimmedTurns = event.droppedTurns;
          else delete next.trimmedTurns;
          if (event.inputTokens !== undefined) next.inputTokens = event.inputTokens;
          else delete next.inputTokens;
          // The provider cut off at the output limit (K-091): the text
          // stands there, but is not the end of the answer.
          if (event.truncatedByLimit === true) next.truncatedByLimit = true;
          else delete next.truncatedByLimit;
          return next;
        });
        // The service kept the finished run; the click on "Save search" is what
        // stores it (2.0.0 point 1). Offered only when words arrived and the
        // answer names a source — without one the service keeps nothing.
        props.onAnswer?.(answered.current && cited.current);
        return;
      }
      case "error":
        flushText();
        // An abort by the person themselves is no error.
        patch(id, (turn) => ({
          ...turn,
          phase: event.code === "aborted" ? "aborted" : "error",
          error: event.code === "aborted" ? undefined : { code: event.code },
          status: undefined,
        }));
        // A broken run leaves no history behind, only its first pieces.
        props.onAnswer?.(false);
        return;
    }
  };

  const send = (question: string): void => {
    const trimmed = question.trim();
    if (trimmed.length === 0 || running) return;
    const id = nextId.current;
    nextId.current += 1;
    // What the person currently sees goes along as context: the question thus refers
    // to these hits, not to the agent's own search.
    const context = contextOfResult(result);
    const history = historyOf(turns, language);
    // The state stands before the request goes out: the status line is the
    // first feedback in the panel and needs no answer of the service.
    setTurns((current) => [
      ...current,
      {
        id,
        question: trimmed,
        answer: "",
        citations: new Map(),
        links: new Set<string>(),
        texts: new Map(),
        status: t("agent.statusStart"),
        phase: "running",
        ...(context.length > 0 ? { contextCount: context.length } : {}),
      },
    ]);
    setDraft("");
    setOpen(true);
    answered.current = false;
    cited.current = false;

    const controller = new AbortController();
    abort.current = controller;
    const sink = new Map<number, AgentCitation>();
    void askAgent({
      url: `${basePath}/api/agent`,
      tokens: getTokens(),
      question: trimmed,
      ...(props.savedState !== undefined ? { state: props.savedState } : {}),
      ...(context.length > 0 ? { context } : {}),
      ...(history.length > 0 ? { history } : {}),
      signal: controller.signal,
      onEvent: (event) => onEvent(id, event, sink),
      onRun: (runId) => {
        if (runId !== undefined) {
          runRef.current = { id: runId, controller };
          return;
        }
        // Only the attempt that owns the stored id may clear it: a superseded
        // attempt still waiting for its backoff must not wipe the next run.
        if (runRef.current?.controller === controller) runRef.current = undefined;
      },
    })
      .catch(() => undefined)
      .finally(() => {
        if (abort.current === controller) abort.current = null;
        // If the stream ends without `done` and without a message, the answer is
        // incomplete: show it as error, not as finished.
        patch(id, (turn) =>
          turn.phase === "running"
            ? { ...turn, phase: "error", error: { code: "truncated" }, status: undefined }
            : turn,
        );
        // After an abort nothing is loaded any more: the turn is closed.
        if (!controller.signal.aborted) void loadTexts(id, sink);
      });
  };

  /** Try again applies to the turn at which the button stands — not to the last one. */
  const retry = (turn: Turn): void => {
    if (running) return;
    setTurns((current) => current.filter((entry) => entry.id !== turn.id));
    send(turn.question);
    // The turn in which the clicked button stood is gone; the focus goes
    // back into the input field instead of to the page body.
    inputRef.current?.focus();
  };

  const reset = (): void => {
    stop();
    setTurns([]);
    setDraft("");
    answered.current = false;
    cited.current = false;
    // What the person started anew is no longer on screen, so nothing to save.
    props.onAnswer?.(false);
  };

  const jump = (citation: AgentCitation): void => {
    // The hit list listens to this event and highlights the hit;
    // it scrolls, sets the focus and loads the message afterwards if it does not
    // stand among the loaded hits.
    setPreview(undefined);
    window.dispatchEvent(new CustomEvent(CITE_EVENT, { detail: { id: citation.id } }));
  };

  /**
   * The source at the number: a small field above the number with name,
   * text beginning and time. It lies fixed in the picture so that it is not cut
   * off at the edge of the history.
   */
  const previewCite = (turn: Turn, n: number | undefined, element?: HTMLElement | null): void => {
    if (n === undefined || element === undefined || element === null) {
      setPreview(undefined);
      return;
    }
    const rect = element.getBoundingClientRect();
    const width = Math.min(300, Math.max(120, window.innerWidth - 16));
    const left = Math.min(Math.max(8, rect.left - 12), Math.max(8, window.innerWidth - width - 8));
    // Above the number as long as there is room there; otherwise below it.
    const above = rect.top > 160;
    setPreview({ turnId: turn.id, n, top: above ? rect.top - 8 : rect.bottom + 8, left, above });
  };

  // Esc closes the source without shifting the focus. If the window scrolls or
  // scales, the citation number under the fixed field moves
  // away — then it closes as well.
  useEffect(() => {
    if (preview === undefined) return;
    const close = (): void => setPreview(undefined);
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      // The field closes itself; the page beneath stays standing.
      event.stopPropagation();
      close();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [preview]);

  const chips = useMemo(() => {
    const list: Array<{ key: string; icon: IconName; label: string }> = [];
    for (const room of scope.rooms) {
      list.push({ key: `room-${room}`, icon: "hash", label: scope.roomNames.get(room) ?? room });
    }
    for (const author of scope.authors) {
      list.push({ key: `author-${author}`, icon: "user", label: scope.authorLabels.get(author) ?? author });
    }
    const period = periodLabel(scope.after, scope.before, language, t);
    if (period.length > 0) list.push({ key: "period", icon: "calendar", label: period });
    if (scope.hasFile) list.push({ key: "file", icon: "clip", label: t("agent.scopeAttachment") });
    if (scope.threads === "only") list.push({ key: "threads", icon: "thread", label: t("agent.scopeThreadsOnly") });
    return list;
  }, [scope, language, t]);

  if (config?.enabled !== true) return null;

  const provider = config.provider?.name ?? config.provider?.model ?? t("agent.unknownProvider");
  const external = config.external === true;
  const warn = external && config.warnExternal === true;

  return (
    <section
      class={`rcs-agent${open ? " rcs-agent--open" : ""}${external ? " rcs-agent--ext" : ""}`}
      aria-label={t("agent.title")}
      data-rcs-agent={open ? "open" : "closed"}
      ref={panelRef}
      // The area carries the live output of the page; during reception
      // every text stage would be read out. The status line reports itself.
      aria-live="off"
    >
      <div class="rcs-agscope" hidden={!open}>
        <span class="rcs-agmark">
          <Icon name="spark" />
          {t("agent.title")}
        </span>
        <span class="rcs-agworks">{t("agent.worksWith")}</span>
        {chips.map((chip) => (
          <span class="rcs-agpill" key={chip.key}>
            <Icon name={chip.icon} />
            {chip.label}
          </span>
        ))}
        {scope.count !== undefined ? (
          <span class="rcs-agcount">
            · <b>{countLabel(t, scope.count)}</b>
            {scope.q.trim().length > 0 ? ` ${t("agent.forQuery", { q: scope.q })}` : ""}
          </span>
        ) : null}
        <span class="rcs-agspacer" />
        <button type="button" class="rcs-button rcs-button--ghost" onClick={reset}>
          <Icon name="plus" />
          {t("agent.newConversation")}
        </button>
        <button
          type="button"
          class="rcs-button rcs-button--ghost"
          aria-expanded="true"
          onClick={() => {
            stop();
            collapsedByUser.current = true;
            setOpen(false);
          }}
        >
          <Icon name="caret" />
          {t("agent.collapse")}
        </button>
      </div>

      {warn ? (
        <p class="rcs-agext" hidden={!open}>
          <Icon name="warn" />
          <span>{t("agent.externalNote", { provider })}</span>
        </p>
      ) : null}

      {open && turns.length === 0 ? <p class="rcs-aghint">{t("agent.hint")}</p> : null}

      {open && turns.length > 0 ? (
        <div
          class="rcs-agconv"
          ref={convRef}
          style={height === undefined ? undefined : { height: `${height}px`, maxHeight: "none" }}
          onScroll={() => {
            if (preview !== undefined) setPreview(undefined);
          }}
        >
          {contextCount !== undefined && contextCount > 0 ? (
            <p
              class="rcs-agref"
              role="note"
              aria-label={contextCount === 1 ? t("agent.contextBasisOne") : t("agent.contextBasis", { total: contextCount })}
              data-rcs-agent-context={contextCount}
            >
              {contextCount === 1 ? t("agent.contextBasisOne") : t("agent.contextBasis", { total: contextCount })}
            </p>
          ) : null}
          {turns.map((turn) => (
            <div class="rcs-agturn" key={turn.id}>
              <p class="rcs-agq">{turn.question}</p>
              {turn.phase === "running" ? (
                <p
                  class="rcs-agstatus"
                  role="status"
                  data-rcs-agent-status="running"
                  {...(turn.paused === true ? { "data-rcs-agent-paused": "true" } : {})}
                >
                  <span class="rcs-agspin" aria-hidden="true" />
                  {turn.paused === true ? t("agent.paused") : turn.status ?? t("agent.statusStart")}
                </p>
              ) : null}
              {turn.answer.length > 0 ? (
                <AgentMarkdown
                  text={turn.answer}
                  citations={turn.citations}
                  links={turn.links}
                  running={turn.phase === "running"}
                  onCite={(n) => {
                    const citation = turn.citations.get(n);
                    if (citation !== undefined) jump(citation);
                  }}
                  onPreview={(n, element) => previewCite(turn, n, element)}
                  previewN={preview?.turnId === turn.id ? preview.n : undefined}
                  t={t}
                />
              ) : null}

              {turn.phase === "error" && turn.error !== undefined ? (
                <div
                  class={`rcs-notice ${HINT_CODES.has(turn.error.code) ? "rcs-notice--hint" : "rcs-notice--error"}`}
                  data-rcs-agent-error={turn.error.code}
                >
                  <span>{agentErrorText(turn.error.code, t, provider)}</span>
                  {HINT_CODES.has(turn.error.code) ? null : (
                    <button type="button" class="rcs-button" disabled={running} onClick={() => retry(turn)}>
                      {t("agent.retry")}
                    </button>
                  )}
                </div>
              ) : null}

              {turn.phase === "aborted" ? (
                <p class="rcs-agmeta" data-rcs-agent-aborted="true">
                  {t("agent.aborted")}
                </p>
              ) : null}

              {turn.sourcesGone === true ? (
                <p class="rcs-agmeta" data-rcs-agent-sources-gone="true">
                  {t("agent.sourcesGone")}
                </p>
              ) : null}

              {turn.truncated === true ? (
                <p class="rcs-agmeta" data-rcs-agent-truncated="true">
                  {t("agent.tooLong")}
                </p>
              ) : null}

              {turn.truncatedByLimit === true ? (
                <p class="rcs-agmeta" data-rcs-agent-cutoff="true">
                  {t("agent.cutOff")}
                </p>
              ) : null}

              {turn.trimmedTurns !== undefined ? (
                <p class="rcs-agmeta" data-rcs-agent-trimmed={turn.trimmedTurns}>
                  {t("agent.trimmed", { total: turn.trimmedTurns })}
                </p>
              ) : null}

              {turn.inputTokens !== undefined ? (
                <p class="rcs-agmeta" data-rcs-agent-input-tokens={turn.inputTokens}>
                  {t("agent.inputTokens", { total: turn.inputTokens })}
                </p>
              ) : null}

              <Sources
                t={t}
                language={language}
                citations={[...turn.citations.values()].sort((a, b) => a.n - b.n)}
                texts={turn.texts}
                onJump={jump}
              />

              {turn.restored === true ? (
                <button
                  type="button"
                  class="rcs-button rcs-button--ghost"
                  data-rcs-agent-ask-again
                  disabled={running}
                  onClick={() => send(turn.question)}
                >
                  {t("agent.askAgain")}
                </button>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      {!open && turns.length > 0 ? (
        <button
          type="button"
          class="rcs-agpeek"
          ref={peekRef}
          aria-expanded="false"
          onClick={() => setOpen(true)}
        >
          <span class="rcs-agpeekicon" aria-hidden="true">
            <Icon name="check" />
          </span>
          <span class="rcs-agpeektext">
            <b>{t("agent.title")}:</b> {peekText(turns[turns.length - 1] as Turn, t)}
          </span>
          <span class="rcs-agpeekmore">
            {t("agent.reopen")}
            <Icon name="caret" />
          </span>
        </button>
      ) : null}

      <form
        class="rcs-agcompose"
        onSubmit={(event) => {
          event.preventDefault();
          send(draft);
        }}
      >
        <div class="rcs-agline">
          <label class="rcs-visually-hidden" for="rcs-agent-q">
            {t("agent.questionLabel")}
          </label>
          <textarea
            id="rcs-agent-q"
            ref={inputRef}
            class="rcs-aginput"
            rows={1}
            value={draft}
            placeholder={placeholderLabel(t, scope.count)}
            onFocus={() => setOpen(true)}
            onInput={(event) => {
              setDraft((event.currentTarget as HTMLTextAreaElement).value);
              setOpen(true);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                send(draft);
              }
              if (event.key === "Escape") {
                event.stopPropagation();
                collapsedByUser.current = true;
                setOpen(false);
                stop();
              }
            }}
          />
        </div>
        {/* The grey bar below the input, as Rocket.Chat's message composer has
            it (draft, point 5): sign, model badge, hint, send. */}
        <div class="rcs-agbar">
          <span class="rcs-aglead" aria-hidden="true">
            <Icon name="spark" />
          </span>
          <span class={`rcs-agmodel${external ? " rcs-agmodel--ext" : ""}`} title={t("agent.providerTitle")}>
            <span class="rcs-agdot" aria-hidden="true" />
            {provider}
            <span class="rcs-agwhere">· {external ? t("agent.providerExternal") : t("agent.providerLocal")}</span>
          </span>
          <span class="rcs-agfoot">{t("agent.footNote")}</span>
          {running ? (
            <button
              type="button"
              class="rcs-agsend rcs-agsend--stop"
              onClick={stop}
              aria-label={t("agent.stop")}
              title={t("agent.stop")}
            >
              <Icon name="stop" />
            </button>
          ) : (
            <button
              type="submit"
              class="rcs-agsend"
              disabled={draft.trim().length === 0}
              aria-label={t("agent.ask")}
              title={t("agent.ask")}
            >
              <Icon name="send" />
            </button>
          )}
        </div>
      </form>
      {open && turns.length > 0 ? (
        <div
          class={`rcs-aggrip${gripping ? " rcs-aggrip--active" : ""}`}
          role="separator"
          tabIndex={0}
          aria-orientation="horizontal"
          aria-label={t("agent.resize")}
          aria-valuemin={AGENT_MIN_HEIGHT}
          aria-valuemax={maxPx}
          aria-valuenow={height ?? 420}
          data-rcs-agent-grip="true"
          onPointerDown={(event) => {
            const conv = convRef.current;
            if (conv === null || event.button !== 0) return;
            event.preventDefault();
            (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
            dragRef.current = { startY: event.clientY, startHeight: conv.offsetHeight };
            setGripping(true);
          }}
          onPointerMove={(event) => {
            const drag = dragRef.current;
            if (drag === null) return;
            resizeTo(drag.startHeight + (event.clientY - drag.startY), false);
          }}
          onPointerUp={(event) => {
            if (dragRef.current === null) return;
            dragRef.current = null;
            setGripping(false);
            (event.currentTarget as HTMLElement).releasePointerCapture?.(event.pointerId);
            writeHeight(browserStorage(), currentHeight());
          }}
          onPointerCancel={() => {
            dragRef.current = null;
            setGripping(false);
          }}
          onKeyDown={(event) => {
            // With Alt the key belongs to the panel (same step, once).
            if (event.altKey) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              stepHeight(event.key === "ArrowDown" ? 24 : -24);
            } else if (event.key === "Home") {
              event.preventDefault();
              resizeTo(AGENT_MIN_HEIGHT, true);
            } else if (event.key === "End") {
              event.preventDefault();
              resizeTo(maxHeight(), true);
            }
          }}
        >
          <span class="rcs-aggripline" aria-hidden="true" />
        </div>
      ) : null}
      {preview !== undefined
        ? (() => {
            const turn = turns.find((entry) => entry.id === preview.turnId);
            const citation = turn?.citations.get(preview.n);
            if (citation === undefined) return null;
            return (
              <div
                class={`rcs-agsrcpop${preview.above ? "" : " rcs-agsrcpop--below"}`}
                id="rcs-cite-preview"
                role="tooltip"
                data-rcs-cite-preview={citation.n}
                style={{ top: `${preview.top}px`, left: `${preview.left}px` }}
              >
                <span class="rcs-agsrcpoph">
                  <span class="rcs-agcite">{citation.n}</span>
                  <span class="rcs-agwho">{citation.author ?? t("agent.unknownAuthor")}</span>
                  <span class="rcs-agm">
                    {citation.room !== undefined ? `${citation.room} · ` : ""}
                    {formatTime(citation.ts, language)}
                  </span>
                </span>
                <span class="rcs-agpoptx">{turn?.texts.get(preview.n) ?? ""}</span>
                <span class="rcs-agpophint">{t("agent.sourceHint")}</span>
              </div>
            );
          })()
        : null}
    </section>
  );
}
