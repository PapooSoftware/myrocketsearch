// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Results page and administration (plan section 7 and 9).
 *
 * One state, one source: the address line. Every search and every filter
 * writes itself into the URL; forward and back navigation reads it back in.
 * Thereby every state is shareable and survives a reload.
 *
 * The page is deliberately built without a router: there are exactly two views
 * (search and administration), distinguished by `?view=admin`.
 *
 * The structure follows design v6: sticky head with search line and filter chips,
 * hit list by days, facets on the right, agent question line and footer.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  ApiError,
  createApi,
  type AgentConfig,
  type ClientConfig,
  type ContextResponse,
  type ExportFormat,
  type PublicStatus,
  type SavedAgent,
  type SavedEntry,
  type SavedScope,
  type SearchHit,
  type SearchResponse,
  type SuggestResponse,
  type Tokens,
} from "./api.ts";
import { FilterChips, SortSelect } from "./filters.tsx";
import { AgentView } from "./agent/panel.tsx";
import { ExportBar, HitList, type ContextState, type MoreResult } from "./hits.tsx";
import { countLabel, hitCountOf } from "./hitcount.ts";
import { saveFile } from "./download.ts";
import { Icon } from "./icons.tsx";
import { EmptyState, Facets, Footer, SideColumn } from "./panels.tsx";
import { SavedSearches } from "./saved.tsx";
import { DEFAULT_OPENER, ShortcutKeys } from "./shortcuts.tsx";
import { AdminPanel } from "./admin/panel.tsx";
import { createTranslator, effectiveLanguage, errorText, warningText, type Translator } from "./i18n.ts";
import { legacySearch, readCarried, takeHandoff, writeCarried } from "../history-state.ts";
import {
  addressSearch,
  appendPage,
  defaultSortOf,
  embedMode,
  hasAnyFilter,
  hasSyntaxFilter,
  pickAuthor,
  parseState,
  permalink,
  pruneRecent,
  serializeState,
  toParams,
  withoutSyntaxFilter,
  type RecentEntry,
  type UIState,
} from "./state.ts";
import { syntaxChips } from "./syntax.ts";

/* --------------------------------------------------------------- recent */

const RECENT_KEY = "rcs:recent";
const RECENT_MAX = 4;
/**
 * Delay of the suggestion list after the last character (K-012).
 *
 * It is the visible delay: the timer is set anew with every character,
 * so the list appears only once the typing rests briefly. Measured on
 * 03.12.2026 with 200 ms: 232 ms after the last character and 742 ms for a
 * whole word; with 100 ms it is 129 ms. The value stays below the specification
 * of 200 ms. The service's limit is 600 suggestion requests per person and
 * minute (src/search/routes.ts); 100 ms sits exactly at it arithmetically (ten
 * keystrokes per second, for one minute), in normal typing a gap remains,
 * and a 429 swallows the page silently — then only the list is missing.
 */
const SUGGEST_DELAY_MS = 100;

function readRecent(): RecentEntry[] {
  try {
    const raw = window.localStorage.getItem(RECENT_KEY);
    if (raw === null) return [];
    const value = JSON.parse(raw) as unknown;
    if (!Array.isArray(value)) return [];
    // Formerly only strings stood there; such entries have no
    // timestamp and cannot prove their deadline — they drop out.
    const entries = value
      .map((entry): RecentEntry | undefined => {
        if (typeof entry === "string") return undefined;
        if (typeof entry !== "object" || entry === null) return undefined;
        const record = entry as { q?: unknown; at?: unknown };
        if (typeof record.q !== "string" || typeof record.at !== "number") return undefined;
        return { q: record.q, at: record.at };
      })
      .filter((entry): entry is RecentEntry => entry !== undefined);
    return pruneRecent(entries, Date.now()).slice(0, RECENT_MAX);
  } catch {
    return [];
  }
}

function writeRecent(entries: RecentEntry[]): RecentEntry[] {
  const next = pruneRecent(entries, Date.now()).slice(0, RECENT_MAX);
  try {
    window.localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // Without storage the list stays in memory for this session.
  }
  return next;
}

/**
 * The type with which the file is created in the browser. It only decides how the
 * browser stores it; the content was produced by the service (K-048).
 */
const EXPORT_TYPES: Record<ExportFormat, string> = {
  csv: "text/csv;charset=utf-8",
  md: "text/markdown;charset=utf-8",
  json: "application/json;charset=utf-8",
};

/** Without a search there are no hits; the list stays anyway, so that a
 *  quote of the agent can reload and show its message. */
const NO_RESULT: SearchResponse = {
  total: 0,
  hits: [],
  facets: { rooms: [], authors: [] },
  warnings: [],
  tookMs: 0,
};

/** Limit of the saved searches per person; the service delivers that many as well. */
const SAVED_MAX = 20;

/**
 * Wait for the loader's answer after a request for a new
 * session token (card K-027). If it does not come — the page stands in a
 * foreign iframe, the deployment with its own hostname does not carry the message,
 * or the exchange hangs —, the notice stands afterwards instead of an empty
 * area. The notice clears itself as soon as the search succeeds.
 */
const SESSION_REPLY_MS = 10_000;

/** The search state of a saved search as a change to the address. */
function scopePatch(entry: SavedEntry): Partial<UIState> {
  return {
    q: entry.q,
    rooms: entry.rooms,
    authors: entry.authors,
    authorsFree: entry.authorsFree,
    after: entry.after,
    before: entry.before,
    hasFile: entry.hasFile,
    threads: entry.threads as UIState["threads"],
    sort: entry.sort as UIState["sort"],
    view: "search",
  };
}

/**
 * The same search — everything an entry restores. The sort order is not part of
 * it (a change of order is the same search) and neither is `authorsFree`: it is
 * the free text behind an author chip, display only, and always part of
 * `authors`.
 */
function sameSearch(left: SavedScope, right: SavedScope): boolean {
  const sameList = (a: string[], b: string[]): boolean => {
    if (a.length !== b.length) return false;
    const sorted = [...b].sort();
    return [...a].sort().every((value, index) => value === sorted[index]);
  };
  return (
    left.q === right.q &&
    left.after === right.after &&
    left.before === right.before &&
    left.hasFile === right.hasFile &&
    left.threads === right.threads &&
    sameList(left.rooms, right.rooms) &&
    sameList(left.authors, right.authors)
  );
}

/** An entry without a history; the field disappears so that the button does not stay. */
function withoutAgent(entry: SavedEntry): SavedEntry {
  const copy: SavedEntry = { ...entry };
  delete copy.agent;
  return copy;
}

/**
 * The list's numbers survive a renewed save (K-049): `lastSeen`
 * does not change with it, so the number still belongs to the entry. Without this
 * step the page build would lose the dot, and on the next load it would stand
 * there again.
 */
function withCountsOf(entry: SavedEntry, previous: SavedEntry | undefined): SavedEntry {
  if (previous === undefined) return entry;
  const copy: SavedEntry = { ...entry };
  if (previous.newCount !== undefined) copy.newCount = previous.newCount;
  if (previous.fixedPeriod === true) copy.fixedPeriod = true;
  return copy;
}

export interface AppProps {
  basePath: string;
  getTokens: () => Tokens;
  /** Address generation of the loader; the frame returns it with every state. */
  getGeneration?: () => number;
  /**
   * Asks the embedding loader for a new session token (card K-027).
   * If it is missing, the page stands on its own — then there is no loader that
   * could exchange, and the notice stays without a button.
   */
  onNeedSession?: () => void;
}

/**
 * Does the page run in the loader's frame? Only then does the loader take the search
 * out. A parent frame with a foreign origin (own hostname,
 * docs/security.md) gets no message: the page does not know its origin,
 * and a message to `window.location.origin` would never arrive there.
 */
function parentIsLoader(): boolean {
  if (window.parent === window) return false;
  try {
    return window.parent.location.origin === window.location.origin;
  } catch {
    return false;
  }
}

/**
 * The keys that may stand in the frame's own address: they name the view, not
 * the search. `back` belongs to the frame (K-077), `embed` to its display mode.
 */
const FRAME_ADDRESS_KEYS = ["view", "embed", "back"] as const;

/**
 * The state of this document, taken once at mount.
 *
 * `history.state` carries it. An old link that still names it in the address
 * (bookmark, chat message, a spec's entry) opens that search once; the address
 * is cleaned in the same step, so the next request of this page carries nothing.
 */
