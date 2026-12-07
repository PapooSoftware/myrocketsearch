// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Status for the footer (K-007): how old the most recently indexed message is
 * and how long the change stream has processed nothing.
 *
 * Both are operational data, not content: the timestamp comes from the index
 * (`max(ts)`), the second number from the indexer's store. `idleSeconds`
 * deliberately does not mean "backlog": it is the time since the last processed
 * event. In a quiet collection it grows without anything lagging behind. A
 * document backlog (`expected − indexed`) can only the administration compute,
 * because it reads MongoDB; this endpoint does not do that.
 *
 * The status is an operational datum without room restriction — that is how the
 * card's spec has it ("for logged-in persons"). It reveals no rooms and no
 * messages. The route demands a login because it shows operational internals.
 */

import type { StateStore } from "../config/store.ts";
import { LAST_EVENT_KEY } from "../index/stream.ts";
import { ERROR_CODES, HttpError } from "../http/errors.ts";
import type { SearchClient } from "./query.ts";

export interface PublicStatus {
  lastIndexedAt: string | null;
  stream: { lastEventAt: string | null; idleSeconds: number | null };
}

export interface StatusDeps {
  client: SearchClient;
  alias: string;
  state: StateStore;
  /** For tests: fixed clock instead of Date.now. */
  now?: () => number;
  report?: (message: string, error: unknown) => void;
}

/** A date from the node's response; everything unreadable becomes `null`. */
function isoOf(bucket: unknown): string | null {
  const asString = (bucket as { value_as_string?: unknown } | undefined)?.value_as_string;
  if (typeof asString === "string" && asString.length > 0) {
    const date = new Date(asString);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  const value = (bucket as { value?: unknown } | undefined)?.value;
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export async function collectPublicStatus(deps: StatusDeps): Promise<PublicStatus> {
  let lastIndexedAt: string | null = null;
  let lastEventAt: string | null = null;
  try {
    const response = await deps.client.search({
      index: deps.alias,
      body: { size: 0, track_total_hits: false, aggs: { last: { max: { field: "ts" } } } },
    });
    const aggregations = (response.body as { aggregations?: Record<string, unknown> } | undefined)?.aggregations;
    lastIndexedAt = isoOf(aggregations?.last);
    // The same sink: a locked or closed store is an outage of the service
    // (503), not a programming error (500). The stored value is checked like
    // the index value — it goes into the footer's answer.
    const stored = deps.state.get(LAST_EVENT_KEY);
    lastEventAt =
      stored !== undefined && Number.isFinite(Date.parse(stored)) ? new Date(stored).toISOString() : null;
  } catch (error) {
    deps.report?.("status failed", error);
    throw new HttpError(503, "The status is not reachable right now.", ERROR_CODES.serviceUnavailable);
  }

  const now = (deps.now ?? Date.now)();
  const idleSeconds =
    lastEventAt !== null ? Math.max(0, Math.round((now - Date.parse(lastEventAt)) / 1000)) : null;
  return { lastIndexedAt, stream: { lastEventAt, idleSeconds } };
}
