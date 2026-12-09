// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The interface's access to the service. All requests go to the same
 * origin as the results page; the login comes from the localStorage of
 * Rocket.Chat (same origin) or from a message of the loader.
 */

export class ApiError extends Error {
  readonly status: number;
  /**
   * A marker from the body (K-100): the message is meant for humans,
   * it is not enough for a separate state in the interface.
   */
  readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    if (code !== undefined) this.code = code;
  }
}

export interface Tokens {
  userId?: string;
  token?: string;
}

export interface SearchHit {
  id: string;
  rid: string;
  roomName?: string;
  roomType?: string;
  author: { id?: string; username?: string; name?: string };
  ts?: string;
  editedAt?: string;
  tmid?: string;
  snippet: string;
  hasFile: boolean;
  /** File names and attachment titles, as far as the index knows them (a single string). */
  attachmentNames?: string;
  /**
   * Identifier of the uploaded file (K-090). The interface builds the
   * address of the image preview from it; it is missing on hits from an index
   * before the reindex.
   */
  fileId?: string;
  /** Extensions of the attached files (K-090), lowercase — `png`, `pdf`, … */
  fileTypes?: string[];
  /**
   * File name, when the location sits in the content of the file (K-043). It
   * then stands as a heading above the snippet.
   */
  contentFile?: string;
  /** Replies in the thread, as far as known (only on the context query). */
  isThreadReply: boolean;
  score?: number;
}

/**
 * A hit that goes along as context of the question (K-031): what the person
 * is seeing right now. The service checks it against their rooms — it is a claim
 * of the page, not a proof — and takes it as the first block into the question.
 */
export interface AgentContextHit {
  id: string;
  rid: string;
  author?: string;
  ts?: string;
  text: string;
}

export interface Facet {
  key: string;
  name?: string;
  count: number;
}

/**
 * A hit in the topic or in the description of a room (K-047). Deliberately
 * no `SearchHit`: the row has no author and no timestamp, and a click opens
 * the channel, not a message.
 */
export interface RoomHit {
  rid: string;
  roomName?: string;
  roomType?: string;
  /** HTML with escaped text and `<mark>` at the matches. */
  snippet: string;
  /** What the snippet comes from; the topic stands before the description. */
  field: "topic" | "description";
}

export interface SearchResponse {
  total: number;
  exactTotal?: number;
  hits: SearchHit[];
  facets: { rooms: Facet[]; authors: Facet[] };
  nextCursor?: string;
  relaxed?: { filter: string; total: number };
  /** For each set filter the hit count without exactly this filter. */
  relaxedOptions?: Array<{ filter: string; total: number }>;
  /** Hit count without all set filters. */
  relaxedTotal?: number;
  /**
   * Rooms whose topic or description contains the search words (K-047).
   * Stands there only when such rooms exist; at most five.
   */
  roomHits?: RoomHit[];
  /**
   * Number of rooms that `roomHits` refers to, without the cap of the list
   * (K-078). Stands there only when there are room rows and the service counts.
   */
  roomHitsTotal?: number;
  warnings: QueryWarning[];
  tookMs: number;
}

/** A note about the search bar that could not be used (src/search/warnings.ts). */
export interface QueryWarning {
  code: string;
  params: Record<string, string>;
}

export interface SearchParams {
  q: string;
  rooms?: string[];
  authors?: string[];
  after?: string;
  before?: string;
  /** Time zone of the day boundaries; without a value the browser's (K-042). */
  timeZone?: string;
  has?: string[];
  threads?: string;
  sort?: string;
  cursor?: string;
  size?: number;
}

export interface ContextMessage {
  id: string;
  rid: string;
  ts: string;
  text: string;
  author: { id?: string; username?: string; name?: string };
  tmid?: string;
  /** True when an attachment hangs on the message; missing when the source does not know it. */
  hasFile?: boolean;
  /** File names and attachment titles, as far as the message carries them. */
  attachmentNames?: string;
}

export interface ContextResponse {
  message: ContextMessage;
  before: ContextMessage[];
  after: ContextMessage[];
  /** The search words of the search bar for the highlighting in the text. */
  terms: string[];
}

