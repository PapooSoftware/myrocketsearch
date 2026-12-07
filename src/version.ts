// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The project's version (K-097), read from `package.json` — the single source.
 * It appears in four places: `/healthz` (field `version`), the metrics
 * (`rcsearch_build_info`), `rcsearch --version` and the status card of the
 * administration.
 *
 * The path goes up from the module, not through the working directory: in the
 * container the file sits next to `src/` (`COPY package.json ./` in the
 * Dockerfile), in a checkout just the same. A second place to maintain the
 * number does not exist on purpose — number and display would drift apart.
 */

import { readFileSync } from "node:fs";

const PACKAGE_JSON = new URL("../package.json", import.meta.url);

/**
 * SemVer 2.0.0 including pre-release and build metadata. A release candidate
 * (`2.0.0-rc.1`) is a realistic case, and it must not stop the service from
 * starting just because it is not a bare X.Y.Z.
 */
const SEMVER =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** The version from `package.json`; throws when the file is unreadable or names no version. */
export function readVersion(path: URL | string = PACKAGE_JSON): string {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    // Without this file the service does not start at all; the message must
    // name the real reason instead of sending the reader after a missing
    // version string.
    const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
    throw new Error(`package.json is not readable: ${String(path)} (${code}).`);
  }
  let pkg: { version?: unknown };
  try {
    pkg = JSON.parse(raw) as { version?: unknown };
  } catch {
    throw new Error(`package.json is not valid JSON: ${String(path)}.`);
  }
  if (typeof pkg.version !== "string" || !SEMVER.test(pkg.version)) {
    // Quoted and cut short: the value ends up in a log line and must not be
    // able to forge a second one (K-097 security review).
    const shown = JSON.stringify(pkg.version) ?? "no value";
    throw new Error(`package.json names no semantic version (found: ${shown.length > 40 ? `${shown.slice(0, 40)}…` : shown}).`);
  }
  return pkg.version;
}

/** Read once at load: the file does not change while the service runs. */
export const VERSION = readVersion();
