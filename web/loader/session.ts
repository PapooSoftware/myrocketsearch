// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Login of the loader (ticket K-016, item L4).
 *
 * The loader reads `Meteor.loginToken` only to exchange it ONCE for an own,
 * short-lived session token. Afterwards every request of the menu
 * and every frame of the search service carries this token; the Rocket.Chat token stays
 * lying around for the renewal alone. The own token stands in the sessionStorage and
 * disappears with the tab.
 *
 * If the exchange fails (service not reachable), the loader continues to work with the
 * Rocket.Chat token — the search should not fail because of an exchange.
 */

/** Key of the own token; only for this origin and this tab. */
export const SESSION_STORAGE_KEY = "rcs:session";
/** How long before expiry the renewal already happens. */
const RENEW_BEFORE_MS = 30_000;
/** Block after a rejected exchange, so that not every keystroke asks anew. */
const DENIED_MS = 5_000;

export interface Tokens {
  userId?: string;
  token?: string;
}

interface Stored {
  userId: string;
  token: string;
  expiresAt: number;
}

type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string> },
) => Promise<{
  ok?: boolean;
  status?: number;
  headers?: { get(name: string): string | null };
  json(): Promise<unknown>;
}>;

export interface SessionClientOptions {
  basePath: string;
  localStorage: Storage;
  sessionStorage: Storage;
  fetchImpl?: FetchLike;
  now?: () => number;
}

export interface RenewOptions {
  /**
   * Releases the block after a rejected exchange (ticket K-027). A 401
   * of the page does not mean that Rocket.Chat rejected the token: after a
   * restart of the service it still applies, only the own token in the memory is
   * gone. The route's throttling stays untouched by this.
   */
  force?: boolean;
}

export interface SessionClient {
  /** The state that would go to a request right now. */
  current(): Tokens;
  /** Expiry of the own token (ms since the epoch), if one is stored. */
  expiresAt(): number | undefined;
  /** Provides a valid own token (exchange on the first time). */
  ensure(): Promise<Tokens>;
  /** Discards the own token and exchanges anew. */
  renew(options?: RenewOptions): Promise<Tokens>;
  /** Invalidates the own token on the service. */
  revoke(): Promise<void>;
}

/** The reported wait time of a 429 response in milliseconds. */
function retryAfterMs(response: { headers?: { get(name: string): string | null } }): number | undefined {
  const value = response.headers?.get("retry-after") ?? null;
  if (value === null) return undefined;
  const seconds = Number.parseInt(value, 10);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1_000 : undefined;
}

function meteorTokens(localStorage: Storage): Tokens {
  try {
    return {
      userId: localStorage.getItem("Meteor.userId") ?? undefined,
      token: localStorage.getItem("Meteor.loginToken") ?? undefined,
    };
  } catch {
    // localStorage can be locked in embedded contexts.
    return {};
  }
}

function readStored(storage: Storage): Stored | undefined {
  try {
    const raw = storage.getItem(SESSION_STORAGE_KEY);
    if (raw === null) return undefined;
    const value = JSON.parse(raw) as Partial<Stored>;
    if (typeof value.userId !== "string" || typeof value.token !== "string" || typeof value.expiresAt !== "number") {
      return undefined;
    }
    return { userId: value.userId, token: value.token, expiresAt: value.expiresAt };
  } catch {
    return undefined;
  }
}

function authHeaders(tokens: Tokens): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (tokens.userId !== undefined) headers["x-user-id"] = tokens.userId;
  if (tokens.token !== undefined) headers["x-auth-token"] = tokens.token;
  return headers;
}

