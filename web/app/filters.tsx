// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Filter row as chips with popovers (design v6, state “Filters open”).
 *
 * Every chip carries its state visibly; the popover holds the operation.
 * The ids of the fields (`#rcs-room-filter`, `#rcs-author-filter`,
 * `#rcs-after`, `#rcs-before`) and the classes of the chips (`.rcs-chip`) are
 * kept, so that the browser tests keep their statement.
 */

import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import type { Api, ClientConfig, RoomInfo, UserSuggestion } from "./api.ts";
import { Icon } from "./icons.tsx";
import type { Translator } from "./i18n.ts";
import { daysAgo, hasAnyFilter, periodLabel, todayIso, type UIState } from "./state.ts";

type Patch = Partial<UIState>;
type OpenChip = null | "rooms" | "authors" | "time" | "threads";

/**
 * Waiting time of the two suggestion lists in the popover, after the last character
 * (K-012). 150 ms stay below the requirement of 200 ms; the search in the head field
 * waits 100 ms (web/app/app.tsx), here there is a bit more air, because the room list
 * delivers the whole selection without a search text.
 */
const FILTER_DELAY_MS = 150;

/**
 * Size of a preloaded page (card K-065).
 *
 * The same number as the default of the service (src/rooms/routes.ts,
 * src/users/routes.ts). The chip loads the first page when it unfolds and the
 * next one when scrolling; “everything at once” would be a sluggish answer
 * with large installations.
 */
const PAGE_LIMIT = 50;

/** How long a preloaded list counts (card K-065: 60 seconds). */
const LIST_CACHE_MS = 60_000;

/** A preloaded page: entries, offset of the next page, fetch time. */
interface ListPage<T> {
  items: T[];
  next: number | undefined;
  at: number;
}

/**
 * Cache of the preloaded lists, per page — and the page is the
 * person and the session. The marker is the `Api` instance; because its
 * login can change without a reload, the id of the
 * person is checked in addition and the cache is emptied on a change (K-065).
 */
interface ListCache {
  owner: string | undefined;
  rooms?: ListPage<RoomInfo>;
  users?: ListPage<UserSuggestion>;
}

const listCache = new WeakMap<Api, ListCache>();

function cacheOf(api: Api): ListCache {
  // Doubles in tests do not carry `identity`; without an id the page counts.
  const owner = typeof api.identity === "function" ? api.identity() : undefined;
  const existing = listCache.get(api);
  if (existing !== undefined && existing.owner === owner) return existing;
  const fresh: ListCache = { owner };
  listCache.set(api, fresh);
  return fresh;
}

/** The entry, as long as it is younger than LIST_CACHE_MS. */
function freshPage<T>(page: ListPage<T> | undefined): ListPage<T> | undefined {
  return page !== undefined && Date.now() - page.at < LIST_CACHE_MS ? page : undefined;
}

/**
 * Order of a typed room list (K-045): exact, start, substring; with the
 * same rank the technical name, then the id. The same rule as
 * `rankRoomRows` in src/rooms/routes.ts — the service searches and orders in `name`
 * and `fname`, that is why both names have to count here.
 */
function rankRooms(rooms: readonly RoomInfo[], needle: string): RoomInfo[] {
  const lowered = needle.toLowerCase();
  const rankOf = (value: string | undefined): number => {
    if (value === undefined || value.length === 0) return 3;
    const name = value.toLowerCase();
    if (name === lowered) return 0;
    if (name.startsWith(lowered)) return 1;
    return name.includes(lowered) ? 2 : 3;
  };
  const rank = (room: RoomInfo): number => Math.min(rankOf(room.name), rankOf(room.key));
  const keyOf = (room: RoomInfo): string => room.key ?? room.name;
  return [...rooms].sort(
    (one, other) =>
      rank(one) - rank(other) ||
      (keyOf(one) < keyOf(other) ? -1 : keyOf(one) > keyOf(other) ? 1 : 0) ||
      (one.id < other.id ? -1 : one.id > other.id ? 1 : 0),
  );
}

/** Does the input hit one of the two names of the room? Like the search of the service. */
function roomMatchesNeedle(room: RoomInfo, needle: string): boolean {
  const lowered = needle.toLowerCase();
  return room.name.toLowerCase().includes(lowered) || (room.key ?? "").toLowerCase().includes(lowered);
}

export interface FilterChipsProps {
  t: Translator;
  api: Api;
  state: UIState;
  config: ClientConfig;
  language: string;
  onChange: (patch: Patch) => void;
  onReset: () => void;
  facetRoomNames: Map<string, string>;
  /** Hit counts of the current result, per room id (draft, point 3). */
  facetRoomCounts: Map<string, number>;
  /** The same for the people of the hit facet, per username. */
  facetAuthorCounts: Map<string, number>;
  authorLabels: Map<string, string>;
}

/**
 * Keyboard of a suggestion list: arrows mark, Enter takes the
 * marked (without a mark the first) hit, Escape and Tab close
 * the list. An empty list counts as closed.
 */
function comboKeyDown<T>(
  event: KeyboardEvent,
  items: readonly T[],
  active: number,
  setActive: (next: number) => void,
  choose: (item: T) => void,
  close: () => void,
): void {
  if (items.length === 0) return;
  const current = active >= 0 && active < items.length ? active : -1;
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    close();
    setActive(-1);
    return;
  }
  if (event.key === "Tab") {
    close();
    setActive(-1);
    return;
  }
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    setActive(event.key === "ArrowDown" ? (current + 1) % items.length : current <= 0 ? items.length - 1 : current - 1);
    return;
  }
  if (event.key === "Enter") {
    const item = items[current >= 0 ? current : 0];
    if (item === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    choose(item);
  }
}

/**
 * Order of the person list (K-045): who starts with the input stands in front;
 * after that the most shared rooms; the username makes it fixed.
 */
