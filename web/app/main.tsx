// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Entry point of the results page. The base path is derived from the own address
 * — the same build runs under every prefix. The login comes from
 * Rocket.Chat's localStorage (same origin) or via a message from the
 * loader.
 *
 * Before the first render stands the check of the direct call (card K-023):
 * without a valid login and as a frameless page in the modes home and overlay
 * it goes back to Rocket.Chat's start page, with the same search state.
 * The page only draws after that.
 */

import { render } from "preact";
import "./style.css";
import { App } from "./app.tsx";
import { createApi, type Tokens } from "./api.ts";
import { showBootNotice, sessionCheck, startOutcome } from "./gate.ts";
import { giveHandoff, writeCarried } from "../history-state.ts";
import { createTranslator } from "./i18n.ts";
import { applyLoaderMessage, postNeedSession } from "./session-renew.ts";
import { followParentTheme } from "./theme.ts";

function basePath(): string {
  const path = window.location.pathname;
  const marker = path.indexOf("/app/");
  if (marker >= 0) return path.slice(0, marker);
  if (path.endsWith("/app")) return path.slice(0, -4);
  return "/rc-search";
}

function readTokens(): Tokens {
  try {
    return {
      userId: window.localStorage.getItem("Meteor.userId") ?? undefined,
      token: window.localStorage.getItem("Meteor.loginToken") ?? undefined,
    };
  } catch {
    return {};
  }
}

const tokens: Tokens = readTokens();
const api = createApi({ basePath: basePath(), getTokens: () => tokens });
const root = document.getElementById("app");

/**
 * The address generation of the loader, last reported by it. The frame sends
 * it back with every state; from it the loader recognises a message that was
 * under way while forward or back moved the history.
 */
let generation = 0;

function listenForFrameMessages(): void {
  window.addEventListener("message", (event) => {
    // Only the embedding frame in the same origin may set login values and
    // prescribe the search state.
    if (event.origin !== window.location.origin) return;
    if (event.source !== window.parent) return;
    const data = event.data as { type?: unknown; userId?: unknown; token?: unknown; search?: unknown; generation?: unknown; front?: unknown } | null;
    if (!data) return;
    if (applyLoaderMessage(tokens, data)) {
      // Even an answer without values repeats the search: it means that the
      // exchange was rejected. The next 401 then shows the notice with
      // "retry" (card K-027).
      window.dispatchEvent(new CustomEvent("rc-search:refresh"));
      return;
    }
    if (data.type === "rc-search:focus") {
      // `front` means: the click wants to bring the search forward (panel closed).
      (window as unknown as { __rcsFocusFront?: boolean }).__rcsFocusFront = event.data?.front === true;
      // Click on the magnifier symbol in the header (card K-020): the search page
      // pulls itself forward — agent panel back to the hit list, cursor into the field.
      // The wish is noted down: it can arrive before the app hangs its listener
      // (measured 03.12.2026 — the same trap as with the agent message).
      (window as unknown as { __rcsFocusPending?: boolean }).__rcsFocusPending = true;
      window.dispatchEvent(new CustomEvent("rc-search:focus"));
      return;
    }
    if (data.type === "rc-search:state") {
      if (typeof data.search !== "string") return;
      if (typeof data.generation === "number") generation = data.generation;
      // The state goes into the frame's own history entry, never into its
      // address (2.0.0 — an address is requested and logged). The display keys
      // stay standing: they belong to the frame, not to the search.
      const params = new URLSearchParams(data.search);
      const current = new URLSearchParams(window.location.search);
      for (const key of ["embed", "view", "back"]) {
        const value = current.get(key);
        if (value !== null) params.set(key, value);
      }
      writeCarried(window.history, window.location, params.toString(), false, ["embed", "view", "back"]);
      // The message can arrive before the app hangs its listener (measured
      // 09.12.2026, the same trap as with the focus message): it is noted down
      // and picked up when the listener attaches.
      (window as unknown as { __rcsApplyPending?: string }).__rcsApplyPending = data.search;
      window.dispatchEvent(new CustomEvent("rc-search:apply", { detail: { search: data.search } }));
    }
  });
}

// Synchronous, before anything waits: the loader sends the login as soon as
// the frame is loaded, and this message may not fall into nothing.
listenForFrameMessages();

function start(): void {
  if (root) {
    // Standalone there is no loader: then it stays with the notice without a
    // button, and nobody is asked for a token (card K-027).
    const framed = window.parent !== window;
    render(
      <App
        basePath={basePath()}
        getTokens={() => tokens}
        getGeneration={() => generation}
        {...(framed
          ? { onNeedSession: () => postNeedSession(window.parent, window.location.origin) }
          : {})}
      />,
      root,
    );
  }

  // The theme comes from Rocket.Chat, not from the operating system: in the client's
  // frame the parent document is read, standalone the
  // system setting from the stylesheet applies.
  followParentTheme(document, window);
}

/** The service does not answer: a short notice instead of the search page. */
function showNotice(): void {
  if (!root) return;
  // The configured language stands in the service's configuration — and exactly that
  // is not reachable here. The browser language is the only source.
  const language = navigator.language.toLowerCase().startsWith("en") ? "en" : "de";
  const t = createTranslator(language);
  showBootNotice(root, { text: t("boot.unreachable"), retry: t("boot.retry") }, () => window.location.reload());
}

void (async () => {
  const outcome = await startOutcome(
    {
      search: window.location.search,
      embed: new URLSearchParams(window.location.search).get("embed") ?? "",
      framed: window.parent !== window,
      tokens,
    },
    sessionCheck(() => api.session()),
  );
  if (outcome.kind === "redirect") {
    // The state crosses the document change in the tab, not in the address
    // (2.0.0). An empty state must NOT clear a handoff that the loader wrote one
    // navigation earlier (standalone jump): the address no longer carries the
    // search, so this value is empty on every redirect of this kind.
    if (outcome.search.length > 0) giveHandoff(window.sessionStorage, outcome.search);
    window.location.replace(outcome.url);
    return;
  }
  if (outcome.kind === "notice") {
    showNotice();
    return;
  }
  start();
})();
