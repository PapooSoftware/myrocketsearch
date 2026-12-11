// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Preact's after-paint flush in the tests (see test/setup.ts): a zero-delay
 * timeout instead of the next frame or a 35 ms timeout, so the cleanups of an
 * unmounted component run before the end of the test file, whatever the load.
 */

import { options } from "preact";

options.requestAnimationFrame = (callback: () => void): void => {
  setTimeout(callback, 0);
};