function sortAuthors(entries: readonly UserSuggestion[], needle: string): UserSuggestion[] {
  const prefix = needle.toLowerCase();
  const starts = (entry: UserSuggestion): boolean =>
    entry.username.toLowerCase().startsWith(prefix) || entry.name.toLowerCase().startsWith(prefix);
  return [...entries].sort((one, other) => {
    const onePrefix = starts(one);
    const otherPrefix = starts(other);
    if (onePrefix !== otherPrefix) return onePrefix ? -1 : 1;
    if (one.sharedRooms !== other.sharedRooms) return other.sharedRooms - one.sharedRooms;
    return one.username < other.username ? -1 : one.username > other.username ? 1 : 0;
  });
}

/**
 * Authors of the hit facet that fit the input (K-045).
 *
 * The facet is the second source next to the members of shared rooms:
 * who has dropped out of all shared rooms still writes into
 * the hits. It comes already filtered from the service (allowed rooms,
 * blocked persons), that is why the name comparison is enough here. Without a
 * shared room there is no number — it stays empty.
 *
 * `authorLabels` keeps the names of all facets that the session has seen
 * so far (the chips need them); an author from an earlier
 * hit picture therefore stays selectable. That is intended: he has been
 * reachable through the hits, and the permission boundary stands in the hit picture.
 *
 * Limit: the facet carries only username and display name, no role and
 * no account status. Bot, app and deactivated accounts that write
 * into the hits therefore appear here as a person — unlike in the
 * member source (src/users/routes.ts), which filters them out. A filtering
 * would need an own input path to the service (topic of the card, not this
 * chip).
 */
function facetAuthors(labels: ReadonlyMap<string, string>, needle: string): UserSuggestion[] {
  if (needle.length === 0) return [];
  const lowered = needle.toLowerCase();
  const found: UserSuggestion[] = [];
  for (const [username, name] of labels) {
    if (!username.toLowerCase().includes(lowered) && !name.toLowerCase().includes(lowered)) continue;
    found.push({ username, name, sharedRooms: 0 });
  }
  return found;
}

/**
 * Both sources as one list (K-045). With a double entry the
 * member source wins: only it knows the number of shared rooms.
 */
function mergeAuthors(
  members: readonly UserSuggestion[],
  authors: readonly UserSuggestion[],
  needle: string,
): UserSuggestion[] {
  const merged = new Map<string, UserSuggestion>();
  for (const entry of members) merged.set(entry.username, entry);
  for (const entry of authors) if (!merged.has(entry.username)) merged.set(entry.username, entry);
  return sortAuthors([...merged.values()], needle);
}

