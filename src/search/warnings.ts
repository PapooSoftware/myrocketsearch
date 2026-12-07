// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The notes a query produces when part of the search line cannot be used.
 *
 * A note is not an error: the search still runs, only without that filter. The
 * interface shows it in the person's language, so a note travels as a code with
 * its values, never as prose. `warningText` is the English rendering for the
 * log, for the agent tool result and for tests; the interface reads
 * `warnings.<code>` from web/i18n.
 */
export const QUERY_WARNING_CODES = [
  "quotes_unclosed",
  "filter_without_value",
  "unknown_value",
  "unknown_value_as_text",
  "unknown_filter",
  "not_negatable",
  "invalid_date",
  "no_extension",
] as const;

export type QueryWarningCode = (typeof QUERY_WARNING_CODES)[number];

export interface QueryWarning {
  code: QueryWarningCode;
  params: Record<string, string>;
}

/** The English sentence for a note. */
export function warningText(warning: QueryWarning): string {
  const { code, params } = warning;
  switch (code) {
    case "quotes_unclosed":
      return "Unclosed quote: the rest of the input counts as text.";
    case "filter_without_value":
      return `Filter "${params.key}:" without a value was ignored.`;
    case "unknown_value":
      return `Unknown value "${params.value}" for ${params.key}:; the filter was ignored.`;
    case "unknown_value_as_text":
      return `Unknown value "${params.value}" for ${params.key}:; "${params.token}" counts as text.`;
    case "unknown_filter":
      return `Unknown filter "${params.key}:"; "${params.value}" counts as text.`;
    case "not_negatable":
      return `${params.key}: cannot be negated; "${params.value}" counts as text.`;
    case "invalid_date":
      return `"${params.value}" is not a valid date; the filter ${params.key}: was ignored.`;
    case "no_extension":
      return `"${params.value}" names no extension; the filter ${params.key}: was ignored.`;
  }
}
