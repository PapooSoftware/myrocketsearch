// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The administration (plan section 9, task 6.1).
 *
 * One card per section of the schema. Each card stores only its own
 * changed values and reports the result on the spot; thus an
 * open change in another card stays untouched. Values set via environment
 * variable are locked and marked as such, secrets
 * are never shown.
 *
 * The agent card carries the provider profiles (create, change, test, set as
 * default, delete), the operations card status, rebuild and the
 * reference to the metrics.
 */

import { useEffect, useMemo, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import {
  ApiError,
  type AdminStatus,
  type Api,
  type ProviderProfile,
  type SettingsItem,
  type SettingsResponse,
} from "../api.ts";
import { errorText, optionLabel, settingDescription, type Translator } from "../i18n.ts";
import { SetupCheck } from "./setup-check.tsx";
import { formatDate } from "../state.ts";
import {
  EMPTY_PROVIDER_FORM,
  changedInCard,
  groupSettings,
  infraRows,
  listChoices,
  productItems,
  toggleListValue,
  providerFormValid,
  providerPayload,
  providerToForm,
  reindexView,
  shouldPollBuild,
  shouldPollReindex,
  type InfraRow,
  type ProviderForm,
} from "./model.ts";

/** Message in the administration area: the sentence for the code of the service (K-101a). */
function adminMessage(reason: unknown, t: Translator): string {
  if (!(reason instanceof ApiError)) return t("admin.unreachable");
  if (reason.status === 0) return t("admin.unreachable");
  return errorText(reason, t);
}

/** Sections of the schema in the language of the interface; the service sends the identifier. */
function sectionTitle(section: string, t: Translator): string {
  const key = `admin.section.${section}`;
  const text = t(key);
  return text === key ? section : text;
}

/** Error texts of the provider form; the keys come from `model.ts`. */
function fieldErrorText(code: string, t: Translator): string {
  switch (code) {
    case "admin.err.providerId":
      return t("admin.err.providerId");
    case "admin.err.providerName":
      return t("admin.err.providerName");
    case "admin.err.providerModel":
      return t("admin.err.providerModel");
    case "admin.err.providerExists":
      return t("admin.err.providerExists");
    case "admin.err.providerBaseUrl":
      return t("admin.err.providerBaseUrl");
    case "admin.err.providerBaseUrlCredentials":
      return t("admin.err.providerBaseUrlCredentials");
    case "admin.err.providerTimeout":
      return t("admin.err.providerTimeout");
    case "admin.err.providerContextWindow":
      return t("admin.err.providerContextWindow");
    case "admin.err.providerMaxTokens":
      return t("admin.err.providerMaxTokens");
    case "admin.err.providerTemperature":
      return t("admin.err.providerTemperature");
    default:
      return code;
  }
}

export function AdminPanel({
  api,
  t,
  basePath,
  language,
}: {
  api: Api;
  t: Translator;
  basePath: string;
  language: string;
}) {
  const [settings, setSettings] = useState<SettingsResponse | undefined>();
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [error, setError] = useState<"notAdmin" | "error" | undefined>();
  const [status, setStatus] = useState<AdminStatus | undefined>();
  /** Errors of the operating state: 403 stays silent, everything else names itself. */
  const [statusError, setStatusError] = useState<string | undefined>();
  /** 403 on loading: then neither an error message nor "running" stands there. */
  const [statusForbidden, setStatusForbidden] = useState(false);
  /** Sections that are currently saving (more than one at a time is possible). */
  const [saving, setSaving] = useState<string[]>([]);
  const [messages, setMessages] = useState<Record<string, { text: string; isError: boolean }>>({});
  /** Message of the rebuild, separate from the save message of the card. */
  const [reindexMessage, setReindexMessage] = useState<{ text: string; isError: boolean } | undefined>();
  /** Rebuild is running: then the card fetches the progress at short intervals. */
  const [poll, setPoll] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api
      .adminSettings()
      .then((value) => {
        if (cancelled) return;
        setSettings(value);
        setDraft(Object.fromEntries(value.items.map((item) => [item.key, item.value])));
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        setError(reason instanceof ApiError && reason.status === 403 ? "notAdmin" : "error");
      });
    return () => {
      cancelled = true;
    };
  }, [api]);

  const refreshStatus = async (): Promise<void> => {
    try {
      const value = await api.adminStatus();
      setStatus(value);
      setStatusError(undefined);
      // A run that this view did not start (reload, second tab)
      // must still keep the progress moving.
      if (shouldPollReindex(value.reindex) || shouldPollBuild(value.build)) setPoll(true);
    } catch (reason: unknown) {
      // A missing role is not an error of the view (403 stays silent).
      if (reason instanceof ApiError && reason.status === 403) {
        setStatusForbidden(true);
        return;
      }
      setStatusError(t("admin.statusLoadFailed"));
    }
  };

  useEffect(() => {
    void refreshStatus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);

  // Only during a rebuild: fetch the progress at short intervals. The
  // status counts documents in two databases; constant polling would be load
  // without information.
  useEffect(() => {
    if (!poll) return;
    let stopped = false;
    const tick = async (): Promise<void> => {
      try {
        const value = await api.adminStatus();
        if (stopped) return;
        setStatus(value);
        if (value.reindex?.running !== true && !shouldPollBuild(value.build)) setPoll(false);
      } catch {
        // Again on the next tick.
      }
    };
    const timer = setInterval(() => void tick(), 3_000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [poll, api]);

  const setCardMessage = (section: string, text: string, isError = false): void =>
    setMessages((current) => ({ ...current, [section]: { text, isError } }));

  const saveCard = (section: string, items: SettingsItem[]): void => {
    const values = changedInCard(items, draft);
    if (Object.keys(values).length === 0) {
      setCardMessage(section, t("admin.noChanges"));
      return;
    }
    setSaving((current) => (current.includes(section) ? current : [...current, section]));
    api
      .adminSave(values)
      .then((value) => {
        setSettings(value);
        // The whole card is updated, not only what was sent: a field
        // that deliberately did not go along (empty secret, emptied number) thus shows
        // the stored value again instead of an empty field. Open
        // changes of other cards stay untouched.
        setDraft((current) => {
          const next = { ...current };
          for (const entry of items) {
            const saved = value.items.find((saved) => saved.key === entry.key);
            if (saved) next[entry.key] = saved.value;
          }
          return next;
        });
        setCardMessage(section, t("admin.saved"));
      })
      .catch((reason: unknown) => setCardMessage(section, adminMessage(reason, t), true))
      .finally(() => setSaving((current) => current.filter((entry) => entry !== section)));
  };

  const startReindex = (): void => {
    setReindexMessage({ text: t("admin.reindexStarted"), isError: false });
    api
      .adminReindex()
      .then(() => {
        setPoll(true);
        void refreshStatus();
      })
      .catch((reason: unknown) => setReindexMessage({ text: adminMessage(reason, t), isError: true }));
  };

  const groups = useMemo(() => {
    // The infrastructure connection is not a product setting (K-029):
    // it stands as its own table below the cards and has no form.
    const grouped = groupSettings(productItems(settings?.items ?? []), settings?.sections ?? []);
    // Status and rebuild must not disappear when currently no
    // setting is assigned to the operations section.
    if (!grouped.some((group) => group.section === "operations")) {
      grouped.push({ section: "operations", items: [] });
    }
    // For the same reason the agent card must stay: it carries the
    // provider profiles, not only the agent.* settings. It belongs before
    // operations, as in the order of the plan.
    if (!grouped.some((group) => group.section === "agent")) {
      const operationsAt = grouped.findIndex((group) => group.section === "operations");
      grouped.splice(operationsAt >= 0 ? operationsAt : grouped.length, 0, { section: "agent", items: [] });
    }
    return grouped;
  }, [settings]);

  if (error === "notAdmin") {
    return <p class="rcs-notice rcs-notice--error">{t("admin.notAdmin")}</p>;
  }
  if (error === "error") {
    return <p class="rcs-notice rcs-notice--error">{t("app.error")}</p>;
  }
  if (settings === undefined) {
    return <p class="rcs-meta">{t("app.loading")}</p>;
  }

  return (
    <div class="rcs-admin">
      <h2 class="rcs-admin-group" id="rcs-admin-settings">
        {t("admin.settings")}
      </h2>
      <p class="rcs-admin-intro">{t("admin.settingsIntro")}</p>
      {groups.map((group) => {
        const titleId = `rcs-admin-section-${group.section.toLowerCase()}`;
        const cardMessage = messages[group.section];
        if (group.section === "operations") {
          return (
            <SettingsCard
              key={group.section}
              titleId={titleId}
              heading={sectionTitle(group.section, t)}
              items={group.items}
              draft={draft}
              onChange={(key, value) => setDraft((current) => ({ ...current, [key]: value }))}
              onSave={() => saveCard(group.section, group.items)}
              saving={saving.includes(group.section)}
              message={cardMessage}
              t={t}
              language={language}
              before={
                <OperationsSummary
                  status={status}
                  error={statusError}
                  forbidden={statusForbidden}
                  onRefresh={() => void refreshStatus()}
                  t={t}
                  language={language}
                />
              }
              after={
                <>
                  <Reindex status={status} t={t} onStart={startReindex} message={reindexMessage} />
                  <p class="rcs-meta">{t("admin.metricsHint", { path: `${basePath}/metrics` })}</p>
                </>
              }
            />
          );
        }
        return (
          <SettingsCard
            key={group.section}
            titleId={titleId}
            heading={sectionTitle(group.section, t)}
            items={group.items}
            draft={draft}
            onChange={(key, value) => setDraft((current) => ({ ...current, [key]: value }))}
            onSave={() => saveCard(group.section, group.items)}
            saving={saving.includes(group.section)}
            message={cardMessage}
            t={t}
            language={language}
            after={group.section === "agent" ? <AgentProviders api={api} t={t} language={language} /> : undefined}
          />
        );
      })}
      {/* Own card, read-only (K-029): what binds the service to the infrastructure
          is set via Compose, not here. */}
      <InfraCard rows={infraRows(settings.items)} t={t} />
      {/* Own card, own file (K-037): connection to Rocket.Chat. */}
      <SetupCheck api={api} t={t} />
    </div>
  );
}

/** A card: heading, optional prefix blocks, form rows, save, suffix blocks. */
export function SettingsCard({
  heading,
  titleId,
  items,
  draft,
  onChange,
  onSave,
  saving,
  message,
  t,
  language,
  before,
  after,
}: {
  heading: string;
  titleId: string;
  items: SettingsItem[];
  draft: Record<string, string>;
  onChange: (key: string, value: string) => void;
  onSave: () => void;
  saving: boolean;
  message?: { text: string; isError: boolean };
  t: Translator;
  language: string;
  before?: ComponentChildren;
  after?: ComponentChildren;
}) {
  const single = items.filter((item) => item.multiline !== true);
  const wide = items.filter((item) => item.multiline === true);
  return (
    <section class="rcs-admin-card" aria-labelledby={titleId}>
      <h3 class="rcs-admin-cardtitle" id={titleId}>
        {heading}
      </h3>
      {before}
      <div class="rcs-admin-grid">
        {/* Multi-line fields stand behind the single-line ones (K-034): in the grid
            they occupy their own full row, and the visual order stays
            the order of the keyboard. */}
        {single.map((item) => (
          <SettingField
            key={item.key}
            item={item}
            value={draft[item.key] ?? item.value}
            t={t}
            language={language}
            onChange={(value) => onChange(item.key, value)}
          />
        ))}
        {wide.map((item) => (
          <SettingField
            key={item.key}
            item={item}
            value={draft[item.key] ?? item.value}
            t={t}
            language={language}
            onChange={(value) => onChange(item.key, value)}
          />
        ))}
      </div>
      <div class="rcs-admin-cardfoot">
        {items.length > 0 ? (
          <button
            type="button"
            class="rcs-button rcs-button--primary"
            disabled={saving}
            aria-busy={saving ? "true" : "false"}
            onClick={onSave}
          >
            {saving ? t("admin.saving") : t("admin.save")}
          </button>
        ) : null}
        {message ? (
          <span class={message.isError ? "rcs-admin-msg rcs-admin-msg--error" : "rcs-admin-msg"} role="status" aria-live="polite">
            {message.text}
          </span>
        ) : null}
      </div>
      {after}
    </section>
  );
}

/** The origin of a value as a word of the interface (K-029). */
function sourceText(source: InfraRow["source"], t: Translator): string {
  switch (source) {
    case "env":
      return t("admin.infra.origin.env");
    case "store":
      return t("admin.infra.origin.store");
    default:
      return t("admin.infra.origin.default");
  }
}

/**
 * The infrastructure connection as a table (K-029).
 *
 * Read-only: these values connect the service with MongoDB, OpenSearch and
 * Rocket.Chat or define how it runs itself. A form would pretend that here
 * something were to be changed; the table instead says what applies and where it
 * comes from. A secret appears only as a mask.
 */
function InfraCard({ rows, t }: { rows: InfraRow[]; t: Translator }) {
  const titleId = "rcs-admin-section-anbindung";
  return (
    <section class="rcs-admin-card" aria-labelledby={titleId}>
      <h3 class="rcs-admin-cardtitle" id={titleId}>
        {t("admin.infra.title")}
      </h3>
      <p class="rcs-admin-intro">{t("admin.infra.intro")}</p>
      <table class="rcs-admin-infra">
        <thead>
          <tr>
            <th scope="col">{t("admin.infra.key")}</th>
            <th scope="col">{t("admin.infra.value")}</th>
            <th scope="col">{t("admin.infra.origin")}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr data-infra-key={row.key}>
              <th scope="row">{row.key}</th>
              <td class={row.masked ? "rcs-admin-infravalue rcs-admin-infravalue--masked" : "rcs-admin-infravalue"}>
                {row.masked
                  ? t("admin.infra.masked")
                  : row.value.length > 0
                    ? row.value
                    : t("admin.infra.empty")}
              </td>
              <td>
                {sourceText(row.source, t)}
                {row.source === "env" ? ` (${row.env})` : ""}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p class="rcs-meta">{t("admin.infra.restart")}</p>
    </section>
  );
}

function SettingField({
  item,
  value,
  t,
  language,
  onChange,
}: {
  item: SettingsItem;
  value: string;
  t: Translator;
  language: string;
  onChange: (value: string) => void;
}) {
  const id = `rcs-setting-${item.key.replace(/\./g, "-")}`;
  const descId = `${id}-desc`;
  const lockedId = `${id}-locked`;
  const disabled = item.locked;
  const describedBy = item.locked ? `${descId} ${lockedId}` : descId;
  const choices = item.kind === "list" && item.options ? listChoices(value, item.options) : undefined;
  // The last set checkbox stays: an empty enumeration is
  // invalid, and a value outside the schema can still be deselected.
  const checkedCount = (choices ?? []).filter((choice) => choice.checked).length;
  let control: ComponentChildren;
  if (item.kind === "boolean") {
    control = (
      <span class="rcs-admin-switch">
        <input
          id={id}
          type="checkbox"
          checked={value === "true"}
          disabled={disabled}
          aria-describedby={describedBy}
          onChange={(event) => onChange((event.currentTarget as HTMLInputElement).checked ? "true" : "false")}
        />
        <span class="rcs-admin-switchtext">{value === "true" ? t("admin.on") : t("admin.off")}</span>
      </span>
    );
  } else if (choices !== undefined) {
    // Enumeration as a choice (K-026): what is stored remains the comma text, the
    // display names a word for each short code.
    control = (
      <span class="rcs-admin-choices" role="group" aria-label={item.key}>
        {choices.map((choice) => (
          <span class="rcs-admin-choice" key={choice.value}>
            <input
              id={`${id}-${choice.value}`}
              type="checkbox"
              data-list-value={choice.value}
              checked={choice.checked}
              disabled={disabled || (choice.checked && choice.unknown !== true && checkedCount === 1)}
              aria-describedby={describedBy}
              onChange={(event) =>
                onChange(toggleListValue(value, choice.value, (event.currentTarget as HTMLInputElement).checked))
              }
            />
            <label class="rcs-admin-choicelabel" for={`${id}-${choice.value}`}>
              {choice.unknown === true ? t("admin.listUnknown", { value: choice.value }) : optionLabel(item.key, choice.value, t)}
            </label>
          </span>
        ))}
      </span>
    );
  } else if (item.options) {
    control = (
      <select
        id={id}
        class="rcs-select"
        value={value}
        disabled={disabled}
        aria-describedby={describedBy}
        onChange={(event) => onChange((event.currentTarget as HTMLSelectElement).value)}
      >
        {item.options.map((option) => (
          <option value={option.value} key={option.value}>
            {optionLabel(item.key, option.value, t)}
          </option>
        ))}
      </select>
    );
  } else if (item.kind === "secret") {
    control = (
      <input
        id={id}
        class="rcs-input"
        type="password"
        autocomplete="new-password"
        value={value}
        disabled={disabled}
        aria-describedby={describedBy}
        placeholder={item.secretSet ? t("admin.secretSet") : ""}
        onInput={(event) => onChange((event.currentTarget as HTMLInputElement).value)}
      />
    );
  } else if (item.kind === "number" || item.kind === "decimal") {
    control = (
      <input
        id={id}
        class="rcs-input"
        type="number"
        step={item.kind === "decimal" ? "0.01" : "1"}
        value={value}
        disabled={disabled}
        aria-describedby={describedBy}
        onInput={(event) => onChange((event.currentTarget as HTMLInputElement).value)}
      />
    );
  } else if (item.multiline === true) {
    // Multi-line text (K-034): eight rows, resizable in height. The
    // line break is content, not formatting.
    control = (
      <textarea
        id={id}
        class="rcs-input rcs-textarea"
        rows={8}
        value={value}
        disabled={disabled}
        aria-describedby={describedBy}
        onInput={(event) => onChange((event.currentTarget as HTMLTextAreaElement).value)}
      />
    );
  } else {
    control = (
      <input
        id={id}
        class="rcs-input"
        value={value}
        disabled={disabled}
        aria-describedby={describedBy}
        onInput={(event) => onChange((event.currentTarget as HTMLInputElement).value)}
      />
    );
  }
  const parts = settingDescription(item.key, t);
  const freeList = item.kind === "list" && item.options === undefined;
  return (
    <div class={`rcs-admin-item${item.multiline === true ? " rcs-admin-item--wide" : ""}`} data-key={item.key}>
      <div class="rcs-admin-itemhead">
        {choices !== undefined ? (
          <span class="rcs-admin-itemname">{item.key}</span>
        ) : (
          <label class="rcs-admin-itemname" for={id}>
            {item.key}
          </label>
        )}
        {item.kind === "secret" && item.secretSet ? <span class="rcs-badge">{t("admin.secretSet")}</span> : null}
      </div>
      {control}
      <div class="rcs-admin-desc" id={descId}>
        {parts.map((part, index) =>
          part.label === "" ? (
            <p class="rcs-admin-descpart">{part.text}</p>
          ) : (
            <p class="rcs-admin-descpart" data-desc-part={part.label} key={part.label}>
              <span class="rcs-admin-desclabel">{part.label}</span> {part.text}
            </p>
          ),
        )}
        {freeList ? <p class="rcs-admin-descpart">{t("admin.listHint")}</p> : null}
      </div>
      {item.locked ? (
        <p class="rcs-admin-locked" id={lockedId}>
          {t("admin.locked")} ({item.env})
        </p>
      ) : null}
    </div>
  );
}

function OperationsSummary({
  status,
  error,
  forbidden,
  onRefresh,
  t,
  language,
}: {
  status: AdminStatus | undefined;
  error?: string;
  forbidden?: boolean;
  onRefresh: () => void;
  t: Translator;
  language: string;
}) {
  const show = (iso: string | null | undefined): string => (iso ? formatDate(iso, language) : t("admin.never"));
  return (
    <div class="rcs-admin-ops">
      {/* The error stands there even when a table from an earlier fetch is
          still there: otherwise a failed reload would stay invisible. */}
      {error !== undefined ? (
        <div class="rcs-admin-msg rcs-admin-msg--error" role="alert">
          {error}{" "}
          <button type="button" class="rcs-link" onClick={onRefresh}>
            {t("admin.retry")}
          </button>
        </div>
      ) : null}
      {status ? (
        <dl class="rcs-admin-status">
          <div>
            <dt>{t("admin.statusAlias")}</dt>
            <dd>
              {status.alias} → {status.index ?? "–"}
            </dd>
          </div>
          <div>
            <dt>{t("admin.statusDocuments")}</dt>
            <dd>
              {status.documents} / {status.mongo.expectedDocuments}
            </dd>
          </div>
          <div>
            <dt>{t("admin.statusLanguage")}</dt>
            <dd>
              {status.language.built ?? "–"} / {status.language.configured}
            </dd>
          </div>
          <div>
            <dt>{t("admin.backlog")}</dt>
            <dd>{status.stream.backlog}</dd>
          </div>
          <div>
            <dt>{t("admin.statusLastEvent")}</dt>
            <dd>{show(status.stream.lastEventAt)}</dd>
          </div>
          <div>
            <dt>{t("admin.statusReconcile")}</dt>
            <dd>{show(status.lastReconcile.at)}</dd>
          </div>
          <div>
            <dt>{t("admin.statusAnchor")}</dt>
            <dd>
              {status.client === null
                ? t("admin.anchorMissing")
                : status.client.anchorFound
                  ? t("admin.anchorFound")
                  : t("admin.anchorMissing")}
            </dd>
          </div>
          <div>
            <dt>{t("admin.statusVersion")}</dt>
            <dd>{status.version ?? "–"}</dd>
          </div>
        </dl>
      ) : forbidden === true ? null : error === undefined ? (
        <p class="rcs-meta">{t("app.loading")}</p>
      ) : null}
      <button type="button" class="rcs-button" onClick={onRefresh}>
        {t("admin.statusRefresh")}
      </button>
    </div>
  );
}

function Reindex({
  status,
  t,
  onStart,
  message,
}: {
  status: AdminStatus | undefined;
  t: Translator;
  onStart: () => void;
  message?: { text: string; isError: boolean };
}) {
  const view = reindexView(status?.reindex ?? null);
  // The first build (K-100) belongs here: it fills the same index, only
  // triggered by the indexer instead of by this button.
  const build = status?.build ?? null;
  const buildPercent =
    build !== null && build.total > 0 ? Math.min(100, Math.max(0, Math.round((build.indexed / build.total) * 100))) : 0;
  // The full wording names internals; on the page only the first
  // line stands, the rest belongs in the browser log.
  useEffect(() => {
    if (view.fullError !== undefined) console.warn("rcs reindex:", view.fullError);
  }, [view.fullError]);
  return (
    <div class="rcs-admin-reindex">
      <div class="rcs-admin-cardfoot">
        <button
          type="button"
          class="rcs-button"
          disabled={view.state === "running"}
          onClick={onStart}
        >
          {t("admin.reindex")}
        </button>
        {message ? (
          <span
            class={message.isError ? "rcs-admin-msg rcs-admin-msg--error" : "rcs-admin-msg"}
            role="status"
            aria-live="polite"
          >
            {message.text}
          </span>
        ) : null}
      </div>
      {build !== null ? (
        <div class="rcs-admin-progresswrap" role="status" aria-live="polite">
          <p class="rcs-admin-msg">
            {t("admin.buildRunning", { indexed: build.indexed, total: build.total })}
            {build.index ? ` · ${build.index}` : ""}
          </p>
          <progress class="rcs-admin-progress" value={buildPercent} max={100} aria-label={t("admin.buildProgress")}>
            {buildPercent}%
          </progress>
        </div>
      ) : null}
      {view.state === "running" ? (
        <div class="rcs-admin-progresswrap" role="status" aria-live="polite">
          <p class="rcs-admin-msg">
            {t("admin.reindexRunning", { indexed: view.indexed, total: view.total })}
            {view.index ? ` · ${view.index}` : ""}
          </p>
          <progress class="rcs-admin-progress" value={view.percent} max={100} aria-label={t("admin.reindexProgress")}>
            {view.percent}%
          </progress>
        </div>
      ) : null}
      {view.state === "done" ? (
        <p class="rcs-admin-msg" role="status">
          {t("admin.reindexDone", { indexed: view.indexed, index: view.index ?? "–" })}
        </p>
      ) : null}
      {view.state === "error" ? (
        <p class="rcs-admin-msg rcs-admin-msg--error" role="alert">
          {t("admin.reindexError", { error: view.error ?? "" })}
        </p>
      ) : null}
    </div>
  );
}

/** Provider profiles of the agent: list, test, default, change, delete. */
function AgentProviders({ api, t, language }: { api: Api; t: Translator; language: string }) {
  const [providers, setProviders] = useState<ProviderProfile[]>([]);
  const [form, setForm] = useState<ProviderForm | undefined>();
  const [editing, setEditing] = useState<string | undefined>();
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | undefined>();
  const [message, setMessage] = useState<{ text: string; isError: boolean } | undefined>();
  const [results, setResults] = useState<Record<string, { ok: boolean; text: string; isError: boolean }>>({});
  const [confirming, setConfirming] = useState<string | undefined>();
  /** Confirm prompt before removing the key (separate path, K-012). */
  const [keyConfirm, setKeyConfirm] = useState(false);
  /** Error on loading the list: 403 stays silent, everything else names itself. */
  const [listError, setListError] = useState<string | undefined>();
  /** 403 on loading: then "no profile" does not stand there either. */
  const [listForbidden, setListForbidden] = useState(false);

  const refresh = async (): Promise<void> => {
    try {
      const value = await api.providers();
      setProviders(value.providers);
      setListError(undefined);
      setListForbidden(false);
    } catch (reason: unknown) {
      // A missing role is not an error of the view: whoever is not allowed does not
      // see the card at all. Everything else names itself with "Try again".
      if (reason instanceof ApiError && reason.status === 403) {
        setListForbidden(true);
        return;
      }
      setListError(t("admin.providerLoadFailed"));
    }
  };

  useEffect(() => {
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);

  const setFormField = (field: keyof ProviderForm, value: string | boolean): void => {
    if (form === undefined) return;
    setForm({ ...form, [field]: value } as ProviderForm);
  };

  const save = (clearApiKey = false): void => {
    if (form === undefined) return;
    // A POST to a taken ID is a merge in the service and
    // replaces name, address, model and external — without a confirm prompt. Therefore reject
    // here beforehand.
    if (editing === undefined && providers.some((entry) => entry.id === form.id.trim())) {
      setErrors({ id: "admin.err.providerExists" });
      return;
    }
    const check = providerFormValid(form, { editing: editing !== undefined });
    setErrors(check.errors);
    if (!check.ok) return;
    setBusy("save");
    // The loaded profile decides what "emptied" means: only a field that
    // previously had a value is reset as null.
    const original = editing === undefined ? undefined : providers.find((entry) => entry.id === editing);
    const payload = providerPayload(form, original, { clearApiKey });
    const request = editing === undefined ? api.saveProvider(payload) : api.updateProvider(editing, payload);
    request
      .then(() => {
        setForm(undefined);
        setEditing(undefined);
        setKeyConfirm(false);
        setMessage({ text: clearApiKey ? t("admin.providerKeyRemoved") : t("admin.saved"), isError: false });
        void refresh();
      })
      .catch((reason: unknown) => setMessage({ text: adminMessage(reason, t), isError: true }))
      .finally(() => setBusy(undefined));
  };

  const test = (provider: ProviderProfile): void => {
    setBusy(`test:${provider.id}`);
    setResults((current) => ({ ...current, [provider.id]: { ok: true, text: t("admin.providerTesting"), isError: false } }));
    api
      .testProvider(provider.id)
      .then((value) => {
        const ms = value.latencyMs ?? 0;
        const text = value.ok
          ? value.supportsTools
            ? t("admin.providerTestOkTools", { ms })
            : t("admin.providerTestOk", { ms })
          : t("admin.providerTestFailed", { error: value.error ?? "" });
        setResults((current) => ({ ...current, [provider.id]: { ok: value.ok, text, isError: !value.ok } }));
      })
      .catch((reason: unknown) =>
        setResults((current) => ({
          ...current,
          [provider.id]: { ok: false, text: adminMessage(reason, t), isError: true },
        })),
      )
      .finally(() => setBusy(undefined));
  };

  const remove = (provider: ProviderProfile): void => {
    setBusy(`delete:${provider.id}`);
    api
      .deleteProvider(provider.id)
      .then(() => {
        setConfirming(undefined);
        // A profile newly created later with the same ID would otherwise inherit the
        // old test result.
        setResults((current) => {
          const next = { ...current };
          delete next[provider.id];
          return next;
        });
        setMessage({ text: t("admin.providerDeleted"), isError: false });
        void refresh();
      })
      .catch((reason: unknown) => setMessage({ text: adminMessage(reason, t), isError: true }))
      .finally(() => setBusy(undefined));
  };

  return (
    <div class="rcs-admin-providers">
      <h4 class="rcs-admin-cardtitle">{t("admin.providers")}</h4>
      {message ? (
        <p class={message.isError ? "rcs-admin-msg rcs-admin-msg--error" : "rcs-admin-msg"} role="status" aria-live="polite">
          {message.text}
        </p>
      ) : null}
      {listError !== undefined ? (
        <div class="rcs-admin-msg rcs-admin-msg--error" role="alert">
          {listError}{" "}
          <button type="button" class="rcs-link" onClick={() => void refresh()}>
            {t("admin.retry")}
          </button>
        </div>
      ) : listForbidden === true ? null : providers.length === 0 ? (
        <p class="rcs-meta">{t("admin.providerEmpty")}</p>
      ) : null}
      <ul class="rcs-admin-providerlist">
        {providers.map((provider) => {
          const result = results[provider.id];
          return (
            <li class="rcs-admin-provider" key={provider.id}>
              <div class="rcs-admin-itemhead">
                <strong>{provider.name}</strong>
                <span class="rcs-muted">{provider.id}</span>
                {provider.isDefault ? <span class="rcs-badge">{t("admin.defaultBadge")}</span> : null}
                {provider.external ? <span class="rcs-badge">{t("admin.externalBadge")}</span> : null}
                {provider.apiKeySet ? <span class="rcs-badge">{t("admin.secretSet")}</span> : null}
              </div>
              <p class="rcs-admin-desc">
                {[
                  provider.baseUrl,
                  provider.model,
                  provider.contextWindow ? `${provider.contextWindow} Token` : undefined,
                  provider.timeoutMs ? `${provider.timeoutMs} ms` : undefined,
                ]
                  .filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
                  .join(" · ")}
              </p>
              {provider.extraHeaders !== undefined && Object.keys(provider.extraHeaders).length > 0 ? (
                // Only the names: the values of sensitive headers are masked and
                // overwrite the key on the call — that must be visible.
                <p class="rcs-admin-desc">
                  {t("admin.providerHeaders", { names: Object.keys(provider.extraHeaders).join(", ") })}
                </p>
              ) : null}
              <div class="rcs-admin-provideractions">
                <button
                  type="button"
                  class="rcs-link"
                  onClick={() =>
                    api
                      .defaultProvider(provider.id)
                      .then(() => void refresh())
                      .catch((reason: unknown) => setMessage({ text: adminMessage(reason, t), isError: true }))
                  }
                >
                  {t("admin.providerDefault")}
                </button>
                <button type="button" class="rcs-link" disabled={busy === `test:${provider.id}`} onClick={() => test(provider)}>
                  {t("admin.providerTest")}
                </button>
                <button
                  type="button"
                  class="rcs-link"
                  onClick={() => {
                    setEditing(provider.id);
                    setForm(providerToForm(provider));
                    setErrors({});
                    setKeyConfirm(false);
                  }}
                >
                  {t("admin.providerEdit")}
                </button>
                {confirming === provider.id ? (
                  <>
                    <span class="rcs-admin-msg">{t("admin.providerDeleteConfirm")}</span>
                    <button
                      type="button"
                      class="rcs-link rcs-link--danger"
                      disabled={busy === `delete:${provider.id}`}
                      onClick={() => remove(provider)}
                    >
                      {t("admin.providerDelete")}
                    </button>
                    <button type="button" class="rcs-link" onClick={() => setConfirming(undefined)}>
                      {t("admin.providerCancel")}
                    </button>
                  </>
                ) : (
                  <button type="button" class="rcs-link" onClick={() => setConfirming(provider.id)}>
                    {t("admin.providerDelete")}
                  </button>
                )}
              </div>
              {result ? (
                <p class={result.isError ? "rcs-admin-msg rcs-admin-msg--error" : "rcs-admin-msg"} role="status" aria-live="polite">
                  {result.text}
                </p>
              ) : null}
            </li>
          );
        })}
      </ul>

      {form === undefined ? (
        <button
          type="button"
          class="rcs-button"
          onClick={() => {
            setEditing(undefined);
            setForm({ ...EMPTY_PROVIDER_FORM });
            setErrors({});
            setKeyConfirm(false);
          }}
        >
          {t("admin.providerNew")}
        </button>
      ) : (
        <div class="rcs-admin-providerform">
          <h4 class="rcs-admin-cardtitle">{editing === undefined ? t("admin.providerNew") : t("admin.providerEditTitle")}</h4>
          <p class="rcs-admin-desc">{t("admin.providerThinkingHint")}</p>
          <p class="rcs-admin-desc">{t("admin.providerTrustHint")}</p>
          <div class="rcs-admin-grid">
            <div class="rcs-admin-item">
              <label class="rcs-admin-itemname" for="rcs-provider-id">
                {t("admin.providerId")}
              </label>
              <input
                id="rcs-provider-id"
                class="rcs-input"
                maxLength={64}
                value={form.id}
                disabled={editing !== undefined}
                onInput={(event) => setFormField("id", (event.currentTarget as HTMLInputElement).value)}
              />
              {errors.id ? <p class="rcs-admin-msg rcs-admin-msg--error">{fieldErrorText(errors.id, t)}</p> : null}
            </div>
            <div class="rcs-admin-item">
              <label class="rcs-admin-itemname" for="rcs-provider-name">
                {t("admin.providerName")}
              </label>
              <input
                id="rcs-provider-name"
                class="rcs-input"
                maxLength={200}
                value={form.name}
                onInput={(event) => setFormField("name", (event.currentTarget as HTMLInputElement).value)}
              />
              {errors.name ? <p class="rcs-admin-msg rcs-admin-msg--error">{fieldErrorText(errors.name, t)}</p> : null}
            </div>
            <div class="rcs-admin-item">
              <label class="rcs-admin-itemname" for="rcs-provider-url">
                {t("admin.providerBaseUrl")}
              </label>
              <input
                id="rcs-provider-url"
                class="rcs-input"
                maxLength={500}
                value={form.baseUrl}
                onInput={(event) => setFormField("baseUrl", (event.currentTarget as HTMLInputElement).value)}
              />
              {errors.baseUrl ? <p class="rcs-admin-msg rcs-admin-msg--error">{fieldErrorText(errors.baseUrl, t)}</p> : null}
            </div>
            <div class="rcs-admin-item">
              <label class="rcs-admin-itemname" for="rcs-provider-model">
                {t("admin.providerModel")}
              </label>
              <input
                id="rcs-provider-model"
                class="rcs-input"
                value={form.model}
                onInput={(event) => setFormField("model", (event.currentTarget as HTMLInputElement).value)}
              />
              {errors.model ? <p class="rcs-admin-msg rcs-admin-msg--error">{fieldErrorText(errors.model, t)}</p> : null}
            </div>
            <div class="rcs-admin-item">
              <label class="rcs-admin-itemname" for="rcs-provider-key">
                {t("admin.providerKey")}
              </label>
              <input
                id="rcs-provider-key"
                class="rcs-input"
                type="password"
                autocomplete="new-password"
                value={form.apiKey}
                onInput={(event) => setFormField("apiKey", (event.currentTarget as HTMLInputElement).value)}
              />
              {editing !== undefined && providers.find((entry) => entry.id === editing)?.apiKeySet === true ? (
                // An empty field means "not changed" (K-010). So that a
                // deposited key can still be removed, there is this
                // separate path with a confirm prompt (K-012).
                <div class="rcs-admin-cardfoot">
                  {keyConfirm ? (
                    <>
                      <span class="rcs-admin-msg">{t("admin.providerKeyRemoveConfirm")}</span>
                      <button
                        type="button"
                        class="rcs-link rcs-link--danger"
                        disabled={busy === "save"}
                        onClick={() => save(true)}
                      >
                        {t("admin.providerKeyRemove")}
                      </button>
                      <button type="button" class="rcs-link" onClick={() => setKeyConfirm(false)}>
                        {t("admin.providerCancel")}
                      </button>
                    </>
                  ) : (
                    <button type="button" class="rcs-link" onClick={() => setKeyConfirm(true)}>
                      {t("admin.providerKeyRemove")}
                    </button>
                  )}
                </div>
              ) : null}
            </div>
            <div class="rcs-admin-item">
              <label class="rcs-admin-itemname" for="rcs-provider-contextwindow">
                {t("admin.providerContextWindow")}
              </label>
              <input
                id="rcs-provider-contextwindow"
                class="rcs-input"
                type="number"
                value={form.contextWindow}
                onInput={(event) => setFormField("contextWindow", (event.currentTarget as HTMLInputElement).value)}
              />
              {errors.contextWindow ? (
                <p class="rcs-admin-msg rcs-admin-msg--error">{fieldErrorText(errors.contextWindow, t)}</p>
              ) : null}
              <p class="rcs-admin-desc">{t("admin.providerContextWindowHint")}</p>
            </div>
            <div class="rcs-admin-item">
              <label class="rcs-admin-itemname" for="rcs-provider-timeout">
                {t("admin.providerTimeout")}
              </label>
              <input
                id="rcs-provider-timeout"
                class="rcs-input"
                type="number"
                value={form.timeoutMs}
                onInput={(event) => setFormField("timeoutMs", (event.currentTarget as HTMLInputElement).value)}
              />
              {errors.timeoutMs ? <p class="rcs-admin-msg rcs-admin-msg--error">{fieldErrorText(errors.timeoutMs, t)}</p> : null}
            </div>
            <div class="rcs-admin-item">
              <label class="rcs-admin-itemname" for="rcs-provider-maxtokens">
                {t("admin.providerMaxTokens")}
              </label>
              <input
                id="rcs-provider-maxtokens"
                class="rcs-input"
                type="number"
                value={form.maxTokens}
                onInput={(event) => setFormField("maxTokens", (event.currentTarget as HTMLInputElement).value)}
              />
              {errors.maxTokens ? <p class="rcs-admin-msg rcs-admin-msg--error">{fieldErrorText(errors.maxTokens, t)}</p> : null}
            </div>
            <div class="rcs-admin-item">
              <label class="rcs-admin-itemname" for="rcs-provider-temperature">
                {t("admin.providerTemperature")}
              </label>
              <input
                id="rcs-provider-temperature"
                class="rcs-input"
                type="number"
                step="0.1"
                value={form.temperature}
                onInput={(event) => setFormField("temperature", (event.currentTarget as HTMLInputElement).value)}
              />
              {errors.temperature ? (
                <p class="rcs-admin-msg rcs-admin-msg--error">{fieldErrorText(errors.temperature, t)}</p>
              ) : null}
            </div>
            <div class="rcs-admin-item">
              <span class="rcs-admin-switch">
                <input
                  id="rcs-provider-external"
                  type="checkbox"
                  checked={form.external}
                  onChange={(event) => setFormField("external", (event.currentTarget as HTMLInputElement).checked)}
                />
                <label class="rcs-admin-itemname" for="rcs-provider-external">
                  {t("admin.providerExternal")}
                </label>
              </span>
            </div>
          </div>
          <div class="rcs-admin-cardfoot">
            <button type="button" class="rcs-button rcs-button--primary" disabled={busy === "save"} onClick={() => save()}>
              {t("admin.providerSave")}
            </button>
            <button
              type="button"
              class="rcs-button"
              onClick={() => {
                setForm(undefined);
                setEditing(undefined);
                setErrors({});
                setKeyConfirm(false);
              }}
            >
              {t("admin.providerCancel")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
