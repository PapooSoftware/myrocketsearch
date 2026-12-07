// SPDX-License-Identifier: AGPL-3.0-only

import type { ErrorCode } from "./codes.ts";

export { ERROR_CODES, type ErrorCode } from "./codes.ts";

/**
 * An error with an HTTP status that a route may deliver unchanged.
 *
 * Without this type every route would have to guess status and text from the
 * error object; a thrown programming error would then look like a rejected
 * sign-in. Whatever is not thrown as an HttpError is a server error (500).
 */
export class HttpError extends Error {
  readonly statusCode: number;
  /**
   * The fixed code of this response (src/http/codes.ts). The interface shows a
   * sentence per code, so the code — not the message — is what a person reads.
   */
  readonly code: ErrorCode;

  constructor(statusCode: number, message: string, code: ErrorCode) {
    super(message);
    this.name = "HttpError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

/**
 * The body of the answer to an unknown path.
 *
 * A separate function because two places need it: the handler for unknown
 * routes and a route that should behave like an unknown one without proof
 * (metrics). Two different 404 bodies would be the hint that the route exists.
 */
export function notFoundBody(method: string, url: string): { statusCode: number; error: string; message: string } {
  // Without a code, in both uses: a field that only one of two answers carries
  // would be the hint that the route exists. Nobody sees this body as a
  // message — it belongs to a wrong address.
  return { statusCode: 404, error: "Not Found", message: `Route ${method}:${url} not found` };
}
