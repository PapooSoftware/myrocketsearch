// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Request for a new session token (card K-027).
 *
 * The service keeps its own session tokens (`rcs1.…`) only in memory;
 * after a restart they are invalid. The Rocket.Chat token behind them stays
 * valid. Only the loader can exchange a new one — the page in the frame therefore
 * asks it via the parent page. It sends no login values along: they stand
 * in the loader's localStorage, and in the case of an own
 * hostname the page does not know them at all.
 */

import type { Tokens } from "./api.ts";

/** Message type of the request; the loader's answer is `rc-search:tokens`. */
export const NEED_SESSION_TYPE = "rc-search:need-session";
/** Message type of the loader's answer. */
export const TOKENS_TYPE = "rc-search:tokens";

/** The parent window, as far as the page needs it. */
export interface ParentWindow {
  postMessage(message: unknown, targetOrigin: string): void;
}

/** Asks the embedding loader for a new session token. */
export function postNeedSession(parent: ParentWindow, origin: string): void {
  parent.postMessage({ type: NEED_SESSION_TYPE }, origin);
}

/**
 * Accepts the loader's answer. The login values are only taken over
 * when both are strings.
 *
 * The search is repeated even with an answer without values: then the
 * loader could not exchange (nobody is logged in any more). If the message fell
 * away in this case, the page would stay silent — the second 401, on which the notice
 * with "retry" hangs, would never come about.
 *
 * Return: true when the message was the answer to a request.
 */
export function applyLoaderMessage(tokens: Tokens, data: unknown): boolean {
  const message = data as { type?: unknown; userId?: unknown; token?: unknown } | null;
  if (message === null || typeof message !== "object" || message.type !== TOKENS_TYPE) return false;
  if (typeof message.userId === "string" && typeof message.token === "string") {
    tokens.userId = message.userId;
    tokens.token = message.token;
  }
  return true;
}