export interface RoomInfo {
  id: string;
  name: string;
  /** Technical name; the service sorts by it (K-045), the list locally the same way (K-065). */
  key?: string;
  type: string;
}

/** A source of the agent, as the history carries it (K-024). */
export interface SavedCitation {
  n: number;
  id: string;
  room?: string;
  ts?: string;
  author?: string;
}

/** The stored history of a question. */
export interface SavedAgent {
  question: string;
  /**
   * Missing when at least one cited source is gone or no longer readable
   * (2.0.0 point 3): the text may repeat the vanished message, so the service
   * does not deliver it.
   */
  answer?: string;
  citations: SavedCitation[];
  at: string;
  /** The answer text is withheld; the question stays. */
  sourcesUnavailable?: true;
}

/** The history as the list carries it: only question and timestamp. */
export interface SavedAgentSummary {
  question: string;
  at: string;
}

/** A saved search as it stands in the list (without the answer text). */
export interface SavedEntry {
  id: string;
  q: string;
  rooms: string[];
  authors: string[];
  authorsFree: string[];
  after: string;
  before: string;
  hasFile: boolean;
  threads: string;
  sort: string;
  createdAt: string;
  updatedAt: string;
  /** Time of the last viewing; everything after it is "new" (K-049). */
  lastSeen: string;
  /** Hits since `lastSeen`; missing when the service did not count. */
  newCount?: number;
  /** The search has a fixed time window and can report nothing new. */
  fixedPeriod?: boolean;
  agent?: SavedAgentSummary;
}

/** An entry with full history, as `GET /api/saved/:id` delivers it. */
export type SavedDetail = Omit<SavedEntry, "agent"> & { agent?: SavedAgent };

/** The state that `POST /api/saved` accepts. */
export type SavedScope = Omit<
  SavedEntry,
  "id" | "createdAt" | "updatedAt" | "lastSeen" | "newCount" | "fixedPeriod" | "agent"
>;

/** A suggestion of the person chip (K-018). */
export interface UserSuggestion {
  /** Value for the address and the filter: the username. */
  username: string;
  /** Display in the suggestion and on the chip: the name. */
  name: string;
  /** Number of rooms in which both are members. */
  sharedRooms: number;
}

export interface SuggestTerm {
  word: string;
  /** Hit count for the whole word. */
  total: number;
}

export interface SuggestResponse {
  terms: SuggestTerm[];
  /** Hit count of the typed input itself; missing below three characters. */
  typed?: number;
  tookMs: number;
}

export interface PublicStatus {
  lastIndexedAt: string | null;
  stream: { lastEventAt: string | null; idleSeconds: number | null };
}

export interface AgentConfig {
  enabled: boolean;
  external?: boolean;
  warnExternal?: boolean;
  provider?: { id: string; name: string; model?: string };
}

export interface ClientConfig {
  displayMode: string;
  enterBehavior: string;
  shortcut: string;
  language: string;
  filters: {
    rooms: boolean;
    authors: boolean;
    time: boolean;
    attachments: boolean;
    threads: boolean;
    sort: boolean;
    defaultSort: string;
    agePresets: number[];
    order: string[];
  };
  facets: boolean;
  suggestions: boolean;
}

export interface SettingsItem {
  key: string;
  env: string;
  kind: "string" | "number" | "decimal" | "boolean" | "list" | "secret";
  section: string;
  /** The word of the section and the option texts stand in web/i18n (K-101a). */
  value: string;
  locked: boolean;
  options?: { value: string }[];
  secretSet?: boolean;
  /** Multi-line text: render as a text field on its own line (K-034). */
  multiline?: boolean;
  /** Connection to the infrastructure: read-only, change only via the environment (K-029). */
  infra?: boolean;
  /** Origin of the displayed value; the service always names it (K-029). */
  source?: "env" | "store" | "default";
}

export interface SettingsResponse {
  sections: string[];
  items: SettingsItem[];
}

