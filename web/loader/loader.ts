// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Entry point of the loader. Is delivered as a standalone file
 * (`/rc-search/static/loader.js`) and entered in `Custom_Script_Logged_In`:
 *
 *   <script src="/rc-search/static/loader.js" defer></script>
 *
 * The base path is derived from the script's own address, so that the
 * loader also works under a prefix other than `/rc-search`, without being
 * rebuilt.
 */

import { startLoader, type LoaderConfig } from "./index.ts";
import type { Tokens } from "./session.ts";

function basePathFromScript(): string {
  const attribute = (document.currentScript as HTMLScriptElement | null)?.src;
  const scripts = Array.from(document.querySelectorAll<HTMLScriptElement>("script[src]"));
  const candidate =
    attribute ?? scripts.map((script) => script.src).find((src) => src.includes("/static/loader.js")) ?? "";
  const marker = "/static/loader.js";
  const index = candidate.indexOf(marker);
  if (index > 0) return candidate.slice(0, index);
  return "/rc-search";
}

function pickConfig(body: unknown): Partial<LoaderConfig> {
  const source = (body ?? {}) as Record<string, unknown>;
  const next: Partial<LoaderConfig> = {};
  if (source.displayMode === "home" || source.displayMode === "overlay" || source.displayMode === "standalone") {
    next.displayMode = source.displayMode;
  }
  if (source.enterBehavior === "button" || source.enterBehavior === "takeover" || source.enterBehavior === "ctrl") {
    next.enterBehavior = source.enterBehavior;
  }
  if (typeof source.shortcut === "string" && source.shortcut.length > 0) next.shortcut = source.shortcut;
  // The language of the interface (ticket K-030), resolved by the service. The loader
  // knows only German and English captions; a further language falls
  // back to English there, the page itself can carry it.
  if (typeof source.language === "string" && source.language.length > 0) next.language = source.language;
  return next;
}

const basePath = basePathFromScript();

startLoader({
  doc: document,
  win: window,
  basePath,
  async fetchConfig(tokens?: Tokens) {
    const headers: Record<string, string> = { accept: "application/json" };
    // Without a login the service answers with the setting; with it, it names
    // the person's account language (ticket K-030).
    if (tokens?.userId !== undefined && tokens.token !== undefined) {
      headers["x-user-id"] = tokens.userId;
      headers["x-auth-token"] = tokens.token;
    }
    const response = await fetch(`${basePath}/api/client/config`, { headers });
    if (!response.ok) return {};
    return pickConfig(await response.json());
  },
  reportAnchor(state) {
    // Only our own service, never Rocket.Chat. `keepalive` so that the report
    // survives an immediate navigation change.
    void fetch(`${basePath}/api/client/anchor`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(state),
      keepalive: true,
    }).catch(() => undefined);
  },
});
