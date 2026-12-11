// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Global end of a test file (2.1.0).
 *
 * Preact runs passive effects and the cleanups of unmounted components after the
 * next frame: through `requestAnimationFrame`, or after a 35 ms timeout when no
 * frame comes (`afterNextFrame` in preact/hooks). When a test ends while such a
 * flush is still queued, it fires after the jsdom environment is gone and its
 * cleanups throw ("window is not defined") — vitest reports an unhandled error
 * and the whole run ends with exit code 1, although every assertion passed.
 * Measured 11.12.2026 under a load average of 31: the 35 ms timeout lost the race
 * against the end of the file.
 *
 * test/web/setup-preact.ts therefore lets preact schedule that flush as a
 * zero-delay timeout, so the waits below run after it in timer order,
 * independent of the machine's load. That hook lives in its own file under
 * test/web/: preact's types pull in the DOM library, which does not belong in
 * the type check of the server (tsconfig.json, es2024 only).
 *
 * A test's own statements do not change: the waits happen after the test body,
 * and a test that leaves real work pending still fails on its own assertions.
 */

import { afterEach } from "vitest";

afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
});
