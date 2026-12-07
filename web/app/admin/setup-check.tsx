// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Status card "Connection to Rocket.Chat" (K-037).
 *
 * Shows the report of the self-check that the service files at start, and
 * runs a new check at the push of a button (POST /api/admin/setup-check).
 * Read-only: no change goes to Rocket.Chat from here — the setup
 * runs via `npm run setup`, so that an accidental click does not overwrite values
 * of a running installation.
 *
 * Own file, because several loops work on `panel.tsx`; there stands only the
 * one line that binds this card.
 */

import { useEffect, useState } from "preact/hooks";
import type { Api, StoredDoctorReport } from "../api.ts";
import { ApiError } from "../api.ts";
import { errorText } from "../i18n.ts";
import type { Translator } from "../i18n.ts";

export function SetupCheck({ api, t }: { api: Api; t: Translator }) {
  const [report, setReport] = useState<StoredDoctorReport | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [running, setRunning] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api
      .adminSetupCheck()
      .then((value) => {
        if (!cancelled) setReport(value);
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError(`${t("setup.loadFailed")} ${adminReason(reason, t)}`);
      });
    return () => {
      cancelled = true;
    };
  }, [api]);

  const run = (): void => {
    setRunning(true);
    setError(undefined);
    api
      .runSetupCheck()
      .then((value) => setReport(value))
      .catch((reason: unknown) => setError(`${t("setup.runFailed")} ${adminReason(reason, t)}`))
      .finally(() => setRunning(false));
  };

  const checks = report?.checks ?? [];
  return (
    <section class="rcs-admin-card" aria-labelledby="rcs-admin-section-anbindung">
      <h3 class="rcs-admin-cardtitle" id="rcs-admin-section-anbindung">
        {t("setup.title")}
      </h3>
      <p class="rcs-admin-intro">{t("setup.intro")}</p>
      <div class="rcs-admin-cardfoot">
        <button type="button" class="rcs-button rcs-button--primary" disabled={running} aria-busy={running ? "true" : "false"} onClick={run}>
          {running ? t("setup.running") : t("setup.rerun")}
        </button>
      </div>
      {error !== undefined ? (
        <p class="rcs-notice rcs-notice--error" role="status">
          {error}
        </p>
      ) : null}
      {checks.length === 0 ? (
        <p class="rcs-meta">{t("setup.notChecked")}</p>
      ) : (
        <ul class="rcs-setup-list" aria-label={t("setup.title")}>
          {checks.map((check) => (
            <li
              key={check.id}
              class="rcs-setup-item"
              data-state={check.ok ? (check.warn === true ? "warn" : "ok") : "bad"}
            >
              <span class="rcs-setup-state">
                {check.ok ? (check.warn === true ? t("setup.warn") : t("setup.ok")) : t("setup.bad")}
              </span>
              <strong class="rcs-setup-title">{check.title}</strong>
              <span class="rcs-setup-hint">{check.hint}</span>
            </li>
          ))}
        </ul>
      )}
      <p class="rcs-meta">{t("setup.help")}</p>
    </section>
  );
}

/** The sentence for the error: the code of the service, otherwise the network. */
function adminReason(reason: unknown, t: Translator): string {
  if (reason instanceof ApiError) {
    // What is read is the sentence that the interface has for the code (K-101a); the
    // English wording stays for curl and the tests.
    return errorText(reason, t);
  }
  return reason instanceof Error ? reason.message : t("app.error");
}
