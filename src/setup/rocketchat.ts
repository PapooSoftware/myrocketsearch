// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The access to Rocket.Chat that setup and check need (K-037).
 *
 * Two peculiarities of 8.9 shape this file:
 *
 * - A write to a setting demands the password confirmation
 *   (`x-2fa-method: password`, `x-2fa-code: <sha256 hex of the plain-text
 *   password>`), otherwise it answers 400 "TOTP Required"
 *   (own/reports/compat/8.9.md). So it travels with every write; an account
 *   without two-factor does not mind it.
 * - `GET /api/v1/settings/<id>` answers 404 when the id is missing. For the
 *   setup that is not an error but a state ("did not exist before"), which is
 *   why `getSetting` returns `found: false` there.
 *
 * The password lives in this class only and only to compute the confirmation
 * code; it leaves in no message.
 */

import { createHash, randomBytes } from "node:crypto";
import type { SetupClient, SetupSetting } from "./apply.ts";

export type SetupFetch = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ status: number; text(): Promise<string> }>;

export interface SetupSession {
  userId: string;
  authToken: string;
  /**
   * The token is a personal access token (K-099), not the outcome of a login.
   * Two consequences: it cannot confirm a setting write, and logging out would
   * revoke it.
   */
  personalToken?: boolean;
}

const TIMEOUT_MS = 15_000;

/** Wait per call: a hanging gateway should not hold up the setup. */
function withTimeout(): AbortSignal {
  return AbortSignal.timeout(TIMEOUT_MS);
}

function twoFactorCode(password: string): string {
  return createHash("sha256").update(password, "utf8").digest("hex");
}

/** JSON from the other side; an HTML error page becomes a readable message. */
function parseJson(text: string, what: string, address: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(
      `${what}: the answer of ${address} is no JSON (${shorten(text)}). Is Rocket.Chat really answering at this address?`,
    );
  }
}

async function request(
  fetchImpl: SetupFetch,
  url: string,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; text: string }> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  let body: string | undefined;
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  // String concatenation instead of `new URL(path, url)`: an absolute path
  // discards everything but the origin there, and an installation under
  // /rocketchat would no longer be reachable (finding of the cold review).
  const response = await fetchImpl(`${url.replace(/\/+$/, "")}${path}`, {
    method: options.method ?? "GET",
    headers,
    ...(body === undefined ? {} : { body }),
    signal: withTimeout(),
  });
  return { status: response.status, text: await response.text() };
}

export interface LoginOptions {
  url: string;
  user: string;
  password: string;
  fetchImpl?: SetupFetch;
}

/**
 * Signs in the administrative account. The answer carries user id and token;
 * the password itself stays here and is not returned.
 */
export async function loginAdmin(options: LoginOptions): Promise<SetupSession> {
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as SetupFetch);
  const { status, text } = await request(fetchImpl, options.url, "/api/v1/login", {
    method: "POST",
    body: { user: options.user, password: options.password },
  });
  if (status !== 200) {
    throw new Error(
      `Login to Rocket.Chat as "${options.user}" failed (${status}). Check RCSEARCH_SETUP_ADMIN and RCSEARCH_SETUP_PASSWORD. ${shorten(text)}`,
    );
  }
  const parsed = parseJson(text, "login", options.url) as { data?: { userId?: unknown; authToken?: unknown } };
  const userId = parsed.data?.userId;
  const authToken = parsed.data?.authToken;
  if (typeof userId !== "string" || typeof authToken !== "string") {
    throw new Error(`Login to Rocket.Chat returned no user id and no token: ${shorten(text)}`);
  }
  return { userId, authToken };
}

function shorten(text: string): string {
  // Control characters are not whitespace: a remote host could otherwise paint
  // over the operator's terminal (a fake "nothing to change" line, say).
  const single = text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
  return single.length > 200 ? `${single.slice(0, 200)}…` : single;
}

export interface CreatedToken {
  userId: string;
  token: string;
}

/**
 * Issues a personal access token for the signed-in account (K-099).
 *
 * The self check needs to read settings afterwards, and a password kept in
 * `.env` for that would be the administrative password in plain text forever.
 * The token is created once with the password the operator typed, and the
 * password is not stored. Revoking: My Account → Security → Personal Access
 * Tokens.
 *
 * `users.createToken` is not this endpoint: since 8.0 it issues a *session* token
 * gated by `CREATE_TOKENS_FOR_USERS_SECRET` and expires like a login. The
 * personal token comes from `users.generatePersonalAccessToken`, which requires
 * the two-factor confirmation computed from the password — the same header pair
 * a setting write needs (own/reports/compat/8.9.md documents the pair for the
 * settings write; the token endpoint answered a live 8.9.0 with the same pair on
 * 05.12.2026).
 */
