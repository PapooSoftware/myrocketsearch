// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Prometheus endpoint (operations). Text format, no personal data: only
 * counters, states and points in time. Search terms, names or message contents
 * do not belong here.
 */

import type { AdminStatus } from "./types.ts";
import { VERSION } from "../version.ts";

function num(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "0";
  return String(value);
}

export function prometheusMetrics(status: AdminStatus, up = 1): string {
  const lines: string[] = [];
  const metric = (name: string, help: string, type: "gauge" | "counter", value: string): void => {
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, `${name} ${value}`);
  };

  // The build itself: the version belongs to the release, not to the running
  // state. It therefore stays in the text even when the status was unreadable.
  lines.push(
    "# HELP rcsearch_build_info Version of the service, read from package.json (value is always 1)",
    "# TYPE rcsearch_build_info gauge",
    `rcsearch_build_info{version="${VERSION}"} 1`,
  );

  metric("rcsearch_up", "service reachable and status readable (1 = yes)", "gauge", up ? "1" : "0");
  metric("rcsearch_index_present", "alias points at an index (1 = yes)", "gauge", status.index ? "1" : "0");
  metric("rcsearch_documents", "documents in the index behind the alias", "gauge", num(status.documents));
  metric("rcsearch_expected_documents", "indexable messages in MongoDB", "gauge", num(status.mongo.expectedDocuments));
  metric("rcsearch_stream_backlog", "change stream backlog (expected minus indexed)", "gauge", num(status.stream.backlog));
  metric("rcsearch_stream_token_present", "resume token present (1 = yes)", "gauge", status.stream.resumeToken ? "1" : "0");
  metric("rcsearch_stream_lag_seconds", "seconds since the last stream event", "gauge", num(status.stream.lagSeconds));
  metric("rcsearch_reindex_running", "rebuild running (1 = yes)", "gauge", status.reindex?.running ? "1" : "0");
  metric(
    "rcsearch_reindex_indexed",
    "documents written by the running rebuild",
    "gauge",
    num(status.reindex?.indexed),
  );

  return `${lines.join("\n")}\n`;
}