function takeCarriedSearch(): string {
  const carried = readCarried(window.history);
  if (carried.length > 0) return carried;
  const legacy = legacySearch(window.location.search);
  if (legacy.length > 0) {
    // `kept` stays empty on purpose: the legacy state names content only, and a
    // non-empty `kept` would delete `embed`/`view`/`back` from the address —
    // exactly the keys an old shared link carries.
    writeCarried(window.history, window.location, legacy, false, []);
    return legacy;
  }
  // The standalone display mode hands the state over across the document change.
  const handoff = takeHandoff(window.sessionStorage);
  if (handoff.length > 0) {
    // Also into this document's own entry: a reload of the search page alone must
    // find it again (2.0.0).
    writeCarried(window.history, window.location, handoff, false, FRAME_ADDRESS_KEYS);
  }
  return handoff;
}

/** The state of the current history entry; `""` when the entry carries none. */
function carriedSearch(): string {
  return readCarried(window.history);
}

/**
 * The state this document starts with: the carried search, plus the display
 * keys from its own address.
 *
 * `view`, `embed` and `back` describe the frame, not the search — they keep
 * standing in the address (K-077) and are read from there. A reload of the frame
 * alone thus finds its display mode again, and so does the administration in the
 * content area.
 */
function initialFrameState(): UIState {
  const next = parseState(`?${takeCarriedSearch()}`);
  const own = new URLSearchParams(window.location.search);
  next.embed = embedMode(own.get("embed"));
  next.view = own.get("view") === "admin" ? "admin" : "search";
  next.back = own.get("back") === "admin" ? "admin" : "search";
  return next;
}