export function createSessionClient(options: SessionClientOptions): SessionClient {
  const basePath = options.basePath.replace(/\/+$/, "");
  const now = options.now ?? Date.now;
  const fetchImpl: FetchLike =
    options.fetchImpl ?? ((url, init) => (globalThis.fetch as unknown as FetchLike)(url, init));

  /** Discards the entry in the tab and invalidates the token on the service. */
  const drop = async (stored: Stored): Promise<void> => {
    try {
      options.sessionStorage.removeItem(SESSION_STORAGE_KEY);
    } catch {
      // nothing to clear.
    }
    try {
      await fetchImpl(`${basePath}/api/session`, { method: "DELETE", headers: authHeaders(stored) });
    } catch {
      // The logout path is incidental; the tab excludes the token anyway.
    }
  };

  /**
   * The stored token, as long as it is valid AND belongs to the logged-in person.
   * After a logout `Meteor.userId` is missing, after an account change in the
   * same tab a different one stands there — both invalidate the own token, otherwise
   * the frame would search with the rights of the previous person (ticket K-016 L4).
   */
  const usable = (): Stored | undefined => {
    const stored = readStored(options.sessionStorage);
    if (stored === undefined) return undefined;
    const meteor = meteorTokens(options.localStorage);
    // Logout (no Meteor.userId) or person change in the same tab: the
    // own token then belongs to nobody anymore. If only the login token is missing, the
    // session is ended as well (hardening from the re-check 02.12.2026).
    if (meteor.userId !== stored.userId || meteor.token === undefined) {
      void drop(stored);
      return undefined;
    }
    return stored.expiresAt - RENEW_BEFORE_MS > now() ? stored : undefined;
  };

  const current = (): Tokens => {
    const stored = usable();
    if (stored !== undefined) return { userId: stored.userId, token: stored.token };
    return meteorTokens(options.localStorage);
  };

  // After a rejected exchange (401 of the Rocket.Chat token) no second
  // attempt per keystroke: the service would have twice as many calls as needed
  // and the route's throttling would be exhausted faster than expected. The throttling
  // (429) is separate from it: it applies even when the page explicitly asks for
  // a new exchange (ticket K-027).
  let deniedUntil = 0;
  let throttledUntil = 0;
  let inFlight: Promise<Tokens> | undefined;

  const exchangeOnce = async (): Promise<Tokens> => {
    const meteor = meteorTokens(options.localStorage);
    if (meteor.userId === undefined || meteor.token === undefined) return {};
    if (now() < deniedUntil || now() < throttledUntil) return meteor;
    try {
      const response = await fetchImpl(`${basePath}/api/session`, {
        method: "POST",
        headers: authHeaders(meteor),
      });
      if (response.status === 429) {
        // The reported wait time applies; without a value the short block.
        throttledUntil = now() + (retryAfterMs(response) ?? DENIED_MS);
        return meteor;
      }
      if (response.status !== 200) {
        deniedUntil = now() + DENIED_MS;
        return meteor;
      }
      const body = (await response.json()) as Partial<Stored>;
      if (typeof body.token !== "string" || typeof body.userId !== "string" || typeof body.expiresAt !== "number") {
        return meteor;
      }
      try {
        options.sessionStorage.setItem(
          SESSION_STORAGE_KEY,
          JSON.stringify({ userId: body.userId, token: body.token, expiresAt: body.expiresAt }),
        );
      } catch {
        // Locked storage: the token then lives only in this response.
      }
      return { userId: body.userId, token: body.token };
    } catch {
      return meteor;
    }
  };

  /** Two simultaneous exchange attempts (menu and frame) share one call. */
  const exchange = (): Promise<Tokens> => {
    inFlight ??= exchangeOnce().finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  };

  const ensure = async (): Promise<Tokens> => {
    const stored = usable();
    if (stored !== undefined) return { userId: stored.userId, token: stored.token };
    return exchange();
  };

  const renew = async (overrides?: RenewOptions): Promise<Tokens> => {
    try {
      options.sessionStorage.removeItem(SESSION_STORAGE_KEY);
    } catch {
      // nothing to clear.
    }
    if (overrides?.force === true) deniedUntil = 0;
    return exchange();
  };

  return {
    current,
    expiresAt() {
      return usable()?.expiresAt;
    },
    ensure,
    renew,
    async revoke() {
      const stored = readStored(options.sessionStorage);
      if (stored !== undefined) await drop(stored);
    },
  };
}
