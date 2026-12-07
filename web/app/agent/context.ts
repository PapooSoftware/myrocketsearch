// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The context of the question (card K-031): the hits the person currently sees.
 *
 * It goes to the service on sending; the service checks every hit against the storage and the
 * person's rights. Here stands only what the page sends along: the hits
 * of the list in their order, at most 30, as pure text without
 * highlighting.
 */

import type { AgentContextHit, SearchResponse } from "../api.ts";
import { snippetText } from "./sanitize.ts";

/**
 * Maximum number of hits that go along as context. The service shortens them
 * additionally at the character budget; here stands the limit so that the question is not paid for
 * with the whole list.
 */
export const CONTEXT_LIMIT = 30;

/**
 * The displayed hits as context. The text cut comes from the
 * hit list, but without highlighting and sanitized like the display: the agent
 * gets pure text, no HTML snippet. A hit without identifier or
 * room drops out — the service cannot check it then.
 */
export function contextOfResult(result: SearchResponse | undefined): AgentContextHit[] {
  return (result?.hits ?? [])
    .filter((hit) => hit.id.length > 0 && hit.rid.length > 0)
    .slice(0, CONTEXT_LIMIT)
    .map((hit) => ({
      id: hit.id,
      rid: hit.rid,
      ...(hit.author.username !== undefined ? { author: hit.author.username } : {}),
      ...(hit.ts !== undefined ? { ts: hit.ts } : {}),
      text: snippetText(hit.snippet),
    }));
}
