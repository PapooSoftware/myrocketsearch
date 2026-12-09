// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Check rule of the start path (card K-023).
 *
 * The login lies only in the browser (`Meteor.userId`, `Meteor.loginToken` in
 * the `localStorage`); a 302 of the service to the document could not see it.
 * The decision therefore falls here, before the first render — and only for the
 * top page: in the parent frame it draws without a redirect, there the
 * login belongs to Rocket.Chat. Checked in test/web/main-gate.test.ts, without DOM.
 */

import { ApiError, type Tokens } from "./api.ts";
import { addressSearch, embedMode, parseState } from "./state.ts";

/** Start page of Rocket.Chat; the login stands there. */
const HOME_ROUTE = "/home";

export type SessionVerdict = "ok" | "denied" | "unreachable";

/** Asks the service whether the supplied login is valid. */
export type SessionCheck = () => Promise<SessionVerdict>;

export interface StartInput {
  /** The own query string (window.location.search). */
  search: string;
  /** The raw value of `embed` from the address. */
  embed: string;
  /** Does the page stand in a parent frame? (window.parent !== window) */
  framed: boolean;
  tokens: Tokens;
}

export type StartOutcome =
  | { kind: "render" }
  /** The service does not answer: a short notice instead of the page. */
  | { kind: "notice" }
  /**
   * The state that rides along is `search`: the caller hands it over in the tab
   * (sessionStorage) before it navigates. A term in the address of the redirect
   * would be written into the access log of that request (2.0.0).
   */
  | { kind: "redirect"; url: string; search: string };

/**
 * The start page. Its address carries no search state (2.0.0): the state is
 * handed over in the tab and taken by the loader from there. Until 1.1.1 it stood
 * in the address of the redirect, which put the term into the access log of every
 * server on the way.
 */
export function homeUrl(): string {
  return HOME_ROUTE;
}

export async function startOutcome(input: StartInput, check: SessionCheck): Promise<StartOutcome> {
  // In the parent frame the login belongs to Rocket.Chat, not to this page: a
  // redirect would replace the search with a login form in the middle of the
  // client page. With the own hostname (own/reports/plan.md, "own hostname")
  // the login moreover does not lie in the localStorage of this origin at all —
  // it only comes as a message from the loader. The frame therefore draws as
  // before K-023; a rejected login appears as an error band of the search.
  if (input.framed) return { kind: "render" };

  const carried = addressSearch(parseState(input.search));
  const embed = embedMode(input.embed);
  // Without a parent frame the page would be "naked" here: no head, no bar,
  // no way back. It belongs in the main area of the start page.
  if (embed === "home" || embed === "overlay") {
    return { kind: "redirect", url: homeUrl(), search: carried };
  }
  if (!input.tokens.userId || !input.tokens.token) {
    return { kind: "redirect", url: homeUrl(), search: carried };
  }
  const verdict = await check();
  if (verdict === "denied") return { kind: "redirect", url: homeUrl(), search: carried };
  if (verdict === "unreachable") return { kind: "notice" };
  return { kind: "render" };
}

/**
 * Translates the result of the session query into a verdict. Only a rejected
 * login leads to the redirect; a failed service does not — otherwise
 * a restart would send all logged-in persons to the login. A
 * throttling (429) and every other error also mean "not reachable" here:
 * then the login cannot be checked, and the page shows the notice.
 */
export function sessionCheck(call: () => Promise<unknown>): SessionCheck {
  return async () => {
    try {
      await call();
      return "ok";
    } catch (error) {
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) return "denied";
      return "unreachable";
    }
  };
}

export interface BootNoticeLabels {
  text: string;
  retry: string;
}

/**
 * A short notice instead of the page when the service does not answer. It replaces the
 * content of the target element: nothing of the search page may stand here.
 */
export function showBootNotice(root: HTMLElement, labels: BootNoticeLabels, onRetry: () => void): void {
  const doc = root.ownerDocument;
  const box = doc.createElement("div");
  box.className = "rcs-boot-notice";
  const text = doc.createElement("p");
  text.textContent = labels.text;
  const button = doc.createElement("button");
  button.type = "button";
  button.className = "rcs-boot-retry";
  button.textContent = labels.retry;
  button.addEventListener("click", onRetry);
  box.append(text, button);
  root.replaceChildren(box);
}