/** The first index build, as the indexer reports it (K-100). */
export interface BuildStatus {
  owner: string;
  stage: "backfill" | "swap";
  index: string;
  indexed: number;
  total: number;
  startedAt: string;
  heartbeatAt: string;
}

export interface AdminStatus {
  /** The service's version, read from `package.json` (K-097). */
  version: string;
  alias: string;
  index: string | null;
  /** Analyzer profile of the index (K-096): configured and built. */
  language: { configured: string; built: string | null };
  documents: number;
  mongo: { expectedDocuments: number; rooms: number };
  stream: { resumeToken: boolean; lastEventAt: string | null; lagSeconds: number | null; backlog: number };
  lastReconcile: { at: string | null; reports: number | null };
  /** The running first build (K-100); `null` means "none". */
  build: BuildStatus | null;
  client: { anchorFound: boolean; mode: string | null; seenAt: string | null } | null;
  reindex: { running: boolean; index?: string; indexed: number; total: number; error?: string } | null;
  /** Report of the setup (K-037). */
  setup?: StoredDoctorReport;
}

/** A check point of the setup (K-037). */
export interface DoctorCheck {
  id: string;
  title: string;
  ok: boolean;
  /** A note worth reading without anything to fix (K-096); `ok` stays true. */
  warn?: boolean;
  hint: string;
  detail?: string;
}

export interface DoctorReport {
  ok: boolean;
  checkedAt: string;
  checks: DoctorCheck[];
}

/** The stored report; `ok: null` means "not checked yet". */
export interface StoredDoctorReport {
  ok: boolean | null;
  checkedAt: string | null;
  checks: DoctorCheck[];
}

export interface ProviderProfile {
  id: string;
  name: string;
  baseUrl?: string;
  model?: string;
  /** Headers of the profile; sensitive values come masked as `***`. */
  extraHeaders?: Record<string, string>;
  /** Fields of the profile, as the service keeps them (src/admin/providers.ts). */
  contextWindow?: number;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  external: boolean;
  apiKeySet: boolean;
  isDefault: boolean;
}

export interface ProviderTestResult {
  implemented: boolean;
  ok: boolean;
  supportsTools?: boolean;
  latencyMs?: number;
  error?: string;
  message: string;
}

/** The formats of the export; `csv` is the service's default (K-048). */
export type ExportFormat = "csv" | "md" | "json";

/**
 * A finished file: the bytes and the name that the service has assigned.
 *
 * Bytes, not text: the CSV file begins with a byte order mark, and
 * `Response.text()` removes it when decoding. Built from the text, the mark
 * would be gone and Excel would read the umlauts wrongly — measured on 04.12.2026
 * against the running service.
 */
export interface ExportedFile {
  filename: string;
  bytes: ArrayBuffer;
}

/** A page of the room list; `next` is the offset of the next page (K-065). */
export interface RoomPage {
  rooms: RoomInfo[];
  next?: number;
}

/** A page of the person suggestions; `next` as with the room list. */
export interface UserPage {
  users: UserSuggestion[];
  next?: number;
}

/** Page size and offset of a suggestion list. */
export interface ListQuery {
  limit?: number;
  offset?: number;
}

