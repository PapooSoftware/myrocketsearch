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
