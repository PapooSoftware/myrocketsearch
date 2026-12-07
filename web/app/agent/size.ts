// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Size of the agent panel (card K-022): limits and storage in the browser.
 *
 * Pure functions, so that the rules are testable without DOM. The stored
 * value comes from outside and is therefore checked: a broken entry must not make the
 * panel unusable.
 */

/** Key in the browser's storage, one size per browser. */
export const AGENT_HEIGHT_KEY = "rcs:agent:height";

/**
 * Smallest height: three lines of answer text (3 x 20.3 px at 14 px font) plus
 * the inner spacing of the history.
 */
export const AGENT_MIN_HEIGHT = 88;

/**
 * Upper limit of the storage. The page is smaller (the value is clamped at the
 * window when setting); everything above is a foreign or broken entry and
 * is not taken over.
 */
export const AGENT_MAX_HEIGHT = 4000;

export function clampHeight(value: number, min: number, max: number): number {
  const upper = Math.max(min, Math.round(max));
  if (Number.isNaN(value)) return min;
  if (!Number.isFinite(value)) return value > 0 ? upper : min;
  return Math.min(Math.max(Math.round(value), min), upper);
}

export function readHeight(storage: Storage | undefined): number | undefined {
  if (storage === undefined) return undefined;
  let raw: string | null;
  try {
    raw = storage.getItem(AGENT_HEIGHT_KEY);
  } catch {
    return undefined;
  }
  if (raw === null) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < AGENT_MIN_HEIGHT || value > AGENT_MAX_HEIGHT) return undefined;
  return Math.round(value);
}

export function writeHeight(storage: Storage | undefined, value: number): void {
  if (storage === undefined) return;
  try {
    storage.setItem(AGENT_HEIGHT_KEY, String(Math.round(value)));
  } catch {
    // Without storage the size of this session applies in memory.
  }
}