export interface Api {
  config(): Promise<ClientConfig>;
  /** First check of the start path: is the login valid? (card K-023) */
  session(): Promise<{ ok: boolean; userId: string }>;
  /**
   * Identifier of the logged-in person. It can change without a reload (session
   * renewed, `main.tsx` writes into the same login object); the cache of the
   * filter lists depends on it (K-065).
   */
  identity(): string | undefined;
  search(params: SearchParams): Promise<SearchResponse>;
  suggest(params: SearchParams & { limit?: number }): Promise<SuggestResponse>;
  /** The current hits as a file (K-048); `format` chooses the form. */
  exportHits(params: SearchParams, format: ExportFormat, language: string): Promise<ExportedFile>;
  status(): Promise<PublicStatus>;
  agentConfig(): Promise<AgentConfig>;
  context(id: string, q?: string): Promise<ContextResponse>;
  /** Rooms for the input, page by page; without input the alphabetical list. */
  rooms(query: string, page?: ListQuery): Promise<RoomPage>;
  /** Names for a fixed list of identifiers — for chips whose room is not in the list. */
  roomsById(ids: string[]): Promise<RoomInfo[]>;
  /** Person suggestions: active real users with shared rooms. */
  users(query: string, page?: ListQuery): Promise<UserPage>;
  /** The own saved searches, newest first (K-024). */
  savedEntries(): Promise<SavedEntry[]>;
  /** An entry with full history (the answer text does not stand in the list). */
  savedEntry(id: string): Promise<SavedDetail>;
  /** Stores the state; `agent` asks for the shown agent answer to go along (2.0.0). */
  saveSearch(state: SavedScope, agent?: boolean): Promise<SavedEntry>;
  /** "Everything seen" (K-049): sets the viewing timestamp of the entry. */
  markSavedSeen(id: string): Promise<SavedEntry>;
  deleteSaved(id: string): Promise<{ deleted: boolean }>;
  clearSavedAgent(id: string): Promise<{ cleared: boolean }>;
  /** Empties the whole list of the person. */
  clearSaved(): Promise<{ removed: number }>;
  adminSettings(): Promise<SettingsResponse>;
  adminMe(): Promise<{ admin: boolean }>;
  adminSave(values: Record<string, string | null>): Promise<SettingsResponse>;
  adminStatus(): Promise<AdminStatus>;
  adminSetupCheck(): Promise<StoredDoctorReport>;
  runSetupCheck(): Promise<DoctorReport>;
  adminReindex(): Promise<{ started: boolean; index?: string }>;
  providers(): Promise<{ providers: ProviderProfile[]; default: string | null }>;
  saveProvider(input: Record<string, unknown>): Promise<{ provider: ProviderProfile }>;
  updateProvider(id: string, input: Record<string, unknown>): Promise<{ provider: ProviderProfile }>;
  deleteProvider(id: string): Promise<{ deleted: boolean }>;
  defaultProvider(id: string): Promise<{ default: string }>;
  testProvider(id: string): Promise<ProviderTestResult>;
}

function appendList(url: URLSearchParams, name: string, values: string[] | undefined): void {
  if (values === undefined || values.length === 0) return;
  url.set(name, values.join(","));
}

/**
 * The shared filter state of both endpoints. `sort`, `cursor` and `size`
 * stay outside: the suggestion endpoint does not have them and rejects them.
 *
 * The zone travels along (K-042): the service computes the day boundaries in it,
 * the client cannot do that: the service evaluates `after:`/`before:`. Sent along
 * is the name (`Europe/Berlin`), not an offset: that would be wrong twice a
 * year.
 *
 * It travels along even without a set period, because whether the search bar
 * contains a time clause is decided only by the evaluation in the service — a
 * detection in the client would be a second, imprecise syntax. The service
 * does the minimisation in the log itself: `timeZone` does not stand in the
 * parameters that `redactUrl` (src/server.ts) leaves in the access log.
 */
export function filterQuery(params: SearchParams): URLSearchParams {
  const query = new URLSearchParams();
  if (params.q.length > 0) query.set("q", params.q);
  appendList(query, "rooms", params.rooms);
  appendList(query, "authors", params.authors);
  if (params.after) query.set("after", params.after);
  if (params.before) query.set("before", params.before);
  const timeZone = params.timeZone ?? browserTimeZone();
  if (timeZone !== undefined) query.set("timeZone", timeZone);
  appendList(query, "has", params.has);
  if (params.threads) query.set("threads", params.threads);
  return query;
}

/** The time zone of the browser as a name; `undefined` when the runtime names none. */
export function browserTimeZone(): string | undefined {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return zone !== undefined && zone.trim().length > 0 ? zone.trim() : undefined;
  } catch {
    // Without Intl there is no name; the service then stays at UTC.
    return undefined;
  }
}