export function FilterChips({
  t,
  api,
  state,
  config,
  language,
  onChange,
  onReset,
  facetRoomNames,
  facetRoomCounts,
  facetAuthorCounts,
  authorLabels,
}: FilterChipsProps) {
  const [open, setOpen] = useState<OpenChip>(null);
  const [roomQuery, setRoomQuery] = useState("");
  const [roomResult, setRoomResult] = useState<{ query: string; rooms: RoomInfo[] }>({ query: "", rooms: [] });
  // The list preloaded when unfolding (K-065); `undefined` as long as nothing is there.
  const [roomPage, setRoomPage] = useState<ListPage<RoomInfo> | undefined>(undefined);
  const [roomLoadingMore, setRoomLoadingMore] = useState(false);
  const [roomFailed, setRoomFailed] = useState(false);
  const roomLoading = useRef(false);
  const [loadedNames, setLoadedNames] = useState<Map<string, string>>(new Map());
  const [roomActive, setRoomActive] = useState(-1);
  const [roomDismissed, setRoomDismissed] = useState(false);
  // The input for which the service was explicitly asked (“Also search in the
  // service”): otherwise entries beyond the loaded pages would stay
  // invisible while typing (card K-065, requirement 3). Empty means “not asked”.
  const [roomAsked, setRoomAsked] = useState("");
  const [authorQuery, setAuthorQuery] = useState("");
  const [authorSuggest, setAuthorSuggest] = useState<{ query: string; users: UserSuggestion[] }>({
    query: "",
    users: [],
  });
  const [authorPage, setAuthorPage] = useState<ListPage<UserSuggestion> | undefined>(undefined);
  const [authorLoadingMore, setAuthorLoadingMore] = useState(false);
  const [authorFailed, setAuthorFailed] = useState(false);
  const authorLoading = useRef(false);
  const [authorActive, setAuthorActive] = useState(-1);
  const [authorDismissed, setAuthorDismissed] = useState(false);
  const [authorAsked, setAuthorAsked] = useState("");
  // Names of the persons chosen from the suggestion list in this
  // session. authorLabels only knows what stands in the hit facet.
  const [pickedLabels, setPickedLabels] = useState<Map<string, string>>(new Map());
  const roomRef = useRef<HTMLInputElement | null>(null);
  const authorRef = useRef<HTMLInputElement | null>(null);
  const rowRef = useRef<HTMLElement | null>(null);

  /** Fetch the first or next page of the room list and append it to the list. */
  const loadRooms = async (offset: number): Promise<void> => {
    // A running fetch holds the next one up: otherwise the same
    // scroll appends two pages and the list carries doubles.
    if (roomLoading.current) return;
    roomLoading.current = true;
    if (offset > 0) setRoomLoadingMore(true);
    // Hold the person before the fetch: when the login changes during the
    // request, the answer no longer belongs in this cache.
    const owner = typeof api.identity === "function" ? api.identity() : undefined;
    try {
      const answer = await api.rooms("", { limit: PAGE_LIMIT, offset });
      if (cacheOf(api).owner !== owner) return;
      const previous = offset === 0 ? [] : (cacheOf(api).rooms?.items ?? []);
      // Deduplicate by id: when the boundary between two pages shifts
      // (room renamed, room new), the same row would otherwise stand twice in the
      // list, with the same key.
      const seen = new Set(previous.map((room) => room.id));
      const items = [...previous, ...answer.rooms.filter((room) => !seen.has(room.id))];
      const page: ListPage<RoomInfo> = { items, next: answer.next, at: Date.now() };
      cacheOf(api).rooms = page;
      setRoomPage(page);
      setRoomFailed(false);
    } catch {
      // The previous list stays standing; the hint offers a new attempt.
      setRoomFailed(true);
    } finally {
      roomLoading.current = false;
      setRoomLoadingMore(false);
    }
  };

  /** The same for the person list. */
  const loadUsers = async (offset: number): Promise<void> => {
    if (authorLoading.current) return;
    authorLoading.current = true;
    if (offset > 0) setAuthorLoadingMore(true);
    const owner = typeof api.identity === "function" ? api.identity() : undefined;
    try {
      const answer = await api.users("", { limit: PAGE_LIMIT, offset });
      if (cacheOf(api).owner !== owner) return;
      const previous = offset === 0 ? [] : (cacheOf(api).users?.items ?? []);
      const seen = new Set(previous.map((entry) => entry.username));
      const page: ListPage<UserSuggestion> = {
        items: [...previous, ...answer.users.filter((entry) => !seen.has(entry.username))],
        next: answer.next,
        at: Date.now(),
      };
      cacheOf(api).users = page;
      setAuthorPage(page);
      setAuthorFailed(false);
    } catch {
      // siehe loadRooms
      setAuthorFailed(true);
    } finally {
      authorLoading.current = false;
      setAuthorLoadingMore(false);
    }
  };

  /** Repeats what failed last: typed search or first page. */
  const retryRooms = (): void => {
    if (roomNeedle !== "") {
      setRoomAsked(roomNeedle);
      return;
    }
    void loadRooms(0);
  };

  const retryUsers = (): void => {
    if (authorNeedle !== "") {
      setAuthorAsked(authorNeedle);
      return;
    }
    void loadUsers(0);
  };

  // Preloading when unfolding (K-065). When a fresh list lies in the
  // cache, the call falls away — repeated opening does not ask
  // again.
  useEffect(() => {
    if (!config.filters.rooms || open !== "rooms") return;
    const cached = freshPage(cacheOf(api).rooms);
    if (cached !== undefined) {
      setRoomPage(cached);
      return;
    }
    void loadRooms(0);
    // `loadRooms` only reads state and the cache; the dependencies
    // are the unfolding and the login.
  }, [api, open, config.filters.rooms]);

  useEffect(() => {
    if (!config.filters.authors || open !== "authors") return;
    const cached = freshPage(cacheOf(api).users);
    if (cached !== undefined) {
      setAuthorPage(cached);
      return;
    }
    void loadUsers(0);
  }, [api, open, config.filters.authors]);

  // The preloaded room list, locally restricted to the input and in the
  // order of the service (K-045). Without input it stands as the service
  // delivers it: alphabetically.
  const roomNeedle = roomQuery.trim();
  const localRooms = useMemo(() => {
    const items = roomPage?.items ?? [];
    if (roomNeedle === "") return items;
    return rankRooms(
      items.filter((room) => roomMatchesNeedle(room, roomNeedle)),
      roomNeedle,
    );
  }, [roomPage, roomNeedle]);

  // Only without a local hit does the chip ask the service (K-065). The preloaded
  // list answers the input on its own in the normal case; on explicit
  // wish (“Also search in the service”) it asks even with local hits.
  useEffect(() => {
    if (!config.filters.rooms) return;
    if (roomNeedle === "") return;
    // The answer is already there (for instance after “Also search in the service”).
    if (roomResult.query === roomQuery) return;
    // Local hits answer the input, as long as nobody asks the service.
    if (localRooms.length > 0 && roomAsked !== roomNeedle) return;
    let cancelled = false;
    const query = roomQuery;
    const timer = window.setTimeout(() => {
      api
        .rooms(roomNeedle, { limit: PAGE_LIMIT, offset: 0 })
        .then((answer) => {
          if (!cancelled) {
            setRoomResult({ query, rooms: answer.rooms });
            setRoomFailed(false);
          }
        })
        .catch(() => {
          if (cancelled) return;
          // No silent failure: the hint offers the new attempt.
          setRoomAsked("");
          setRoomFailed(true);
        });
    }, FILTER_DELAY_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [api, roomQuery, roomNeedle, localRooms.length, roomAsked, roomResult.query, config.filters.rooms]);

  // Person suggestions from the interface, throttled like the room list
  // (K-018): active real users with shared rooms. The authors of the
  // current hits come from the facet next to it (K-045), see
  // `authorCandidates`.
  const authorNeedle = authorQuery.trim();
  const localAuthors = useMemo(() => {
    const items = authorPage?.items ?? [];
    if (authorNeedle === "") return items;
    const lowered = authorNeedle.toLowerCase();
    return items.filter(
      (entry) => entry.username.toLowerCase().includes(lowered) || entry.name.toLowerCase().includes(lowered),
    );
  }, [authorPage, authorNeedle]);
  const facetCandidates = useMemo(() => facetAuthors(authorLabels, authorNeedle), [authorLabels, authorNeedle]);

  useEffect(() => {
    if (!config.filters.authors) return;
    if (authorNeedle === "") {
      setAuthorSuggest({ query: "", users: [] });
      return;
    }
    // Local hits answer the input; only without them does the chip ask the
    // service (K-065) — or on explicit wish (“Also search in the service”).
    if (authorSuggest.query === authorNeedle) return;
    if ((localAuthors.length > 0 || facetCandidates.length > 0) && authorAsked !== authorNeedle) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      api
        .users(authorNeedle, { limit: PAGE_LIMIT, offset: 0 })
        .then((answer) => {
          if (!cancelled) {
            setAuthorSuggest({ query: authorNeedle, users: answer.users });
            setAuthorFailed(false);
          }
        })
        .catch(() => {
          if (cancelled) return;
          setAuthorAsked("");
          setAuthorFailed(true);
        });
    }, FILTER_DELAY_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [api, authorNeedle, config.filters.authors, localAuthors.length, facetCandidates.length, authorAsked, authorSuggest.query]);

  // Ids from the address that neither list knows: the
  // hit facet is limited, the name list to fifty entries. Without
  // this fetch the id would stand at the chip instead of the room name.
  const names = useMemo(() => {
    const map = new Map<string, string>();
    for (const [id, name] of facetRoomNames) map.set(id, name);
    for (const room of roomPage?.items ?? []) map.set(room.id, room.name);
    for (const room of roomResult.rooms) map.set(room.id, room.name);
    for (const [id, name] of loadedNames) map.set(id, name);
    return map;
  }, [facetRoomNames, roomPage, roomResult, loadedNames]);

  const unknownRoomIds = state.rooms.filter((id) => !names.has(id)).join(",");
  useEffect(() => {
    if (unknownRoomIds === "") return;
    let cancelled = false;
    api
      .roomsById(unknownRoomIds.split(","))
      .then((rooms) => {
        if (cancelled || rooms.length === 0) return;
        setLoadedNames((previous) => {
          const next = new Map(previous);
          for (const room of rooms) next.set(room.id, room.name);
          return next;
        });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [api, unknownRoomIds]);

  // The preloaded list or the one fetched from the service; filtered locally it beats
  // the answer of the service, because it answers the same input — unless
  // the person has explicitly asked the service.
  const typedRooms = roomResult.query === roomQuery ? roomResult.rooms : [];
  const useLocalRooms = localRooms.length > 0 && !(roomAsked === roomNeedle && typedRooms.length > 0);
  const shownRooms = useLocalRooms ? localRooms : typedRooms;
  // A chosen room stays in the list, with a checked box (draft, point 3): hiding
  // it would leave the checkbox without a state to show. A click on a checked
  // row takes the room out again — the same the cross of its chip does.
  const roomMatches = roomDismissed ? [] : shownRooms;
  const roomListOpen = roomMatches.length > 0;
  // Local hits present, but the service has not been asked for this input
  // yet: the way to entries beyond the loaded pages (requirement 3).
  const roomCanAsk = roomNeedle !== "" && localRooms.length > 0 && roomAsked !== roomNeedle;

  // Next page when scrolling to the end (K-065). Only the unfiltered list
  // has a next page; an input is answered by at most one answer.
  const roomScroll = (event: Event): void => {
    if (roomNeedle !== "") return;
    const element = event.currentTarget as HTMLElement;
    const next = roomPage?.next;
    if (next === undefined) return;
    if (element.scrollTop + element.clientHeight < element.scrollHeight - 24) return;
    void loadRooms(next);
  };

  const authorCandidates = useMemo(() => {
    // The preloaded list answers the input itself (K-065); the answer
    // of the service only counts when it belongs to this input, and the
    // hit facet stands immediately (K-045). Asked explicitly, the
    // answer of the service beats the local list.
    const fromService = authorSuggest.query === authorNeedle ? authorSuggest.users : [];
    const useService = authorAsked === authorNeedle && fromService.length > 0;
    const members = useService ? fromService : localAuthors.length > 0 ? localAuthors : fromService;
    return mergeAuthors(members, facetCandidates, authorNeedle);
  }, [authorSuggest, localAuthors, facetCandidates, authorNeedle, authorAsked]);

  const authorMatches = authorDismissed ? [] : authorCandidates;
  // As with the rooms: local hits present, the service for this input
  // but not asked yet (requirement 3).
  const authorCanAsk =
    authorNeedle !== "" && authorAsked !== authorNeedle && authorCandidates.length > 0;

  const authorScroll = (event: Event): void => {
    if (authorNeedle !== "") return;
    const element = event.currentTarget as HTMLElement;
    const next = authorPage?.next;
    if (next === undefined) return;
    if (element.scrollTop + element.clientHeight < element.scrollHeight - 24) return;
    void loadUsers(next);
  };

  /**
   * Arrow down on the last loaded entry loads the next page
   * (K-065). Without that the mark jumps to the start, although
   * entries are still missing.
   */
  const roomWantsMore = (): boolean => {
    if (roomNeedle !== "" || roomMatches.length === 0 || roomActive < roomMatches.length - 1) return false;
    const next = roomPage?.next;
    if (next === undefined) return false;
    void loadRooms(next);
    return true;
  };

  const authorWantsMore = (): boolean => {
    if (authorNeedle !== "" || authorMatches.length === 0 || authorActive < authorMatches.length - 1) return false;
    const next = authorPage?.next;
    if (next === undefined) return false;
    void loadUsers(next);
    return true;
  };

  // Bring the marked row into view: the list is 260 pixels high, the
  // mark runs on with the arrow key (K-065). `scrollIntoView` is missing in
  // jsdom, that is why the optional call.
  useEffect(() => {
    if (!roomListOpen || roomActive < 0) return;
    document.getElementById(`rcs-room-option-${roomActive}`)?.scrollIntoView?.({ block: "nearest" });
  }, [roomActive, roomListOpen]);

  useEffect(() => {
    if (authorActive < 0) return;
    document.getElementById(`rcs-author-option-${authorActive}`)?.scrollIntoView?.({ block: "nearest" });
  }, [authorActive, authorMatches.length]);

  // The marker hangs on the username, not on the place (K-045): when the
  // member source arrives after the first arrow press, the list grows and
  // the same person stands elsewhere. A place marker would then take over
  // a foreign person.
  const markedAuthor = useRef<string | undefined>(undefined);
  const markAuthor = (next: number): void => {
    markedAuthor.current = next >= 0 ? authorMatches[next]?.username : undefined;
    setAuthorActive(next);
  };
  const authorMatchKey = authorMatches.map((entry) => entry.username).join("\u0000");
  useEffect(() => {
    const wanted = markedAuthor.current;
    if (wanted === undefined) return;
    const index = authorMatches.findIndex((entry) => entry.username === wanted);
    setAuthorActive((current) => (current === index ? current : index));
    if (index < 0) markedAuthor.current = undefined;
    // `authorMatches` hangs on this key; it alone is the dependency.
  }, [authorMatchKey]);

  const authorNames = useMemo(() => {
    const map = new Map(authorLabels);
    for (const [username, name] of pickedLabels) map.set(username, name);
    return map;
  }, [authorLabels, pickedLabels]);

  // Focus into the field as soon as a popover with an input opens (keyboard
  // operation). A new unfolding shows the list again: the default is the list,
  // the closing by Escape or after a choice only applies to this opening.
  useEffect(() => {
    if (open === "rooms") {
      roomRef.current?.focus();
      setRoomDismissed(false);
      setRoomAsked("");
      setRoomFailed(false);
    }
    if (open === "authors") {
      authorRef.current?.focus();
      setAuthorDismissed(false);
      setAuthorAsked("");
      setAuthorFailed(false);
    }
  }, [open]);

  // A click next to it and Escape close the popover. Escape is caught
  // here, so that it does not strike through to the overlay.
  useEffect(() => {
    if (open === null) return;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Element | null;
      if (target && rowRef.current?.contains(target)) return;
      setOpen(null);
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(null);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    // Key bubble, not capture: the field in the popover gets Escape first and
    // closes only its list; only without an open list does the event fall down to
    // here and close the popover.
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const toggleRoom = (room: RoomInfo): void => {
    onChange({
      rooms: state.rooms.includes(room.id)
        ? state.rooms.filter((entry) => entry !== room.id)
        : [...state.rooms, room.id],
    });
    setRoomQuery("");
    setRoomActive(-1);
    // After a choice the list stays closed until the input opens it
    // again — as before the preloading (K-065). Otherwise it would stand in the way
    // with the remaining entries on the next key press.
    setRoomDismissed(true);
  };

  const toggleAuthor = (choice: UserSuggestion): void => {
    if (choice.username) {
      if (state.authors.includes(choice.username)) {
        onChange({
          authors: state.authors.filter((entry) => entry !== choice.username),
          authorsFree: state.authorsFree.filter((entry) => entry !== choice.username),
        });
      } else {
        // Chosen from the list: the username into the address, the name to the
        // chip; a free entry of the same value loses its marker.
        onChange({
          authors: [...state.authors, choice.username],
          authorsFree: state.authorsFree.filter((value) => value !== choice.username),
        });
        setPickedLabels((previous) => new Map(previous).set(choice.username, choice.name));
      }
    }
    setAuthorQuery("");
    markAuthor(-1);
    setAuthorDismissed(true);
  };

  /**
   * Enter without a visible suggestion: the typed text is set as a free
   * input (K-018). That makes inactive or unknown accounts filterable too;
   * the search compares the value with username and display name.
   */
  const submitFreeAuthor = (): void => {
    const value = authorQuery.trim();
    // A comma separates the values in the address; the name would become
    // two entries on reload. The hint in the popover names the reason.
    if (value.includes(",")) {
      // Leave the text standing, the hint names the reason.
      markAuthor(-1);
      return;
    }
    if (value && !state.authors.includes(value)) {
      onChange({ authors: [...state.authors, value], authorsFree: [...state.authorsFree, value] });
    }
    setAuthorQuery("");
    markAuthor(-1);
    setAuthorDismissed(true);
  };

  /** Number of shared rooms as text; with one the singular. */
  const sharedRoomsLabel = (count: number): string =>
    count === 1 ? t("filters.sharedRoomsOne") : t("filters.sharedRooms", { count });

  const removeRoom = (id: string): void => onChange({ rooms: state.rooms.filter((entry) => entry !== id) });
  const removeAuthor = (value: string): void =>
    onChange({
      authors: state.authors.filter((entry) => entry !== value),
      authorsFree: state.authorsFree.filter((entry) => entry !== value),
    });

  // Order from the administration. CSS `order` is enough: the fields stay
  // at the same place in the DOM, the keyboard order does not change with it.
  const rank = (key: string): number => {
    const index = config.filters.order.indexOf(key);
    return index === -1 ? 99 : index;
  };

  const period = periodLabel(state.after, state.before, language, t);
  const anyFilter = hasAnyFilter(state);

  const toggle = (chip: Exclude<OpenChip, null>): void => setOpen((current) => (current === chip ? null : chip));

  return (
    <section
      class="rcs-filters"
      role="toolbar"
      aria-label={t("filters.title")}
      ref={(element) => {
        rowRef.current = element;
      }}
    >
      {/* Fuselage select boxes (draft, point 3): one box per filter, 40 px high
          with a 4 px radius; the chosen values stand as chips below. */}
      <div class="rcs-chiprow">
        {config.filters.rooms ? (
          <div class="rcs-field" data-filter="rooms" style={{ order: rank("rooms") }}>
            <button
              type="button"
              class={`rcs-chip rcs-select${open === "rooms" ? " rcs-chip--open" : ""}`}
              aria-haspopup="dialog"
              aria-expanded={open === "rooms" ? "true" : "false"}
              onClick={() => toggle("rooms")}
            >
              <Icon name="hash" />
              {t("filters.rooms")}
              {state.rooms.length > 0 ? <span class="rcs-count">{state.rooms.length}</span> : null}
              <Icon name="caret" class="rcs-chip-caret" />
            </button>
            <div class="rcs-fpop" role="dialog" aria-label={t("filters.rooms")} hidden={open !== "rooms"}>
                <div class="rcs-fpop-in">
                  <Icon name="search" />
                  <label class="rcs-visually-hidden" for="rcs-room-filter">
                    {t("filters.addRoom")}
                  </label>
                  <input
                    id="rcs-room-filter"
                    ref={roomRef}
                    class="rcs-fpop-input"
                    type="search"
                    value={roomQuery}
                    placeholder={t("filters.addRoom")}
                    autocomplete="off"
                    role="combobox"
                    // Preact requires `list` with role="combobox"; the value
                    // stays empty, the suggestions come from the popover.
                    list={undefined}
                    aria-autocomplete="list"
                    aria-controls={roomListOpen ? "rcs-room-options" : undefined}
                    aria-expanded={roomListOpen ? "true" : "false"}
                    aria-activedescendant={roomListOpen && roomActive >= 0 ? `rcs-room-option-${roomActive}` : undefined}
                    onInput={(event) => {
                      setRoomQuery((event.currentTarget as HTMLInputElement).value);
                      setRoomActive(-1);
                      setRoomDismissed(false);
                      setRoomAsked("");
                    }}
                    onKeyDown={(event) => {
                      // At the end of the loaded page arrow down loads more (K-065).
                      if (event.key === "ArrowDown" && roomWantsMore()) {
                        event.preventDefault();
                        return;
                      }
                      // An unmarked Enter takes the first unchosen row: row 0 can
                      // be one already chosen (its box is checked), and taking that
                      // one out was never asked for. A marked row toggles.
                      if (event.key === "Enter" && roomActive < 0) {
                        const firstUnchosen = roomMatches.find((room) => !state.rooms.includes(room.id));
                        if (firstUnchosen !== undefined) {
                          event.preventDefault();
                          event.stopPropagation();
                          toggleRoom(firstUnchosen);
                          return;
                        }
                      }
                      comboKeyDown(event, roomMatches, roomActive, setRoomActive, toggleRoom, () =>
                        setRoomDismissed(true),
                      );
                    }}
                  />
                </div>
                {roomListOpen ? (
                  <ul
                    class="rcs-suggestions"
                    id="rcs-room-options"
                    role="listbox"
                    aria-multiselectable="true"
                    aria-label={t("filters.rooms")}
                    onScroll={roomScroll}
                  >
                    {roomMatches.map((room, index) => {
                      const chosen = state.rooms.includes(room.id);
                      const hits = facetRoomCounts.get(room.id);
                      return (
                        <li
                          key={room.id}
                          id={`rcs-room-option-${index}`}
                          role="option"
                          // The choice is the selection of a multi-select listbox; the
                          // keyboard mark is the input's `aria-activedescendant` and
                          // `data-active` (draft, point 3: checked = chosen).
                          aria-selected={chosen ? "true" : "false"}
                          data-active={index === roomActive ? "true" : undefined}
                          class="rcs-suggestion"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => toggleRoom(room)}
                        >
                          <i class={`rcs-tick${chosen ? " rcs-tick--on" : ""}`} aria-hidden="true" />
                          <span class="rcs-suggestion-name">{room.name}</span>
                          <span class="rcs-badge">{t(`roomType.${room.type}`)}</span>
                          {hits === undefined ? null : (
                            // The number of the current hit picture; without one the
                            // row stays bare — no invented 0, no older number.
                            <span
                              class="rcs-suggestion-hits"
                              title={t("results.count", { total: hits })}
                              aria-label={t("results.count", { total: hits })}
                            >
                              {hits}
                            </span>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p class="rcs-fpop-hint">{t("filters.addRoom")}</p>
                )}
                {/* Status outside the listbox: a role “option” may
                    not contain it, otherwise a screen reader counts it as a selection. */}
                {roomListOpen && roomLoadingMore ? (
                  <p class="rcs-more" role="status">
                    {t("filters.loadingMore")}
                  </p>
                ) : null}
                {roomFailed ? (
                  <p class="rcs-more" role="status">
                    {t("filters.listFailed")}{" "}
                    <button type="button" class="rcs-link" onClick={retryRooms}>
                      {t("filters.listRetry")}
                    </button>
                  </p>
                ) : null}
                {roomCanAsk ? (
                  <p class="rcs-more">
                    <button type="button" class="rcs-link" onClick={() => setRoomAsked(roomNeedle)}>
                      {t("filters.searchInService")}
                    </button>
                  </p>
                ) : null}
            </div>
          </div>
        ) : null}

        {config.filters.authors ? (
          <div class="rcs-field" data-filter="authors" style={{ order: rank("authors") }}>
            <button
              type="button"
              class={`rcs-chip rcs-select${open === "authors" ? " rcs-chip--open" : ""}`}
              aria-haspopup="dialog"
              aria-expanded={open === "authors" ? "true" : "false"}
              onClick={() => toggle("authors")}
            >
              <Icon name="user" />
              {t("filters.authors")}
              {state.authors.length > 0 ? <span class="rcs-count">{state.authors.length}</span> : null}
              <Icon name="caret" class="rcs-chip-caret" />
            </button>
            <div class="rcs-fpop" role="dialog" aria-label={t("filters.authors")} hidden={open !== "authors"}>
                <div class="rcs-fpop-in">
                  <Icon name="search" />
                  <label class="rcs-visually-hidden" for="rcs-author-filter">
                    {t("filters.addAuthor")}
                  </label>
                  <input
                    id="rcs-author-filter"
                    ref={authorRef}
                    class="rcs-fpop-input"
                    type="search"
                    // The same limit as src/search/routes.ts; what the search
                    // rejects, the chip should not accept in the first place.
                    maxLength={200}
                    value={authorQuery}
                    placeholder={t("filters.addAuthor")}
                    autocomplete="off"
                    role="combobox"
                    // Preact requires `list` with role="combobox"; the value
                    // stays empty, the suggestions come from the popover.
                    list={undefined}
                    aria-autocomplete="list"
                    aria-controls={authorMatches.length > 0 ? "rcs-author-options" : undefined}
                    aria-expanded={authorMatches.length > 0 ? "true" : "false"}
                    aria-activedescendant={
                      authorMatches.length > 0 && authorActive >= 0 ? `rcs-author-option-${authorActive}` : undefined
                    }
                    onInput={(event) => {
                      setAuthorQuery((event.currentTarget as HTMLInputElement).value);
                      markAuthor(-1);
                      setAuthorDismissed(false);
                      setAuthorAsked("");
                    }}
                    onKeyDown={(event) => {
                      // Escape always closes only the suggestion list of this
                      // field, even when there is (not yet) a row. Without this
                      // line Escape would reach the page handler.
                      if (event.key === "Escape") {
                        event.preventDefault();
                        event.stopPropagation();
                        setAuthorDismissed(true);
                        markAuthor(-1);
                        return;
                      }
                      // Enter takes the MARKED suggestion; without a mark
                      // the typed text counts as a free input (K-018), even
                      // when the list is just showing suggestions.
                      if (event.key === "Enter") {
                        event.preventDefault();
                        const marked = authorActive >= 0 ? authorMatches[authorActive] : undefined;
                        if (marked !== undefined) toggleAuthor(marked);
                        else submitFreeAuthor();
                        return;
                      }
                      // At the end of the loaded page arrow down loads more (K-065).
                      if (event.key === "ArrowDown" && authorWantsMore()) {
                        event.preventDefault();
                        return;
                      }
                      comboKeyDown(event, authorMatches, authorActive, markAuthor, toggleAuthor, () =>
                        setAuthorDismissed(true),
                      );
                    }}
                  />
                </div>
                {authorMatches.length > 0 ? (
                  <ul
                    class="rcs-suggestions"
                    id="rcs-author-options"
                    role="listbox"
                    aria-multiselectable="true"
                    aria-label={t("filters.authors")}
                    onScroll={authorScroll}
                  >
                    {authorMatches.map((choice, index) => {
                      const chosen = state.authors.includes(choice.username);
                      const hits = facetAuthorCounts.get(choice.username);
                      return (
                        <li
                          key={choice.username}
                          id={`rcs-author-option-${index}`}
                          role="option"
                          aria-selected={chosen ? "true" : "false"}
                          data-active={index === authorActive ? "true" : undefined}
                          class="rcs-suggestion"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => toggleAuthor(choice)}
                        >
                          <i class={`rcs-tick${chosen ? " rcs-tick--on" : ""}`} aria-hidden="true" />
                          <Icon name="user" />
                          <span class="rcs-suggestion-label">{choice.name}</span>
                          {choice.sharedRooms > 0 ? (
                            // Without a shared room (author from the hits, K-045)
                            // no number stands there — a 0 would be no information.
                            <span
                              class="rcs-suggestion-count"
                              title={sharedRoomsLabel(choice.sharedRooms)}
                              aria-label={sharedRoomsLabel(choice.sharedRooms)}
                            >
                              {choice.sharedRooms}
                            </span>
                          ) : null}
                          {hits === undefined ? null : (
                            <span
                              class="rcs-suggestion-hits"
                              title={t("results.count", { total: hits })}
                              aria-label={t("results.count", { total: hits })}
                            >
                              {hits}
                            </span>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                ) : authorDismissed || authorQuery.trim() === "" ? null : authorNeedle.includes(",") ? (
                  <p class="rcs-fpop-hint">{t("filters.freeCommaHint")}</p>
                ) : (
                  <p class="rcs-fpop-hint">{t("filters.freeHint")}</p>
                )}
                {authorMatches.length > 0 && authorLoadingMore ? (
                  <p class="rcs-more" role="status">
                    {t("filters.loadingMore")}
                  </p>
                ) : null}
                {authorFailed ? (
                  <p class="rcs-more" role="status">
                    {t("filters.listFailed")}{" "}
                    <button type="button" class="rcs-link" onClick={retryUsers}>
                      {t("filters.listRetry")}
                    </button>
                  </p>
                ) : null}
                {authorCanAsk ? (
                  <p class="rcs-more">
                    <button type="button" class="rcs-link" onClick={() => setAuthorAsked(authorNeedle)}>
                      {t("filters.searchInService")}
                    </button>
                  </p>
                ) : null}
            </div>
          </div>
        ) : null}

        {config.filters.time ? (
          <div class="rcs-field" data-filter="time" style={{ order: rank("time") }}>
            <button
              type="button"
              class={`rcs-chip rcs-select${open === "time" ? " rcs-chip--open" : ""}`}
              aria-haspopup="dialog"
              aria-expanded={open === "time" ? "true" : "false"}
              onClick={() => toggle("time")}
            >
              <Icon name="calendar" />
              {t("filters.time")}
              <Icon name="caret" class="rcs-chip-caret" />
            </button>
            <div class="rcs-fpop rcs-fpop--time" role="dialog" aria-label={t("filters.time")} hidden={open !== "time"}>
                <div class="rcs-fpop-h">{t("filters.timePresets")}</div>
                <div class="rcs-presets">
                  {config.filters.agePresets.map((days) => {
                    // 0 means "today", not "last 0 days" (K-042): `after`
                    // is today's day in browser time, `before` stays empty.
                    const value = days === 0 ? todayIso() : daysAgo(days);
                    const active = state.after === value && state.before === "";
                    return (
                      <button
                        key={days}
                        id={`rcs-age-${days}`}
                        type="button"
                        class={`rcs-preset${active ? " rcs-preset--on" : ""}`}
                        aria-pressed={active ? "true" : "false"}
                        onClick={() => onChange({ after: days === 0 ? todayIso() : daysAgo(days), before: "" })}
                      >
                        {days === 0 ? t("filters.today") : t("filters.lastDays", { days })}
                      </button>
                    );
                  })}
                </div>
                <div class="rcs-fpop-h">{t("filters.custom")}</div>
                <div class="rcs-dates">
                  <label for="rcs-after">{t("filters.after")}</label>
                  <input
                    id="rcs-after"
                    class="rcs-input"
                    type="date"
                    value={state.after}
                    onChange={(event) => onChange({ after: (event.currentTarget as HTMLInputElement).value })}
                  />
                  <label for="rcs-before">{t("filters.before")}</label>
                  <input
                    id="rcs-before"
                    class="rcs-input"
                    type="date"
                    value={state.before}
                    onChange={(event) => onChange({ before: (event.currentTarget as HTMLInputElement).value })}
                  />
                </div>
                {state.after || state.before ? (
                  <button type="button" class="rcs-link" onClick={() => onChange({ after: "", before: "" })}>
                    {t("filters.removePeriod")}
                  </button>
                ) : null}
            </div>
          </div>
        ) : null}

        {config.filters.attachments ? (
          <div class="rcs-field" data-filter="attachments" style={{ order: rank("attachments") }}>
            <label class={`rcs-chip rcs-chip--label rcs-check${state.hasFile ? " rcs-chip--on" : ""}`}>
              <input
                id="rcs-has"
                type="checkbox"
                checked={state.hasFile}
                onChange={(event) => onChange({ hasFile: (event.currentTarget as HTMLInputElement).checked })}
              />
              <Icon name="clip" />
              {t("filters.attachments")}
            </label>
          </div>
        ) : null}

        {config.filters.threads ? (
          <div class="rcs-field" data-filter="threads" style={{ order: rank("threads") }}>
            <button
              type="button"
              class={`rcs-chip rcs-select${state.threads !== "include" ? " rcs-chip--on" : ""}${
                open === "threads" ? " rcs-chip--open" : ""
              }`}
              aria-haspopup="dialog"
              aria-expanded={open === "threads" ? "true" : "false"}
              onClick={() => toggle("threads")}
            >
              <Icon name="thread" />
              <span class="rcs-chip-key">{t("filters.threads")}:</span>
              <span class="rcs-select-val">
                {state.threads === "include"
                  ? t("filters.threadsInclude")
                  : state.threads === "only"
                    ? t("filters.threadsOnly")
                    : t("filters.threadsExclude")}
              </span>
              <Icon name="caret" class="rcs-chip-caret" />
            </button>
            <div class="rcs-fpop" role="dialog" aria-label={t("filters.threads")} hidden={open !== "threads"}>
                <ul class="rcs-options" role="listbox" aria-label={t("filters.threads")}>
                  {(["include", "exclude", "only"] as const).map((mode) => (
                    <li key={mode}>
                      <button
                        type="button"
                        id={`rcs-threads-${mode}`}
                        class={`rcs-option${state.threads === mode ? " rcs-option--on" : ""}`}
                        aria-pressed={state.threads === mode ? "true" : "false"}
                        onClick={() => {
                          onChange({ threads: mode });
                          setOpen(null);
                        }}
                      >
                        {mode === "include"
                          ? t("filters.threadsInclude")
                          : mode === "exclude"
                            ? t("filters.threadsExclude")
                            : t("filters.threadsOnly")}
                        {state.threads === mode ? <Icon name="check" /> : null}
                      </button>
                    </li>
                  ))}
                </ul>
            </div>
          </div>
        ) : null}
      </div>

      {/* The chosen values as Fuselage chips below the boxes (draft, point 3).
          Only for filters that are switched on: a chip whose field is hidden
          has no place to be removed from. */}
      {anyFilter ? (
        <div class="rcs-chips">
          {config.filters.rooms && state.rooms.length > 0 ? (
            <div class="rcs-chipset" data-chips="rooms">
              {state.rooms.map((id) => (
                <span class="rcs-chip rcs-chip--on" key={id}>
                  <Icon name="hash" />
                  <span class="rcs-chip-label">
                    <span class="rcs-chip-key">{t("filters.rooms")}</span> {names.get(id) ?? id}
                  </span>
                  <button
                    type="button"
                    class="rcs-chip-x"
                    aria-label={`${t("filters.remove")}: ${names.get(id) ?? id}`}
                    onClick={() => removeRoom(id)}
                  >
                    <Icon name="x" />
                  </button>
                </span>
              ))}
            </div>
          ) : null}

          {config.filters.authors && state.authors.length > 0 ? (
            <div class="rcs-chipset" data-chips="authors">
              {state.authors.map((value) => {
                const free = state.authorsFree.includes(value);
                const label = authorNames.get(value) ?? value;
                return (
                  <span class="rcs-chip rcs-chip--on" key={value} data-free={free ? "true" : undefined}>
                    <Icon name="user" />
                    <span class="rcs-chip-label">
                      <span class="rcs-chip-key">{t("filters.authors")}</span> {label}
                      {free ? (
                        <span class="rcs-chip-tag" title={t("filters.freeHint")}>
                          {t("filters.freeBadge")}
                        </span>
                      ) : null}
                    </span>
                    <button
                      type="button"
                      class="rcs-chip-x"
                      aria-label={`${t("filters.remove")}: ${label}${free ? ` (${t("filters.freeBadge")})` : ""}`}
                      onClick={() => removeAuthor(value)}
                    >
                      <Icon name="x" />
                    </button>
                  </span>
                );
              })}
            </div>
          ) : null}

          {config.filters.time && (state.after || state.before) ? (
            <div class="rcs-chipset" data-chips="time">
              <span class="rcs-chip rcs-chip--on">
                <Icon name="calendar" />
                <span class="rcs-chip-label">
                  <span class="rcs-chip-key">{t("filters.time")}</span> {period}
                </span>
                <button
                  type="button"
                  class="rcs-chip-x"
                  aria-label={`${t("filters.remove")}: ${period}`}
                  onClick={() => onChange({ after: "", before: "" })}
                >
                  <Icon name="x" />
                </button>
              </span>
            </div>
          ) : null}

          <button type="button" class="rcs-reset" onClick={onReset}>
            {t("filters.clear")}
          </button>
        </div>
      ) : null}
    </section>
  );
}

/* ------------------------------------------------------------- Sortierung */

/**
 * The sort select of the summary line (draft, point 4): a Fuselage select box
 * that opens the three orders. The buttons keep their ids and `aria-pressed`
 * promise; the trigger carries the current value in `data-sort`.
 */
export function SortSelect({
  t,
  value,
  onChange,
}: {
  t: Translator;
  value: "newest" | "relevance" | "oldest";
  onChange: (mode: "newest" | "relevance" | "oldest") => void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const label = (mode: "newest" | "relevance" | "oldest"): string =>
    mode === "newest"
      ? t("filters.sortNewest")
      : mode === "relevance"
        ? t("filters.sortRelevance")
        : t("filters.sortOldest");

  // A click next to it and Escape close the list, as with the filter popovers.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Element | null;
      if (target && boxRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div class="rcs-sort" ref={boxRef}>
      <button
        type="button"
        id="rcs-sort"
        class={`rcs-chip rcs-select${open ? " rcs-chip--open" : ""}`}
        data-sort={value}
        aria-haspopup="true"
        aria-expanded={open ? "true" : "false"}
        aria-controls="rcs-sort-list"
        aria-label={t("filters.sort")}
        onClick={() => setOpen((current) => !current)}
      >
        <span class="rcs-chip-key">{t("filters.sort")}</span>
        <span class="rcs-select-val">{label(value)}</span>
        <Icon name="caret" class="rcs-chip-caret" />
      </button>
      <ul
        class="rcs-options rcs-sortlist"
        role="group"
        id="rcs-sort-list"
        aria-label={t("filters.sort")}
        hidden={!open}
      >
        {(["newest", "relevance", "oldest"] as const).map((mode) => (
          <li key={mode} role="presentation">
            <button
              type="button"
              id={`rcs-sort-${mode}`}
              data-sort={mode}
              class={`rcs-option${value === mode ? " rcs-option--on" : ""}`}
              aria-pressed={value === mode ? "true" : "false"}
              onClick={() => {
                onChange(mode);
                setOpen(false);
                // The clicked choice disappears with the list; without this line
                // the focus falls back to the page (review finding).
                boxRef.current?.querySelector<HTMLElement>("#rcs-sort")?.focus();
              }}
            >
              {label(mode)}
              {value === mode ? <Icon name="check" /> : null}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