export async function createPersonalAccessToken(options: {
  url: string;
  session: SetupSession;
  password: string;
  name?: string;
  fetchImpl?: SetupFetch;
}): Promise<CreatedToken> {
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as SetupFetch);
  // A unique name: Rocket.Chat refuses a second token of the same name, and a run
  // whose token was revoked (or whose .env was lost) has to be able to create one.
  const name = options.name ?? `myrocketsearch-setup-${randomBytes(3).toString("hex")}`;
  const { status, text } = await request(fetchImpl, options.url, "/api/v1/users.generatePersonalAccessToken", {
    method: "POST",
    headers: {
      "X-User-Id": options.session.userId,
      "X-Auth-Token": options.session.authToken,
      "x-2fa-method": "password",
      "x-2fa-code": twoFactorCode(options.password),
    },
    body: { tokenName: name },
  });
  if (status !== 200) {
    throw new Error(
      `Rocket.Chat refused to issue a personal access token (${status}). ${shorten(text)} ` +
        'The permission create-personal-access-tokens may be missing on the account, or two-factor authentication blocks the write (own/reports/compat/8.9.md).',
    );
  }
  const parsed = parseJson(text, "personal access token", options.url) as { token?: unknown };
  const token = parsed.token;
  if (typeof token !== "string" || token.length === 0) {
    throw new Error(`the token response carried no token: ${shorten(text)}`);
  }
  return { userId: options.session.userId, token };
}

export interface RocketChatSetupClientOptions {
  url: string;
  session: SetupSession;
  /** Plain-text password of the account, only for the confirmation code. */
  password?: string;
  fetchImpl?: SetupFetch;
}

export class RocketChatSetupClient implements SetupClient {
  readonly #url: string;
  readonly #session: SetupSession;
  readonly #password: string | undefined;
  readonly #fetch: SetupFetch;

  constructor(options: RocketChatSetupClientOptions) {
    this.#url = options.url;
    this.#session = options.session;
    this.#password = options.password;
    this.#fetch = options.fetchImpl ?? (globalThis.fetch as unknown as SetupFetch);
  }

  get #headers(): Record<string, string> {
    return { "X-User-Id": this.#session.userId, "X-Auth-Token": this.#session.authToken };
  }

  async getSetting(id: string): Promise<SetupSetting> {
    const { status, text } = await request(this.#fetch, this.#url, `/api/v1/settings/${encodeURIComponent(id)}`, {
      headers: this.#headers,
    });
    if (status === 404) return { found: false };
    if (status !== 200) {
      throw new Error(`setting ${id} could not be read (${status}): ${shorten(text)}`);
    }
    const parsed = parseJson(text, `setting ${id}`, this.#url) as { value?: unknown };
    return { found: true, value: parsed.value };
  }

  async setSetting(id: string, value: unknown): Promise<void> {
    if (this.#password === undefined) {
      // A token session cannot write: 8.9 demands the confirmation code computed
      // from the password on every write, and a token carries no password.
      throw new Error(
        `setting ${id} needs the account password: Rocket.Chat confirms every write with a code computed from it, ` +
          "which a personal access token cannot provide. Run the setup step of init (or `rcsearch setup`) with the password.",
      );
    }
    const { status, text } = await request(this.#fetch, this.#url, `/api/v1/settings/${encodeURIComponent(id)}`, {
      method: "POST",
      headers: { ...this.#headers, "x-2fa-method": "password", "x-2fa-code": twoFactorCode(this.#password) },
      body: { value },
    });
    if (status !== 200) {
      throw new Error(`setting ${id} could not be written (${status}): ${shorten(text)}`);
    }
  }

  /** Reads a setting for the check; errors become a state instead of an exception. */
  async probeSetting(id: string): Promise<{ ok: boolean; value?: unknown; error?: string }> {
    try {
      const setting = await this.getSetting(id);
      return setting.found ? { ok: true, value: setting.value } : { ok: false, error: "setting is missing" };
    } catch (error) {
      return { ok: false, error: (error as Error).message };
    }
  }

  /**
   * Signs the session out. Without it, every service start and every click on
   * "check again" would collect another login token in the administrative
   * person's account (finding of the cold review).
   */
  async logout(): Promise<void> {
    // A personal access token is not a session: `logout` deletes the token, and
    // the operator would find it gone after a self check. The token stays valid
    // until it is revoked by hand.
    if (this.#session.personalToken === true) return;
    try {
      await request(this.#fetch, this.#url, "/api/v1/logout", { method: "POST", body: {} });
    } catch {
      // A failed logout may not turn the check into an error: the token expires
      // by itself.
    }
  }

  /** The roles of the signed-in person — the check's example query. */
  async me(): Promise<{ ok: boolean; username?: string; roles?: string[]; error?: string }> {
    try {
      const { status, text } = await request(this.#fetch, this.#url, "/api/v1/me", { headers: this.#headers });
      if (status !== 200) return { ok: false, error: `GET /api/v1/me answers ${status}` };
      const parsed = parseJson(text, "GET /api/v1/me", this.#url) as { username?: unknown; roles?: unknown };
      const roles = Array.isArray(parsed.roles) ? parsed.roles.filter((entry): entry is string => typeof entry === "string") : [];
      return {
        ok: roles.length > 0,
        ...(typeof parsed.username === "string" ? { username: parsed.username } : {}),
        roles,
        ...(roles.length > 0 ? {} : { error: "the answer names no roles" }),
      };
    } catch (error) {
      return { ok: false, error: (error as Error).message };
    }
  }
}