export function createApi(options: { basePath: string; getTokens: () => Tokens }): Api {
  /**
   * Answer of the role query, once per login (K-025 d).
   *
   * The page renders several times; without this marker every render asks again.
   * The key is the login, not the page: if the login values come only from the
   * loader, it asks exactly once.
   */
  let adminRole: Promise<{ admin: boolean }> | undefined;
  let adminRoleKey: string | undefined;

  async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    const tokens = options.getTokens();
    if (tokens.userId && tokens.token) {
      headers.set("X-User-Id", tokens.userId);
      headers.set("X-Auth-Token", tokens.token);
    }
    if (init.body !== undefined) headers.set("content-type", "application/json");
    const response = await fetch(`${options.basePath}${path}`, { ...init, headers });
    if (!response.ok) await fail(response);
    const text = await response.text();
    return (text.length > 0 ? JSON.parse(text) : undefined) as T;
  }

  /** Turn a rejected response into an error with a readable message. */
  async function fail(response: Response): Promise<never> {
    let message = `HTTP ${response.status}`;
    let code: string | undefined;
    try {
      const body = (await response.json()) as { message?: unknown; code?: unknown };
      if (typeof body.message === "string") message = body.message;
      if (typeof body.code === "string" && body.code.length > 0) code = body.code;
    } catch {
      // No JSON body: the status suffices.
    }
    throw new ApiError(response.status, message, code);
  }

  /**
   * The export delivers a file, not JSON: its own path with the same
   * login values. The file name comes from the header of the response — there
   * stands the timestamp that the service has assigned.
   *
   * The parameters travel in the body like everywhere else (2.0.0): a term in
   * the address would be written into every access log on the way.
   */
  async function download(path: string, body: string, format: ExportFormat): Promise<ExportedFile> {
    const headers = new Headers({ "content-type": "application/json" });
    const tokens = options.getTokens();
    if (tokens.userId && tokens.token) {
      headers.set("X-User-Id", tokens.userId);
      headers.set("X-Auth-Token", tokens.token);
    }
    const response = await fetch(`${options.basePath}${path}`, { method: "POST", headers, body });
    if (!response.ok) await fail(response);
    const disposition = response.headers.get("content-disposition") ?? "";
    const named = /filename="([^"]+)"/.exec(disposition);
    return { filename: named?.[1] ?? `hits.${format}`, bytes: await response.arrayBuffer() };
  }

  /** The filter state as a JSON body: the same names and values as the query string had. */
  function asBody(query: URLSearchParams): string {
    return JSON.stringify(Object.fromEntries(query));
  }

  return {
    config: () => request<ClientConfig>("/api/client/config"),
    session: () => request<{ ok: boolean; userId: string }>("/api/client/session"),
    identity: () => options.getTokens().userId,
    search: (params) => {
      const query = filterQuery(params);
      if (params.sort) query.set("sort", params.sort);
      if (params.cursor) query.set("cursor", params.cursor);
      if (params.size) query.set("size", String(params.size));
      return request<SearchResponse>("/api/search", { method: "POST", body: asBody(query) });
    },
    suggest: (params) => {
      const query = filterQuery(params);
      query.set("limit", String(params.limit ?? 5));
      return request<SuggestResponse>("/api/search/suggest", { method: "POST", body: asBody(query) });
    },
    exportHits: (params, format, language) => {
      const query = filterQuery(params);
      if (params.sort) query.set("sort", params.sort);
      query.set("format", format);
      query.set("language", language);
      return download("/api/search/export", asBody(query), format);
    },
    status: () => request<PublicStatus>("/api/status"),
    agentConfig: () => request<AgentConfig>("/api/agent/config"),
    context: (id, q) => {
      const body: Record<string, string> = { before: "2", after: "2" };
      if (q !== undefined && q.length > 0) body.q = q;
      return request<ContextResponse>(`/api/context/${encodeURIComponent(id)}`, {
        method: "POST",
        body: JSON.stringify(body),
      });
    },
    rooms: (query, page = {}) => {
      const body: Record<string, string> = { q: query };
      if (page.limit !== undefined) body.limit = String(page.limit);
      if (page.offset !== undefined) body.offset = String(page.offset);
      return request<RoomPage>("/api/rooms", { method: "POST", body: JSON.stringify(body) });
    },
    roomsById: (ids) =>
      request<{ rooms: RoomInfo[] }>("/api/rooms", {
        method: "POST",
        body: JSON.stringify({ ids: ids.join(",") }),
      }).then((body) => body.rooms),
    users: (query, page = {}) => {
      const body: Record<string, string> = { q: query, limit: String(page.limit ?? 50) };
      if (page.offset !== undefined) body.offset = String(page.offset);
      return request<UserPage>("/api/users/suggest", { method: "POST", body: JSON.stringify(body) });
    },
    savedEntries: () => request<{ entries: SavedEntry[] }>("/api/saved").then((body) => body.entries),
    savedEntry: (id) =>
      request<{ entry: SavedDetail }>(`/api/saved/${encodeURIComponent(id)}`).then((body) => body.entry),
    saveSearch: (state, agent = false) =>
      request<{ entry: SavedEntry }>("/api/saved", {
        method: "POST",
        // `agent: true` asks for the answer the person is looking at (2.0.0
        // point 1). The content stays in the service; only the click asks for it.
        body: JSON.stringify(agent ? { state, agent: true } : { state }),
      }).then((body) => body.entry),
    deleteSaved: (id) => request<{ deleted: boolean }>(`/api/saved/${encodeURIComponent(id)}`, { method: "DELETE" }),
    markSavedSeen: (id) =>
      // `keepalive`: the click sets the timestamp; an immediate reload must not
      // abort the request, otherwise the number would stand there again on the
      // next build.
      request<{ entry: SavedEntry }>(`/api/saved/${encodeURIComponent(id)}/seen`, {
        method: "POST",
        keepalive: true,
      }).then((body) => body.entry),

    clearSavedAgent: (id) =>
      request<{ cleared: boolean }>(`/api/saved/${encodeURIComponent(id)}/agent`, { method: "DELETE" }),
    clearSaved: () => request<{ removed: number }>("/api/saved", { method: "DELETE" }),
    adminSettings: () => request<SettingsResponse>("/api/admin/settings"),
    adminMe: () => {
      const tokens = options.getTokens();
      // Without login values there is nothing to ask; a call would end in 401.
      if (!tokens.userId || !tokens.token) return Promise.resolve({ admin: false });
      const key = `${tokens.userId}\u0000${tokens.token}`;
      if (adminRole === undefined || adminRoleKey !== key) {
        adminRoleKey = key;
        adminRole = request<{ admin: boolean }>("/api/admin/me").catch((error: unknown) => {
          // Do not remember an error: the next call may try it again.
          adminRole = undefined;
          throw error;
        });
      }
      return adminRole;
    },
    adminSave: (values) =>
      request<SettingsResponse>("/api/admin/settings", { method: "PUT", body: JSON.stringify({ values }) }),
    adminStatus: () => request<AdminStatus>("/api/admin/status"),
    adminSetupCheck: () => request<StoredDoctorReport>("/api/admin/setup-check"),
    runSetupCheck: () => request<DoctorReport>("/api/admin/setup-check", { method: "POST" }),
    adminReindex: () => request<{ started: boolean; index?: string }>("/api/admin/reindex", { method: "POST" }),
    providers: () => request<{ providers: ProviderProfile[]; default: string | null }>("/api/admin/providers"),
    saveProvider: (input) =>
      request<{ provider: ProviderProfile }>("/api/admin/providers", { method: "POST", body: JSON.stringify(input) }),
    updateProvider: (id, input) =>
      request<{ provider: ProviderProfile }>(`/api/admin/providers/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: JSON.stringify(input),
      }),
    deleteProvider: (id) =>
      request<{ deleted: boolean }>(`/api/admin/providers/${encodeURIComponent(id)}`, { method: "DELETE" }),
    defaultProvider: (id) =>
      request<{ default: string }>(`/api/admin/providers/${encodeURIComponent(id)}/default`, { method: "POST" }),
    testProvider: (id) =>
      request<ProviderTestResult>(`/api/admin/providers/${encodeURIComponent(id)}/test`, { method: "POST" }),
  };
}
