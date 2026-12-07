// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture

/**
 * The German halves of the loader's three labels.
 *
 * The loader carries no language files by design: it is injected into every page
 * of the client, and importing `web/i18n` would grow the script from about 9 kB
 * to roughly 41 kB gzip for a handful of words. German interface text otherwise
 * lives in `web/i18n/de.json`; this file exists because the loader cannot carry
 * those tables. The English halves and the language switch stay next to their
 * callers, so nothing about the behaviour moves here (K-101d).
 */
export const ADMIN_VIEW_LABEL_DE = "MyRocketSearch – Verwaltung";
export const ADMIN_ENTRY_LABEL_DE = "MyRocketSearch – Verwaltung öffnen";
export const NAV_BUTTON_LABEL_DE = "Nachrichten durchsuchen (Strg+Umschalt+F)";