export function App({ basePath, getTokens, getGeneration, onNeedSession }: AppProps) {
  const api = useMemo(() => createApi({ basePath, getTokens }), [basePath, getTokens]);
  const [config, setConfig] = useState<ClientConfig | undefined>();
  /** The first search starts only after the answer of the service. */
  const [configReady, setConfigReady] = useState(false);
  const [agentConfig, setAgentConfig] = useState<AgentConfig | undefined>();
  const [status, setStatus] = useState<PublicStatus | undefined>();
  /**
   * The state of this document: carried in `history.state`, or — once — from an
   * old link that still names it in the address. That link is then cleaned, so
   * the next request of this page carries nothing (2.0.0).
   */
  const [state, setState] = useState<UIState>(() => initialFrameState());
  const [text, setText] = useState(state.q);
  const [result, setResult] = useState<SearchResponse | undefined>();
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | undefined>();
  /** The rejected call; its code decides the sentence of the notice (K-101a). */
  const [searchFailure, setSearchFailure] = useState<ApiError | undefined>();
  /**
   * The request to the loader is placed (card K-027). After a
   * restart of the service a 401 only means that the own token is gone; only the
   * loader can trigger the exchange. Therefore ask once — not per request.
   */
  const sessionAsked = useRef(false);
  /** After the request the second run is rejected too: the exchange failed. */
  const [sessionFailed, setSessionFailed] = useState(false);
  /** Waits for the answer of the loader; without it the notice stands. */
  const sessionReply = useRef<number | undefined>(undefined);
  const [helpOpen, setHelpOpen] = useState(false);
  /** The shortcut overview lies above the page (card K-050). */
  const [keysOpen, setKeysOpen] = useState(false);
  const [context, setContext] = useState<ContextState | undefined>();
  const [refreshKey, setRefreshKey] = useState(0);
  const [suggest, setSuggest] = useState<SuggestResponse | undefined>();
  /** Selected suggestion for the keyboard and aria-activedescendant. */
  const [activeIndex, setActiveIndex] = useState(-1);
  /** After Escape, Tab or a click beside, the list stays closed until typing resumes. */
  const [dismissed, setDismissed] = useState(false);
  const [focused, setFocused] = useState(false);
  /**
   * The person chose the field themselves (pointer, Tab, slash). The
   * focus that the page sets itself on build does not count (K-092).
   */
  const [chosen, setChosen] = useState(false);
  const [recent, setRecent] = useState<RecentEntry[]>(() => readRecent());
  const formRef = useRef<HTMLFormElement | null>(null);
  const headRef = useRef<HTMLDivElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  /** Person names resolved once (user name -> name) for the chips. */
  const [authorLabels, setAuthorLabels] = useState<Map<string, string>>(() => new Map());
  const [agentClose, setAgentClose] = useState(0);
  /** The own saved searches, newest first (K-024). */
  const [saved, setSaved] = useState<SavedEntry[]>([]);
  const [savedError, setSavedError] = useState(false);
  /** The entry whose state currently stands in the address. */
  const [savedActive, setSavedActive] = useState<string | undefined>();
  /** The history that the agent panel shows as a completed round. */
  const [restored, setRestored] = useState<SavedAgent | undefined>();
  /**
   * Whether a finished agent answer stands on screen (2.0.0 point 1). It carries
   * no content: the service keeps the run in a slot and the click moves it into
   * the store. It decides two things here — that "Save search" is enabled even
   * without a term, and that the click asks for the answer.
   */
  const [agentAnswer, setAgentAnswer] = useState(false);
  /**
   * Counts opened entries. The history comes with its own request;
   * a late answer may not overwrite an entry that the person
   * has opened in the meantime.
   */
  const openedSaved = useRef(0);
  const [restoreSignal, setRestoreSignal] = useState(0);
  /** Counts "refresh search": the search runs anew even with the same state. */
  const [reloadSignal, setReloadSignal] = useState(0);
  /**
   * The scope of a save the person triggered and the store rejected with 401
   * (card K-027); after a new login it is caught up once, with exactly this
   * scope and only when the renewed session is the same person. Without this
   * marker every renewal would write the entry anew and set its `updatedAt` —
   * the "recently used" list would then sort by renewals instead of by use.
   * Only one scope is remembered: a second rejected click replaces the first,
   * as it did before 1.1.0 point 12.
   */
  const saveRetryScope = useRef<{ scope: SavedScope; userId: string | undefined } | null>(null);

  /**
   * A quote points to a message that does not stand among the loaded hits:
   * the agent reads more than a search shows. It is fetched via the
   * context and shown as a hit row — otherwise the click would cause
   * nothing visible. The identifier is stable so that the hit list does not
   * repeat its jump on every render of the frame.
   */
  const resultRef = useRef(result);
  resultRef.current = result;
  const loadCited = useCallback(
    async (id: string): Promise<SearchHit | undefined> => {
      const answer = await api.context(id).catch(() => undefined);
      if (answer === undefined) return undefined;
      const message = answer.message;
      return {
        id: message.id,
        rid: message.rid,
        roomName: facetRoomNamesOf(resultRef.current).get(message.rid),
        author: message.author,
        ts: message.ts,
        snippet: message.text,
        hasFile: message.hasFile === true,
        isThreadReply: message.tmid !== undefined,
        ...(message.attachmentNames !== undefined ? { attachmentNames: message.attachmentNames } : {}),
      };
    },
    [api],
  );

  /**
   * The language of the display (card K-030): the service resolves it
   * (account language, then ui.language, then English). Until the configuration is
   * there, the fallback English applies.
   */
  const language = effectiveLanguage(config?.language);
  const t = useMemo(() => createTranslator(language), [language]);
  /**
   * The search without the page cursor: from it the hit list recognises whether a
   * larger list is attached or a different search has begun (K-036).
   */
  const searchKey = useMemo(() => serializeState(state), [state]);

  // The day headings stick below the head: its height is measured,
  // not estimated (the head grows with help and filters).
  useEffect(() => {
    const element = headRef.current;
    if (element === null) {
      document.documentElement.style.removeProperty("--rcs-headh");
      return;
    }
    const update = (): void =>
      document.documentElement.style.setProperty("--rcs-headh", `${element.offsetHeight + 8}px`);
    update();
    const Observer = window.ResizeObserver;
    if (Observer === undefined) return;
    const observer = new Observer(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [state.view, config, helpOpen]);

  // Fetch configuration, provider identifier and administrator role once. The
  // administration endpoint always answers with 200 and names the role in the field
  // `admin`; it is queried once per login (K-025 d).
  useEffect(() => {
    let cancelled = false;
    api
      .config()
      .then((value) => {
        if (!cancelled) {
          setConfig(value);
          setConfigReady(true);
        }
      })
      .catch(() => {
        // Without an answer the default (newest) applies; the search may not wait.
        if (!cancelled) setConfigReady(true);
      });
    api
      .agentConfig()
      .then((value) => {
        if (!cancelled) setAgentConfig(value);
      })
      .catch(() => undefined);
    api
      .status()
      .then((value) => {
        if (!cancelled) setStatus(value);
      })
      .catch(() => undefined);
    // The saved searches hang on the login; without it the
    // list stays empty, and a missing account is not an error (401).
    api
      .savedEntries()
      .then((entries) => {
        if (!cancelled) {
          setSaved(entries);
          setSavedError(false);
        }
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        setSavedError(!(reason instanceof ApiError && reason.status === 401));
      });
    return () => {
      cancelled = true;
    };
  }, [api, refreshKey]);

  useEffect(() => {
    document.documentElement.lang = language;
  }, [language]);

  // The administration can set a different default sort. It applies
  // when the address names none; an explicit choice in the link stays.
  const appliedSortDefault = useRef(false);
  useEffect(() => {
    if (!config || appliedSortDefault.current) return;
    appliedSortDefault.current = true;
    if (new URLSearchParams(carriedSearch()).get("sort") !== null) return;
    const preferred = defaultSortOf(config);
    setState((current) => (current.sort === preferred ? current : { ...current, sort: preferred }));
  }, [config]);

  // Back/forward reads the state of the history entry anew.
  useEffect(() => {
    const onPop = (): void => {
      const next = parseState(`?${carriedSearch()}`);
      if (new URLSearchParams(carriedSearch()).get("sort") === null) next.sort = defaultSortOf(config);
      // Display options belong to the frame, not to the search (see the
      // `rc-search:apply` handler): they stand in the frame's own address.
      const own = new URLSearchParams(window.location.search);
      next.embed = embedMode(own.get("embed"));
      next.view = own.get("view") === "admin" ? "admin" : "search";
      setState(next);
      setText(next.q);
      setSuggest(undefined);
    };
    window.addEventListener("popstate", onPop);
    // Guarded like in hits.tsx (K-082): a flush can land after the environment is gone.
    return () => {
      if (typeof window !== "undefined") window.removeEventListener("popstate", onPop);
    };
  }, [config]);

  // The hint at the search line promises "/" as a jump into the field; here is
  // the handler for it. It does not take effect while another input field has the
  // focus, so that "/" stays a character there.
  useEffect(() => {
    // The shortcut overview lies above the page (K-050): while it is open,
    // the jump may not pull the focus behind the veil — otherwise
    // it stands in the field, and the box's Tab trap no longer sees an event.
    if (state.view === "admin" || keysOpen) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey) return;
      const active = document.activeElement;
      if (active instanceof HTMLElement && active.closest("input, textarea, select, [contenteditable='true']") !== null) {
        return;
      }
      event.preventDefault();
      const field = document.querySelector<HTMLInputElement>("#rcs-q");
      field?.focus();
      field?.select();
      // The shortcut is the deliberate choice of the field (K-092): here the
      // cursor stands in the empty field, and "recently searched" belongs to it.
      setChosen(true);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      if (typeof window !== "undefined") window.removeEventListener("keydown", onKey);
    };
  }, [state.view, keysOpen]);

  // Tab selects the field when the focus comes in from outside (K-092): the
  // keypress is still heard by the previous element, the field itself does not see it.
  // Like the jump with "/" it does not take effect behind an open box (K-050).
  useEffect(() => {
    if (state.view === "admin" || keysOpen) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Tab") setChosen(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [state.view, keysOpen]);

  // "?" opens the shortcut overview (K-050), Ctrl+/ does the same for
  // keyboards without a question mark. Like the jump into the field it does not take effect
  // while an input field has the focus: there "?" stays a character.
  // Rocket.Chat also binds "Shift+?" (its own overview in the
  // client document); the two handlers do not see each other because this page runs in
  // its own frame.
  useEffect(() => {
    if (state.view === "admin") return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.altKey || event.repeat) return;
      const help = event.key === "?" || (event.key === "/" && (event.ctrlKey || event.metaKey));
      if (!help) return;
      const active = document.activeElement;
      if (active instanceof HTMLElement && active.closest("input, textarea, select, [contenteditable='true']") !== null) return;
      event.preventDefault();
      setKeysOpen((open) => !open);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [state.view]);

  // The shortcut overview belongs to the search (K-050): in the administration it
  // does not exist, and a switch there — the back button of the address line
  // reaches it, the veil blocks only pointers — takes it along. Without that
  // it would stand there again unasked on the way back, and its Escape priority
  // would swallow one press in the administration.
  useEffect(() => {
    if (state.view === "admin") setKeysOpen(false);
  }, [state.view]);

  // The loader reports reloaded login values through an event.
  useEffect(() => {
    const onRefresh = (): void => setRefreshKey((value) => value + 1);
    window.addEventListener("rc-search:refresh", onRefresh);
    return () => window.removeEventListener("rc-search:refresh", onRefresh);
  }, []);

  // Click on the magnifier symbol in the header (card K-020): the search page
  // comes forward — the agent panel folds back to the hit list, the cursor
  // stands in the search line. The wish can arrive before this listener
  // hangs; therefore main.tsx notes it down and here it is checked on build.
  useEffect(() => {
    const flag = window as unknown as { __rcsFocusPending?: boolean; __rcsFocusFront?: boolean };
    const onFocusRequest = (): void => {
      flag.__rcsFocusPending = false;
      // Only the click brings the search forward; loading the page sets the
      // cursor without slamming an open panel shut.
      if (flag.__rcsFocusFront === true) {
        flag.__rcsFocusFront = false;
        setAgentClose((value) => value + 1);
      }
      // The field only comes into being with the rendered page (login, first
      // search). Therefore keep at it for up to five seconds.
      const started = Date.now();
      const grab = (): void => {
        const field = document.querySelector<HTMLInputElement>("#rcs-q");
        if (field !== null) {
          // The focus that the page sets itself is no choice of the field
          // (K-092): the marker of an earlier Tab move may not
          // open it, otherwise the window would stand there empty.
          setChosen(false);
          field.focus();
          field.select();
          if (document.activeElement === field) return;
        }
        if (Date.now() - started < 5_000) requestAnimationFrame(grab);
      };
      requestAnimationFrame(grab);
    };
    window.addEventListener("rc-search:focus", onFocusRequest);
    if (flag.__rcsFocusPending === true) onFocusRequest();
    return () => window.removeEventListener("rc-search:focus", onFocusRequest);
  }, []);

  const navigate = useCallback(
    (patch: Partial<UIState>) => {
      const next: UIState = { ...state, ...patch };
      const search = addressSearch(next, defaultSortOf(config));
      // The state travels in `history.state`; the address keeps the display
      // mode only (2.0.0 — a term in an address is a term in every access log
      // on the way).
      const own = serializeState(next, defaultSortOf(config));
      if (next.embed === "home" && window.parent !== window) {
        // In the main area of the start page the client's page leads the
        // history: it writes the state and creates the entry. The frame
        // only reports it, otherwise there would be two histories side by side.
        // The own history entry keeps the display mode (embed, view) in doing so:
        // it is the only source from which the frame pulls it again after a
        // forward/back or reload.
        writeCarried(window.history, window.location, own, false, FRAME_ADDRESS_KEYS);
        window.parent.postMessage(
          { type: "rc-search:state", search, push: true, generation: getGeneration?.() ?? 0 },
          window.location.origin,
        );
      } else {
        writeCarried(window.history, window.location, own, true, FRAME_ADDRESS_KEYS);
      }
      setState(next);
      if (patch.q !== undefined) setText(next.q);
      setSuggest(undefined);
      setDismissed(true);
    },
    [state, config],
  );

  const saveNow = useCallback(
    async (scope: SavedScope): Promise<void> => {
      // The answer that stands on screen goes along only through the click, and
      // only when it is still there (2.0.0 point 1).
      const withAgent = agentAnswer;
      try {
        const entry = await api.saveSearch(scope, withAgent);
        setSaved((current) => {
          const merged = withCountsOf(entry, current.find((item) => item.id === entry.id));
          return [merged, ...current.filter((item) => item.id !== entry.id)].slice(0, SAVED_MAX);
        });
        // The entry of the visible search is thus the opened one: "refresh
        // search" always stands on the entry that matches the address.
        setSavedActive(entry.id);
        setSavedError(false);
        // The service moved the run into the store; a second click must not ask
        // for it again. Only when the entry really carries it: after a restart
        // the slot is gone, and then the offer stays — a retry after the next run
        // must still be possible.
        if (withAgent && entry.agent !== undefined) setAgentAnswer(false);
      } catch (reason) {
        // Without a login there is nothing to save; that is not an error of the
        // store and should not appear as one. The clicked scope is caught up
        // once after a new login of the same person (card K-027).
        if (reason instanceof ApiError && reason.status === 401) {
          saveRetryScope.current = { scope, userId: getTokens().userId };
        } else setSavedError(true);
      }
    },
    [api, getTokens, agentAnswer],
  );

  const openSaved = useCallback(
    (entry: SavedEntry): void => {
      setSavedActive(entry.id);
      // "All seen" (K-049): the number disappears at once, the service notes
      // the moment. An error there is none of the search — on the
      // next build the number then stands there again.
      setSaved((current) => current.map((item) => (item.id === entry.id ? { ...item, newCount: 0 } : item)));
      void api.markSavedSeen(entry.id).catch(() => undefined);
      navigate(scopePatch(entry));
      // Reload even with the same state: the entry can be old.
      setReloadSignal((value) => value + 1);
      if (entry.agent === undefined) {
        // Even without a history: the round of the previously opened search may not
        // stay standing.
        openedSaved.current += 1;
        setRestored(undefined);
        setRestoreSignal((value) => value + 1);
        return;
      }
      // The list carries only the question; the answer text comes with the entry.
      const token = openedSaved.current + 1;
      openedSaved.current = token;
      api
        .savedEntry(entry.id)
        .then((full) => {
          if (openedSaved.current !== token) return;
          setRestored(full.agent);
          setRestoreSignal((value) => value + 1);
        })
        .catch(() => {
          if (openedSaved.current !== token) return;
          setRestored(undefined);
          setRestoreSignal((value) => value + 1);
          setSavedError(true);
        });
    },
    [api, navigate],
  );

  /** Reload hits and facets with the saved state — without a new question. */
  const refreshSaved = useCallback(
    (entry: SavedEntry): void => {
      setSavedActive(entry.id);
      navigate(scopePatch(entry));
      setReloadSignal((value) => value + 1);
    },
    [navigate],
  );

  const deleteSaved = useCallback(
    async (entry: SavedEntry): Promise<void> => {
      try {
        await api.deleteSaved(entry.id);
        setSavedError(false);
      } catch (reason) {
        // An entry that a second window has already deleted is gone
        // here as well; everything else is an error.
        if (!(reason instanceof ApiError && reason.status === 404)) {
          setSavedError(true);
          return;
        }
      }
      setSaved((current) => current.filter((item) => item.id !== entry.id));
      if (savedActive === entry.id) {
        setSavedActive(undefined);
        // The answer of the deleted entry may not stay standing
        // above the list.
        setRestored(undefined);
        setRestoreSignal((value) => value + 1);
      }
    },
    [api, savedActive],
  );

  const clearSavedAgent = useCallback(
    async (entry: SavedEntry): Promise<void> => {
      try {
        await api.clearSavedAgent(entry.id);
        setSaved((current) => current.map((item) => (item.id === entry.id ? withoutAgent(item) : item)));
        setSavedError(false);
      } catch {
        setSavedError(true);
      }
    },
    [api],
  );

  const clearSavedAll = useCallback(async (): Promise<void> => {
    try {
      await api.clearSaved();
      setSaved([]);
      setSavedActive(undefined);
      setRestored(undefined);
      setRestoreSignal((value) => value + 1);
      setSavedError(false);
    } catch {
      setSavedError(true);
    }
  }, [api]);

  const savedScope = useMemo<SavedScope>(
    () => ({
      q: state.q,
      rooms: state.rooms,
      authors: state.authors,
      authorsFree: state.authorsFree,
      after: state.after,
      before: state.before,
      hasFile: state.hasFile,
      threads: state.threads,
      sort: state.sort,
    }),
    [state],
  );

  /** After an agent run the entry carries its history; the list fetches it. */
  const reloadSaved = useCallback((): void => {
    api
      .savedEntries()
      .then((entries) => {
        setSaved(entries);
        setSavedError(false);
      })
      .catch(() => undefined);
  }, [api]);

  /**
   * After a new login the store catches up a save the person triggered by click
   * (1.1.0 point 12: a search no longer lands in the list by itself). Written is
   * the scope of that click, not the one that stands on screen by now — and only
   * when the renewed session belongs to the same person: after a change of
   * account in this window the remembered scope is somebody else's search.
   */
  useEffect(() => {
    const pending = saveRetryScope.current;
    if (refreshKey === 0 || pending === null) return;
    saveRetryScope.current = null;
    if (pending.userId !== getTokens().userId) return;
    void saveNow(pending.scope).then(() => reloadSaved());
  }, [refreshKey, saveNow, reloadSaved, getTokens]);

  /**
   * "Refresh search" and the highlight belong to the entry that matches the
   * address. A clicked save marks its entry; without this effect the mark would
   * stay on it while the person searches on (1.1.0 point 12).
   */
  useEffect(() => {
    if (savedActive === undefined) return;
    const entry = saved.find((item) => item.id === savedActive);
    if (entry === undefined || sameSearch(entry, savedScope)) return;
    setSavedActive(undefined);
  }, [savedActive, saved, savedScope]);

  // The loader reports the state of the main area: forward/back, reload and a
  // shared link thus arrive in the frame.
  useEffect(() => {
    const onApply = (event: Event): void => {
      // The message is consumed: a later mount must not apply it again.
      delete (window as unknown as { __rcsApplyPending?: string }).__rcsApplyPending;
      const search = (event as CustomEvent<{ search?: string }>).detail?.search ?? "";
      const next = parseState(search.length > 0 ? `?${search}` : "");
      // An empty message is not an update for a frame that carries its own
      // state: in the overlay the state lives in the frame's entry, and an
      // empty echo (a reload of the frame, a loader without knowledge) would
      // wipe the search and an explicit sort (measured 09.12.2026). In the home
      // area an empty message does mean "the search ended" (K-032).
      const ownSearch = readCarried(window.history);
      if (search.length === 0 && ownSearch.length > 0 && new URLSearchParams(window.location.search).get("embed") !== "home") {
        return;
      }
      if (new URLSearchParams(search).get("sort") === null) next.sort = defaultSortOf(config);
      // Display options belong to the frame, not to the search state: without them
      // the frame would consider itself standalone and create a second history.
      const own = new URLSearchParams(window.location.search);
      next.embed = embedMode(own.get("embed"));
      next.view = own.get("view") === "admin" ? "admin" : "search";
      // The frame's own entry carries the state too: a reload of this document
      // alone must find it again (2.0.0).
      writeCarried(window.history, window.location, serializeState(next, defaultSortOf(config)), false, FRAME_ADDRESS_KEYS);
      setState(next);
      setText(next.q);
      setSuggest(undefined);
      setActiveIndex(-1);
      setDismissed(true);
      setContext(undefined);
    };
    window.addEventListener("rc-search:apply", onApply);
    // The loader's message can arrive before this listener exists (measured
    // 09.12.2026). It is noted on the window and redeemed here.
    const pending = (window as unknown as { __rcsApplyPending?: string }).__rcsApplyPending;
    if (typeof pending === "string") onApply(new CustomEvent("rc-search:apply", { detail: { search: pending } }));
    return () => window.removeEventListener("rc-search:apply", onApply);
  }, [config]);

  // When opening in the main area, the client page's address carries the state
  // even when it only comes from the frame (search text from the head field).
  useEffect(() => {
    if (state.embed !== "home" || window.parent === window) return;
    const search = addressSearch(state, defaultSortOf(config));
    // An empty state is not reported: on mount the frame may not have received
    // the loader's state yet (the message races the render), and an empty echo
    // would overwrite the state the loader had just written into its history
    // entry — reload and back would then lose the search (measured 09.12.2026).
    if (search.length === 0) return;
    window.parent.postMessage(
      { type: "rc-search:state", search, push: false, generation: getGeneration?.() ?? 0 },
      window.location.origin,
    );
    // Only on mount: later changes are reported by navigate() itself.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * Clears the deadline that waits for the answer of the loader (card K-027).
   */
  const clearSessionReply = (): void => {
    if (sessionReply.current !== undefined) {
      window.clearTimeout(sessionReply.current);
      sessionReply.current = undefined;
    }
  };

  /**
   * Asks the loader for a new session token (card K-027). One request per
   * attempt. If the answer stays away — the page stands in a foreign iframe,
   * or the deployment with its own hostname does not carry the message —, the
   * notice stands after the deadline instead of an empty area.
   *
   * The notice stays standing in doing so, even if the button starts a new attempt:
   * the click should not take the text away for ten seconds that it
   * is just confirming.
   */
  const askSession = useCallback((): void => {
    if (onNeedSession === undefined) return;
    sessionAsked.current = true;
    clearSessionReply();
    sessionReply.current = window.setTimeout(() => {
      sessionReply.current = undefined;
      if (sessionAsked.current) setSessionFailed(true);
    }, SESSION_REPLY_MS);
    onNeedSession();
  }, [onNeedSession]);

  useEffect(() => () => clearSessionReply(), []);

  // Search on every state change. A cancelled run no longer writes.
  useEffect(() => {
    if (state.view === "admin") return;
    // The first search waits for the configuration: otherwise it would run with the
    // default "newest" while the administration prescribes a different sort,
    // and the list jumps over briefly.
    if (!configReady) return;
    if (state.q.trim() === "" && !hasAnyFilter(state)) {
      listTurn.current += 1;
      setResult(undefined);
      setError(undefined);
      setLoading(false);
      return;
    }
    let cancelled = false;
    // Every new run replaces the deadline: the answer of the loader is then
    // either there or the 401 is assessed anew.
    clearSessionReply();
    setLoading(true);
    setError(undefined);
    setSearchFailure(undefined);
    setContext(undefined);
    api
      .search(toParams(state, defaultSortOf(config)))
      .then((value) => {
        if (cancelled) return;
        // A successful search ends the attempt: the next service restart
        // may ask for a token again.
        sessionAsked.current = false;
        clearSessionReply();
        setSessionFailed(false);
        listTurn.current += 1;
        setResult(value);
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        if (reason instanceof ApiError && reason.status === 401) {
          setError("auth");
          if (onNeedSession === undefined) return;
          // First 401: ask the loader. The next one only fails when
          // the exchange was rejected too (Rocket.Chat login expired).
          if (!sessionAsked.current) {
            askSession();
            return;
          }
          setSessionFailed(true);
          return;
        }
        // K-100: Before the first index the search is not an error but a
        // state — the service names it by the trait, not by the text.
        if (reason instanceof ApiError && reason.code === "index_building") {
          setError("building");
          return;
        }
        setError("error");
        setSearchFailure(reason instanceof ApiError ? reason : undefined);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, state, refreshKey, reloadSignal, configReady, onNeedSession, askSession]);

  // Suggestions while typing: throttled. After Enter the list stays closed (dismissed),
  // until the user touches or types in the field again — otherwise it would stand
  // open again at once, because the text stays unchanged. A click into the field
  // opens it again, also for the term already searched.
  //
  // The wait is the time until the visible list AFTER the last character
  // (K-012): at 200 ms it stood measured only after 232 ms, and because every
  // character resets the timer, a whole word waited 742 ms. The service
  // answers in around 15 ms; the number and its reserve stand at
  // SUGGEST_DELAY_MS.
  useEffect(() => {
    if (state.view === "admin" || config?.suggestions === false || dismissed) {
      setSuggest(undefined);
      setActiveIndex(-1);
      return;
    }
    const trimmed = text.trim();
    if (trimmed.length < 3) {
      setSuggest(undefined);
      setActiveIndex(-1);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      api
        .suggest({ ...toParams(state, defaultSortOf(config)), q: trimmed, limit: 5 })
        .then((value) => {
          if (cancelled) return;
          setSuggest(value);
          setActiveIndex(-1);
        })
        .catch(() => undefined);
    }, SUGGEST_DELAY_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [api, text, config?.suggestions, state, dismissed]);

  // The window needs content or a deliberate choice of the field (K-092): the
  // focus that the page sets itself on build no longer opens it — otherwise
  // it would stand there on opening, empty, and cover the agent. With an empty field
  // it shows "recently searched" and the syntax help after a click.
  const showSuggestPanel =
    focused &&
    dismissed === false &&
    state.view === "search" &&
    config?.suggestions !== false &&
    (text !== "" || chosen);

  // A click outside closes the panel; the capture listener runs before the click.
  // It hangs on the visible panel, not on a loaded answer: the panel also stands
  // with no answer yet (empty field with the history, one or two characters, the
  // debounce window, a failed request), and a click beside has to close it there
  // too (K-105 review). The exemption is the search form (field and its buttons)
  // and the panel itself (selection, syntax shortcuts) — both are work on the
  // suggestion. The header block also carries the heading and the filters, and a
  // click there is "beside".
  useEffect(() => {
    if (!showSuggestPanel) return;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Element | null;
      if (!target) return;
      if (formRef.current?.contains(target)) return;
      if (popRef.current?.contains(target)) return;
      setSuggest(undefined);
      setActiveIndex(-1);
      setDismissed(true);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, [showSuggestPanel]);

  const typedRow = useMemo(() => {
    const trimmed = text.trim();
    if (trimmed === "" || suggest === undefined) return undefined;
    return { label: trimmed, total: suggest.typed };
  }, [text, suggest]);

  // The arrow keys lead over words AND recently searched: otherwise the
  // second list would be unreachable without a mouse, because Tab closes the panel.
  const wordCount = (typedRow !== undefined ? 1 : 0) + (suggest?.terms.length ?? 0);
  const rows = useMemo(() => {
    const list: Array<{ label: string; total?: number; typed: boolean; recent: boolean }> = [];
    if (typedRow !== undefined) list.push({ ...typedRow, typed: true, recent: false });
    for (const term of suggest?.terms ?? []) list.push({ label: term.word, total: term.total, typed: false, recent: false });
    for (const entry of recent) list.push({ label: entry.q, typed: false, recent: true });
    return list;
  }, [typedRow, suggest, recent]);

  const listOpen = wordCount > 0;

  const submit = (event?: Event): void => {
    event?.preventDefault();
    const q = text.trim();
    if (q.length > 0) setRecent(writeRecent([{ q, at: Date.now() }, ...recent.filter((entry) => entry.q !== q)]));
    navigate({ q });
  };

  const choose = (entry: { label: string; typed: boolean }): void => {
    setText(entry.label);
    setActiveIndex(-1);
    const q = entry.label.trim();
    if (q.length > 0) setRecent(writeRecent([{ q, at: Date.now() }, ...recent.filter((item) => item.q !== q)]));
    navigate({ q });
  };

  /**
   * Keyboard of the search line: arrow keys select, Enter takes over the
   * marked suggestion, Escape closes only the list, Tab passes the focus
   * on and leaves the list closed.
   */
  const onSearchKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "Tab") {
      setSuggest(undefined);
      setActiveIndex(-1);
      setDismissed(true);
      return;
    }
    // A choice exists only over what is visible (K-092): with the window closed
    // the arrows, Escape and Enter run into nothing, and the page gets its
    // keys back. Before, `rows.length` alone decided — the history made
    // the field would need the keyboard although nothing was to be seen.
    const open = showSuggestPanel && rows.length > 0;
    if (open && event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((index) => (index + 1) % rows.length);
      return;
    }
    if (open && event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((index) => (index <= 0 ? rows.length - 1 : index - 1));
      return;
    }
    if (open && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setSuggest(undefined);
      setActiveIndex(-1);
      setDismissed(true);
      return;
    }
    if (open && event.key === "Enter" && activeIndex >= 0) {
      event.preventDefault();
      event.stopPropagation();
      const entry = rows[activeIndex];
      if (entry) choose(entry);
    }
  };

  // Escape with an open list closes only the list; otherwise context or overlay.
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      // The shortcut overview lies above everything (K-050): Escape closes it
      // and nothing else.
      if (keysOpen && state.view !== "admin") {
        event.preventDefault();
        setKeysOpen(false);
        return;
      }
      // An open filter popover catches Escape itself and closes;
      // the page beneath stays standing.
      if (document.querySelector(".rcs-fpop:not([hidden])") !== null) return;
      // The sort choice is a dropdown of its own and catches Escape as well;
      // without this line a second listener on the same window would close the
      // context block or even the overlay (measured in the review).
      if (document.querySelector(".rcs-sortlist:not([hidden])") !== null) return;
      // The source at a citation number closes itself as well; an
      // Escape may not take the overlay along here.
      if (document.querySelector("[data-rcs-cite-preview]") !== null) return;
      // What is visible decides — not a state from an earlier
      // frame: after the first Escape the list is already out of the DOM, and the
      // second Escape must reach the overlay (measured in the container). A
      // suggestion window without options (field empty, fetch under way) deliberately does
      // not catch Escape — that is what the Escape test in
      // own/e2e/ui-nacharbeit.spec.ts:779 demands (list, popover and overlay in
      // turn, K-065).
      if (document.querySelector("#rcs-suggestions .rcs-suggestion") !== null) {
        setSuggest(undefined);
        setActiveIndex(-1);
        setDismissed(true);
        return;
      }
      setContext(undefined);
      if (state.embed === "overlay") window.parent.postMessage({ type: "rc-search:close" }, window.location.origin);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [state.embed, state.view, keysOpen]);

  /**
   * Lock for a running reload (K-036). It stands in a ref because
   * a state only applies at the next render: two frame runs in the same
   * round would both see `false` and send two requests.
   */
  const moreRunning = useRef(false);
  /**
   * Counts every new list. A reload that began before the switch
   * belongs to the old list — also when the same search delivers the same
   * page cursor once more ("refresh search").
   */
  const listTurn = useRef(0);

  const loadMore = (): Promise<MoreResult> | undefined => {
    if (!result?.nextCursor || moreRunning.current) return undefined;
    const cursor = result.nextCursor;
    const turn = listTurn.current;
    moreRunning.current = true;
    setLoadingMore(true);
    return api
      .search({ ...toParams(state, defaultSortOf(config)), cursor })
      .then((value) => {
        if (listTurn.current !== turn) return "stale" as const;
        setResult((previous) => appendPage(previous, cursor, value));
        return "loaded" as const;
      })
      .catch((reason: unknown) => {
        // An answer that belongs to a different list is not an error
        // of this list: after a filter change the cursor no longer carries.
        if (listTurn.current !== turn) return "stale" as const;
        // An error on reload is not an error of the search: the list stands,
        // and the button offers the second attempt (K-036). Only an
        // expired login is named; "retry" would run into nothing there,
        // without saying why.
        if (reason instanceof ApiError && reason.status === 401) setError("auth");
        return "failed" as const;
      })
      .finally(() => {
        moreRunning.current = false;
        setLoadingMore(false);
      });
  };

  /**
   * Export of the current hit set (K-048). The service builds the file from
   * the same search that stands on the screen — term, filter and sort
   * go along so that the file matches the list. An error is not
   * swallowed: the list's footer reports it and offers the second
   * attempt.
   */
  const exportHits = (format: ExportFormat): Promise<void> =>
    api
      .exportHits(toParams(state, defaultSortOf(config)), format, language)
      .then((file) => saveFile(file.filename, file.bytes, EXPORT_TYPES[format]));

  const showContext = (id: string): void => {
    if (context?.id === id) {
      setContext(undefined);
      return;
    }
    setContext({ id });
    api
      // The search words come along so that the context lines mark the term.
      .context(id, state.q)
      // Only the answer to the last chosen message counts: a click
      // on A and right after B may not hang A's later answer under B.
      .then((data) => setContext((current) => (current?.id === id ? { id, data } : current)))
      .catch(() => setContext((current) => (current?.id === id ? { id, error: "error" } : current)));
  };

  // Every resolved name stays for the chip: the person facet of the
  // filtered result can be missing (zero hits).
  useEffect(() => {
    const facets = result?.facets.authors ?? [];
    if (facets.length === 0) return;
    setAuthorLabels((previous) => {
      let next: Map<string, string> | undefined;
      for (const facet of facets) {
        const label = facet.name ?? facet.key;
        if (previous.get(facet.key) === label) continue;
        next ??= new Map(previous);
        next.set(facet.key, label);
      }
      return next ?? previous;
    });
  }, [result]);

  const resetFilters = (): void => {
    navigate({ rooms: [], authors: [], authorsFree: [], after: "", before: "", hasFile: false, threads: "include" });
  };

  const dropFilter = (filter: string): void => {
    switch (filter) {
      case "rooms":
        navigate({ rooms: [] });
        return;
      case "in":
        // The room name sits as `in:` in the search line; only these markers
        // drop out, the remaining text stays.
        navigate({ q: withoutSyntaxFilter(state.q, "in") });
        return;
      case "authors":
        navigate({ authors: [], authorsFree: [] });
        return;
      case "after":
        navigate({ after: "", q: withoutSyntaxFilter(state.q, "after") });
        return;
      case "before":
        navigate({ before: "", q: withoutSyntaxFilter(state.q, "before") });
        return;
      case "has":
        // The attachment filter lives in both places (K-104): the address
        // carries `has=file`, the search line may carry `has:attachment`.
        navigate({ hasFile: false, q: withoutSyntaxFilter(state.q, "has") });
        return;
      case "link":
        // `has:link` stands in the search line, not in the address (K-059).
        navigate({ q: withoutSyntaxFilter(state.q, "link") });
        return;
      case "mentions":
        // Likewise `mentions:`/`erwaehnt:` (K-059).
        navigate({ q: withoutSyntaxFilter(state.q, "mentions") });
        return;
      case "threads":
        navigate({ threads: "include" });
        return;
      case "pinned":
        // `is:pinned` stands in the search line, not in the address (K-058).
        navigate({ q: withoutSyntaxFilter(state.q, "pinned") });
        return;
      case "edited":
        // `is:edited` and its German form (K-072) sit in the search line.
        navigate({ q: withoutSyntaxFilter(state.q, "edited") });
      case "image":
      case "video":
      case "filetype":
        // `has:bild`, `has:video` and `filetype:` stand in the search line
        // (K-071); the button in the empty state has to remove them there.
        navigate({ q: withoutSyntaxFilter(state.q, filter) });
        return;
      default:
        return;
    }
  };

  const goBack = (): void => {
    // In the loader's frame the loader takes the search out and clears the
    // client page's address (card K-032); that saves reloading the whole
    // chat page. A foreign parent frame (own hostname, docs/security.md)
    // gets no message: there the path leads to the start page.
    if (parentIsLoader()) {
      window.parent.postMessage({ type: "rc-search:close" }, window.location.origin);
      return;
    }
    try {
      (window.top ?? window).location.assign("/home");
    } catch {
      window.location.assign("/home");
    }
  };

  const facetsPanel = (
    <SideColumn
      facets={
        <Facets
          t={t}
          facets={result?.facets ?? { rooms: [], authors: [] }}
          rooms={state.rooms}
          authors={state.authors}
          onRoom={(key) => navigate({ rooms: [key] })}
          onAuthor={(key) => navigate(pickAuthor(state, key))}
        />
      }
      saved={
        <SavedSearches
          t={t}
          language={language}
          entries={saved}
          {...(savedActive !== undefined ? { activeId: savedActive } : {})}
          roomNames={facetRoomNamesOf(result)}
          authorLabels={authorLabels}
          error={savedError}
          onOpen={openSaved}
          onRefresh={refreshSaved}
          onSave={() => void saveNow(savedScope)}
          saveDisabled={state.q.trim() === "" && !hasAnyFilter(state) && !agentAnswer}
          onDelete={(entry) => void deleteSaved(entry)}
          onClearAgent={(entry) => void clearSavedAgent(entry)}
          onClearAll={() => void clearSavedAll()}
        />
      }
    />
  );

  return (
    <div class="rcs-shell" data-embed={state.embed === "" ? undefined : state.embed}>
      {state.view === "admin" ? (
        <>
          <header class="rcs-head rcs-head--admin">
            <div class="rcs-titlerow">
              <button
                type="button"
                class="rcs-back"
                aria-label={state.back === "admin" ? t("admin.backToAdmin") : t("admin.backToSearch")}
                title={state.back === "admin" ? t("admin.backToAdmin") : t("admin.backToSearch")}
                onClick={() => {
                  // In the content area of an administration page (K-077) there is
                  // no search that the arrow could lead to: it asks the
                  // loader to take the frame. Only under the own
                  // parent frame — under a foreign hostname the
                  // message would never arrive, there the arrow leads into the search.
                  if (state.back === "admin" && parentIsLoader()) {
                    window.parent.postMessage({ type: "rc-search:close" }, window.location.origin);
                    return;
                  }
                  navigate({ view: "search" });
                }}
              >
                <Icon name="back" />
              </button>
              <h1 class="rcs-eyebrow">{t("admin.title")}</h1>
              {state.embed === "overlay" ? (
                // In the overlay above the admin area the arrow is the way to the
                // search; out leads this button. Since K-077 the entry
                // in the administration menu no longer opens an overlay (it shows the administration
                // in the content area); this branch now only serves a hand
                // built address (`?view=admin&embed=overlay`) and the
                // search overlay that uses the same mechanics. Escape does the same. Without its own parent frame (page opened directly as
                // ?embed=overlay) there is nobody to ask — the
                // button then stays silent, the click beside the frame remains.
                <div class="rcs-actions">
                  <button
                    type="button"
                    class="rcs-button rcs-button--ghost"
                    onClick={() => {
                      if (!parentIsLoader()) return;
                      window.parent.postMessage({ type: "rc-search:close" }, window.location.origin);
                    }}
                  >
                    {t("app.close")}
                  </button>
                </div>
              ) : null}
            </div>
          </header>
          <AdminPanel api={api} t={t} basePath={basePath} language={language} />
          <Footer t={t} language={language} status={status} />
        </>
      ) : (
        <>
          <div class="rcs-head" ref={headRef}>
            <div class="rcs-titlerow">
              <button type="button" class="rcs-back" aria-label={t("app.back")} title={t("app.back")} onClick={goBack}>
                <Icon name="back" />
              </button>
              <h1 class="rcs-eyebrow">{t("app.eyebrow")}</h1>
              <div class="rcs-actions">
                <button
                  type="button"
                  class="rcs-button rcs-button--ghost"
                  aria-expanded={helpOpen ? "true" : "false"}
                  onClick={() => setHelpOpen(!helpOpen)}
                >
                  <Icon name="help" />
                  <span class="rcs-btntext">{t("app.help")}</span>
                </button>
                {state.embed === "overlay" ? (
                  <button
                    type="button"
                    class="rcs-button rcs-button--ghost"
                    onClick={() => window.parent.postMessage({ type: "rc-search:close" }, window.location.origin)}
                  >
                    {t("app.close")}
                  </button>
                ) : null}
              </div>
            </div>

            <form class="rcs-searchform" role="search" onSubmit={submit} ref={formRef}>
              <div class="rcs-searchrow">
                <div class="rcs-qbox">
                <Icon name="search" class="rcs-qicon" />
                <label class="rcs-visually-hidden" for="rcs-q">
                  {t("app.searchPlaceholder")}
                </label>
                <input
                  id="rcs-q"
                  class="rcs-input"
                  type="search"
                  value={text}
                  placeholder={t("app.searchPlaceholder")}
                  autocomplete="off"
                  role="combobox"
                  // Preact demands `list` with role="combobox"; the value stays
                  // empty because the suggestions come from the own panel.
                  list={undefined}
                  aria-autocomplete="list"
                  aria-controls={showSuggestPanel ? "rcs-suggestions" : undefined}
                  aria-expanded={showSuggestPanel ? "true" : "false"}
                  aria-activedescendant={activeIndex >= 0 ? `rcs-option-${activeIndex}` : undefined}
                  onFocus={() => {
                    setFocused(true);
                    setDismissed(false);
                  }}
                  onBlur={(event) => {
                    // K-105: a blur without a target inside this page is no
                    // choice of this field. Measured in the overlay: when the
                    // chat page in the parent takes the focus, the field blurs
                    // with relatedTarget null and document.hasFocus() still
                    // true, and nothing ever refocuses it — the panel stayed
                    // shut with the text standing. A move to another element of
                    // this page still closes it; Escape, Tab and a click
                    // outside close it on their own paths.
                    if (event.relatedTarget === null) return;
                    setFocused(false);
                    setChosen(false);
                  }}
                  onPointerDown={() => {
                    setDismissed(false);
                    setChosen(true);
                  }}
                  onInput={(event) => {
                    setText((event.currentTarget as HTMLInputElement).value);
                    setDismissed(false);
                    setChosen(true);
                    setActiveIndex(-1);
                  }}
                  onKeyDown={onSearchKeyDown}
                />
                {text.length > 0 ? (
                  <button
                    type="button"
                    class="rcs-qclear"
                    aria-label={t("app.clearQuery")}
                    onClick={() => {
                      setText("");
                      setSuggest(undefined);
                      setActiveIndex(-1);
                      // The button takes the focus from the field; without this marker
                      // the empty field would afterwards fall into the state "only focus"
                      // and show no history (K-092).
                      setChosen(true);
                      (formRef.current?.querySelector("input") as HTMLInputElement | null)?.focus();
                    }}
                  >
                    <Icon name="x" />
                  </button>
                ) : null}
                <kbd class="rcs-qkey" title={t("app.slashHint")}>
                  /
                </kbd>
                </div>
                <button type="submit" class="rcs-button rcs-button--primary rcs-qgo">
                  {t("app.searchButton")}
                </button>
              </div>
            </form>

            {/* role="group": the panel is list plus hints, not a dialog —
                the arrow keys lead the word list, the focus stays in the field. */}
            {showSuggestPanel ? (
              <div class="rcs-qpop" role="group" aria-label={t("suggestions.title")} ref={popRef}>
                <div class="rcs-popsec">
                  <div class="rcs-poph">{t("suggestions.words")}</div>
                  <ul class="rcs-suggestions" id="rcs-suggestions" role="listbox" aria-label={t("suggestions.words")}>
                    {rows.slice(0, wordCount).map((row, index) => (
                      <li
                        key={`${row.typed ? "typed" : "term"}-${row.label}-${index}`}
                        id={`rcs-option-${index}`}
                        role="option"
                        aria-selected={index === activeIndex}
                        class="rcs-suggestion"
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => choose(row)}
                      >
                        <Icon name="search" />
                        <span class="rcs-suggestion-label">
                          <b>{row.label}</b>
                          {row.typed ? <span class="rcs-suggestion-sub">· {t("suggestions.typedHint")}</span> : null}
                        </span>
                        {row.total !== undefined ? <span class="rcs-suggestion-count">{row.total}</span> : null}
                      </li>
                    ))}
                  </ul>
                  {rows.length === 0 ? <p class="rcs-fpop-hint">{t("suggestions.wordsEmpty")}</p> : null}
                </div>

                <div class="rcs-popsec">
                  <div class="rcs-askrow" aria-disabled="true">
                    <Icon name="spark" />
                    <span>
                      {t("suggestions.askAgent")}
                      <span class="rcs-suggestion-sub">
                        ·{" "}
                        {/* No own number: it counts only messages, while
                            the header above also names room rows (K-079). */}
                        {t("suggestions.askAgentHint")}
                      </span>
                    </span>
                    <kbd>Tab</kbd>
                  </div>
                </div>

                {recent.length > 0 ? (
                  <div class="rcs-popsec">
                    <div class="rcs-poph">{t("suggestions.recent")}</div>
                    <ul class="rcs-suggestions" role="listbox" aria-label={t("suggestions.recent")}>
                      {rows
                        .slice(wordCount)
                        .map((row, offset) => (
                          <li
                            key={`recent-${row.label}-${offset}`}
                            id={`rcs-option-${wordCount + offset}`}
                            class="rcs-suggestion"
                            role="option"
                            aria-selected={wordCount + offset === activeIndex}
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={() => choose(row)}
                          >
                            <Icon name="clock" />
                            <span class="rcs-suggestion-label">{row.label}</span>
                          </li>
                        ))}
                    </ul>
                  </div>
                ) : null}

                {/* Insertion aid for the search syntax, not a filter state: a
                    quiet row of small shortcuts, behind "recently searched".
                    K-096: the words follow the interface language. */}
                <div class="rcs-popsec">
                  <div class="rcs-poph rcs-poph--hint">{t("suggestions.narrow")}</div>
                  <div class="rcs-syntax">
                    {syntaxChips(t).map(({ token, label }) => (
                      <button
                        key={token}
                        type="button"
                        data-token={token}
                        title={label}
                        // Without preventDefault the click takes the focus from the field,
                        // and with it closes the window (K-053).
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => {
                          setText((current) => `${current.trim()}${current.trim() ? " " : ""}${token}`);
                          setDismissed(false);
                          (formRef.current?.querySelector("input") as HTMLInputElement | null)?.focus();
                        }}
                      >
                        {token}
                        <span>{label}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <div class="rcs-popfoot">
                  <span>
                    <kbd>↑</kbd>
                    <kbd>↓</kbd> {t("suggestions.keyChoose")}
                  </span>
                  <span>
                    <kbd>↵</kbd> {t("suggestions.keySearch")}
                  </span>
                  <span>
                    <kbd>Esc</kbd> {t("suggestions.keyClose")}
                  </span>
                </div>
              </div>
            ) : null}

            {helpOpen ? <HelpPanel t={t} onKeys={() => setKeysOpen(true)} /> : null}

            {config ? (
              <FilterChips
                t={t}
                api={api}
                state={state}
                config={config}
                language={language}
                onChange={(patch) => navigate(patch)}
                onReset={resetFilters}
                facetRoomNames={facetRoomNamesOf(result)}
                facetRoomCounts={facetRoomCountsOf(result)}
                facetAuthorCounts={facetAuthorCountsOf(result)}
                authorLabels={authorLabels}
              />
            ) : null}
          </div>

          <div class="rcs-body">
            {/* Only in the main area does the column stand in the tree before the hit list:
                below 1000 pixels it is the bar at the top, and the
                key order has to follow the visible one. Overlay and
                standalone page keep their old order (hits
                first), their position on the right comes from the grid anyway. */}
            {state.embed === "home" ? facetsPanel : null}
            <main aria-live="polite" data-rcs-status={loading ? "loading" : "done"} data-rcs-q={state.q}>
              {/* The agent view stands in the flow above the hit list and
                  switches off the speech output of its area itself. */}
              <AgentView
                t={t}
                api={api}
                basePath={basePath}
                getTokens={getTokens}
                config={agentConfig}
                result={result}
                language={language}
                closeSignal={agentClose}
                {...(restored !== undefined ? { restore: restored } : {})}
                restoreSignal={restoreSignal}
                onAnswer={setAgentAnswer}
                savedState={savedScope}
                scope={{
                  q: state.q,
                  rooms: state.rooms,
                  authors: state.authors,
                  after: state.after,
                  before: state.before,
                  hasFile: state.hasFile,
                  threads: state.threads,
                  roomNames: facetRoomNamesOf(result),
                  authorLabels,
                  count: result === undefined ? undefined : hitCountOf(result),
                }}
              />
              {state.q.trim() === "" && !hasAnyFilter(state) ? <p class="rcs-meta">{t("app.searchOnly")}</p> : null}
              {loading ? <p class="rcs-meta">{t("app.loading")}</p> : null}
              {error === "auth" && (onNeedSession === undefined || sessionFailed) ? (
                <p class="rcs-notice rcs-notice--error">
                  {t("app.notLoggedIn")}
                  {onNeedSession !== undefined ? (
                    <button type="button" class="rcs-notice-retry" onClick={askSession}>
                      {t("boot.retry")}
                    </button>
                  ) : null}
                </p>
              ) : null}
              {error === "building" ? <p class="rcs-notice">{t("app.building")}</p> : null}
              {error === "error" ? (
                <p class="rcs-notice rcs-notice--error">
                  {searchFailure === undefined ? t("app.error") : errorText(searchFailure, t)}
                </p>
              ) : null}
              {/* The summary line carries the count, the sorting and the
                  export (draft, point 4). Sorting and export stand there
                  before the first answer too — as the filter row always did. */}
              {config !== undefined || result !== undefined ? (
                <div class="rcs-summary">
                  {result !== undefined ? <ResultSummary t={t} result={result} /> : <div class="rcs-resmeta" />}
                  <div class="rcs-summary-tools">
                    {config !== undefined && config.filters.sort ? (
                      <SortSelect t={t} value={state.sort} onChange={(mode) => navigate({ sort: mode })} />
                    ) : null}
                    {result !== undefined && result.total > 0 ? (
                      <ExportBar t={t} listKey={searchKey} onExport={exportHits} />
                    ) : null}
                  </div>
                </div>
              ) : null}
              {/* A room row is a hit, only not in a message
                  (K-070): as long as it is there, "no hits" would be wrong. */}
              {result !== undefined &&
              result.hits.length === 0 &&
              (result.roomHits?.length ?? 0) === 0 &&
              !loading &&
              error === undefined ? (
                <EmptyState
                  t={t}
                  result={result}
                  hasFilters={hasAnyFilter(state) || hasSyntaxFilter(state.q)}
                  hasQuery={state.q.trim().length > 0}
                  onDropFilter={dropFilter}
                  onDropAll={resetFilters}
                />
              ) : null}
              {result !== undefined || config !== undefined ? (
                <HitList
                  t={t}
                  language={language}
                  result={result ?? NO_RESULT}
                  context={context}
                  onContext={showContext}
                  onLoadMore={loadMore}
                  loadingMore={loadingMore}
                  listKey={searchKey}
                  loadCited={loadCited}
                />
              ) : null}
            </main>
            {state.embed === "home" ? null : facetsPanel}
          </div>

          <Footer t={t} language={language} status={status} />
          {keysOpen ? (
            <ShortcutKeys
              t={t}
              language={language}
              opener={config?.shortcut ?? DEFAULT_OPENER}
              onClose={() => setKeysOpen(false)}
            />
          ) : null}
        </>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ Helpers */

// The room names of the current hit facet: the selection in the filter knows only
// identifiers, here it gets a readable name before the own room list
// is loaded.
function facetRoomNamesOf(result: SearchResponse | undefined): Map<string, string> {
  const names = new Map<string, string>();
  for (const facet of result?.facets.rooms ?? []) if (facet.name) names.set(facet.key, facet.name);
  return names;
}

// The hit counts of the current result, for the rows of the two filter popups
// (draft, point 3). They come from the hit facet and from nothing else: a room or
// a person without a facet entry gets no number, never a 0. They describe the
// whole search, not only the page that is loaded (appendPage keeps the facet
// of the first page), so they never owe their freshness to a previous search.
function facetRoomCountsOf(result: SearchResponse | undefined): Map<string, number> {
  const counts = new Map<string, number>();
  for (const facet of result?.facets.rooms ?? []) counts.set(facet.key, facet.count);
  return counts;
}

function facetAuthorCountsOf(result: SearchResponse | undefined): Map<string, number> {
  const counts = new Map<string, number>();
  for (const facet of result?.facets.authors ?? []) counts.set(facet.key, facet.count);
  return counts;
}

/**
 * The hit count (K-074, K-078). It comes from `hitcount.ts` because the
 * agent band names the same quantities: there stands the one place, here only the
 * place where it appears.
 */
function ResultSummary({ t, result }: { t: Translator; result: SearchResponse }) {
  const exact = result.exactTotal;
  return (
    <div class="rcs-resmeta">
      <p class="rcs-meta">
        <strong>{countLabel(t, hitCountOf(result))}</strong>
        {exact !== undefined && exact !== result.total ? (
          <span>{t("results.exact", { exact, total: result.total })}</span>
        ) : null}
        <span>{t("results.took", { ms: result.tookMs })}</span>
      </p>
      {result.warnings.map((warning) => (
        <p class="rcs-notice" key={`${warning.code}:${JSON.stringify(warning.params)}`}>
          {warningText(warning, t)}
        </p>
      ))}
    </div>
  );
}

function HelpPanel({ t, onKeys }: { t: Translator; onKeys: () => void }) {
  return (
    <section class="rcs-help" aria-label={t("help.title")}>
      <h2 class="rcs-legend">{t("help.title")}</h2>
      <p>{t("help.intro")}</p>
      <ul>
        <li>{t("help.parts")}</li>
        <li>{t("help.quotes")}</li>
        <li>{t("help.minus")}</li>
        <li>{t("help.syntax")}</li>
        <li>{t("help.share")}</li>
        <li>{t("help.agent")}</li>
      </ul>
      {/* A way to the overview without a keyboard; the list itself stands at one
          place (shortcuts.tsx) and is not repeated here. */}
      <button type="button" class="rcs-button rcs-button--ghost rcs-helpkeys" onClick={onKeys}>
        {t("help.keys")}
      </button>
    </section>
  );
}

