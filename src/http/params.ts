// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Numeric parameters of the list endpoints (K-065): page size and offset.
 *
 * Both room lists and both people lists read the same two values with the same
 * rule. A number outside the bounds is a malformed request of the caller, not an
 * empty answer: the chip should notice that it asks for something else than the
 * service answers.
 */

import { ERROR_CODES, HttpError } from "./errors.ts";

/**
 * Upper bound of the offset. `skip` in MongoDB walks over the skipped rows; a
 * number of this magnitude keeps the cost per request small and lies far above
 * every corpus a select field needs.
 */
export const MAX_OFFSET = 10_000;

export interface CountParam {
  name: string;
  min: number;
  max: number;
  fallback: number;
}

export function countParam(value: unknown, spec: CountParam): number {
  if (value === undefined) return spec.fallback;
  const text = Array.isArray(value) ? value[0] : value;
  const expected = `${spec.name} must be a whole number between ${spec.min} and ${spec.max}.`;
  if (typeof text !== "string" || !/^\d+$/.test(text)) throw new HttpError(400, expected, ERROR_CODES.invalidField);
  const number = Number(text);
  if (number < spec.min || number > spec.max) throw new HttpError(400, expected, ERROR_CODES.invalidField);
  return number;
}

/**
 * Upper bound of a filter body.
 *
 * The six filter endpoints carry at most a few hundred bytes of parameters
 * (`q` 512, lists 50 x 200, ids and page numbers bounded). Fastify parses the
 * body before the handler checks the login, so without this limit an anonymous
 * caller could force a 1 MB parse per request.
 */
export const FILTER_BODY_LIMIT = 64 * 1024;

/**
 * The parameters of a POST endpoint, read from the body.
 *
 * They used to travel in the query string. A search term there is written by
 * every web server on the way into its access log; the consent behind this
 * service promises no content logs, so the term must not be part of any address
 * (DSFA review, 2.0.0). The body is a flat record of strings — the same shape
 * the query string had, which keeps the parse functions of the endpoints
 * unchanged and leaves one validation path.
 */
export function bodyOf(body: unknown): Record<string, unknown> {
  if (body === undefined || body === null) return {};
  if (typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "The body must be a JSON object.", ERROR_CODES.invalidRequest);
  }
  return body as Record<string, unknown>;
}

/**
 * The answer to the old GET form of an endpoint that now reads a body.
 *
 * The route stays registered on purpose: it names the reason instead of leaving
 * the caller with a bare 404, and it keeps the contract explicit. Without it
 * Fastify answers 404 and hands the request to the not-found handler — which does
 * redact the address here (src/server.ts), but a term in the query string of a
 * mistyped path is exactly the kind of accident this release removes.
 */
export function bodyOnly(): HttpError {
  return new HttpError(
    405,
    "This endpoint takes its parameters as a JSON body over POST; the query string is not read.",
    ERROR_CODES.invalidRequest,
  );
}
