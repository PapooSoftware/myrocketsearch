// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Building blocks of the results page: facets, no-hits actions and footer
 * (design v6). The question line and the history of the agent stand in agent/.
 */

import { useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import type { Facet, PublicStatus, SearchResponse } from "./api.ts";
import { Icon } from "./icons.tsx";
import { COPYRIGHT_CREDIT, COPYRIGHT_URL, type Translator } from "./i18n.ts";

/* ------------------------------------------------------------ right column */

/**
 * The right column in the main area: facets and, below them, the saved
 * searches (card K-024).
 *
 * One shared frame, because the grid of the main area knows exactly one column
 * (`grid-area: facets` in style.css). Two children next to each other would otherwise
 * lie in a second row of the grid. Below 1000 pixels the frame
 * becomes the collapsible bar above the hit list.
 */
export function SideColumn({ facets, saved }: { facets: ComponentChildren; saved: ComponentChildren }) {
  return (
    <div class="rcs-side">
      {facets}
      {saved}
    </div>
  );
}

/* ------------------------------------------------------------- Facets */

export interface FacetsProps {
  t: Translator;
  facets: { rooms: Facet[]; authors: Facet[] };
  rooms: string[];
  authors: string[];
  onRoom: (key: string) => void;
  onAuthor: (key: string) => void;
}

export function Facets({ t, facets, rooms, authors, onRoom, onAuthor }: FacetsProps) {
  const [showAllRooms, setShowAllRooms] = useState(false);
  const [showAllAuthors, setShowAllAuthors] = useState(false);
  /**
   * In the main area the column below 1000 pixels becomes a bar above the
   * hit list; it starts folded up, so that the hits keep the space.
   * From 1000 pixels the stylesheet shows the column open anyway, the state
   * here then applies only to the narrow form.
   */
  const [open, setOpen] = useState(false);
  // Without facets the bar would be a button without content; it appears
  // therefore only when there is something to show.
  const hasFacets = facets.rooms.length > 0 || facets.authors.length > 0;
  const roomMax = Math.max(1, ...facets.rooms.map((facet) => facet.count));
  const authorMax = Math.max(1, ...facets.authors.map((facet) => facet.count));
  const visible = (list: Facet[], all: boolean): Facet[] => (all ? list : list.slice(0, 5));

  return (
    <aside class={`rcs-facets${open ? "" : " rcs-facets--collapsed"}`} aria-label={t("facets.title")}>
      {hasFacets ? (
        <button
          type="button"
          class="rcs-facets-toggle"
          aria-expanded={open ? "true" : "false"}
          aria-controls="rcs-facets-body"
          onClick={() => setOpen((value) => !value)}
        >
          <span>{`${t("facets.rooms")} · ${t("facets.authors")}`}</span>
          <Icon name="caret" />
        </button>
      ) : null}
      <div class="rcs-facets-body" id="rcs-facets-body">
        <div class="rcs-facetgroup">
          <h3>
            <span>{t("facets.rooms")}</span>
            {facets.rooms.length > 5 ? (
              <button type="button" onClick={() => setShowAllRooms((value) => !value)}>
                {showAllRooms ? t("facets.less") : t("facets.all", { total: facets.rooms.length })}
              </button>
            ) : null}
          </h3>
          {visible(facets.rooms, showAllRooms).map((facet) => (
            <button
              key={facet.key}
              type="button"
              class={`rcs-facet${rooms.includes(facet.key) ? " rcs-facet--on" : ""}`}
              style={{ "--rcs-w": `${Math.round((facet.count / roomMax) * 100)}%` }}
              aria-pressed={rooms.includes(facet.key) ? "true" : "false"}
              onClick={() => onRoom(facet.key)}
            >
              <span class="rcs-facetname">{facet.name ?? facet.key}</span>
              <span class="rcs-facetcount">{facet.count}</span>
            </button>
          ))}
        </div>
        <div class="rcs-facetgroup">
          <h3>
            <span>{t("facets.authors")}</span>
            {facets.authors.length > 5 ? (
              <button type="button" onClick={() => setShowAllAuthors((value) => !value)}>
                {showAllAuthors ? t("facets.less") : t("facets.all", { total: facets.authors.length })}
              </button>
            ) : null}
          </h3>
          {visible(facets.authors, showAllAuthors).map((facet) => (
            <button
              key={facet.key}
              type="button"
              class={`rcs-facet${authors.includes(facet.key) ? " rcs-facet--on" : ""}`}
              style={{ "--rcs-w": `${Math.round((facet.count / authorMax) * 100)}%` }}
              aria-pressed={authors.includes(facet.key) ? "true" : "false"}
              onClick={() => onAuthor(facet.key)}
            >
              <span class="rcs-facetname">{facet.name ?? facet.key}</span>
              <span class="rcs-facetcount">{facet.count}</span>
            </button>
          ))}
        </div>
        <p class="rcs-tip">{t("facets.tip")}</p>
      </div>
    </aside>
  );
}

/* --------------------------------------------------------- No hits */

/** Names of the filter clauses from the response, as the interface calls them. */
function filterLabel(filter: string, t: Translator): string {
  switch (filter) {
    case "rooms":
      return t("filters.rooms");
    case "in":
      return t("filters.rooms");
    case "authors":
      return t("filters.authors");
    case "after":
    case "before":
      return t("filters.time");
    case "has":
      return t("filters.attachments");
    case "link":
      // Own clause next to the attachment filter (K-059): both can be set
      // at the same time, and "without attachments" would be wrong for a link search.
      return t("filters.links");
    case "mentions":
      return t("filters.mentions");
    case "threads":
      return t("filters.threads");
    case "pinned":
      return t("filters.pinned");
    case "edited":
      // `is:edited` and its German form (K-072): own clause name.
      return t("filters.edited");
    case "image":
      return t("filters.images");
    case "video":
      return t("filters.videos");
    case "filetype":
      return t("filters.filetype");
    default:
      return filter;
  }
}

export interface EmptyStateProps {
  t: Translator;
  result: SearchResponse;
  /** True when at least one filter is set. */
  hasFilters: boolean;
  /** True when a search term stands in the field. */
  hasQuery: boolean;
  onDropFilter: (filter: string) => void;
  onDropAll: () => void;
}

/**
 * No hits. The sentence depends on why: with filters the selection is too
 * narrow, without filters the term does not occur, and without a term the selection
 * matches nothing. A sentence that does not fit the case would be a false statement.
 */
export function EmptyState({ t, result, hasFilters, hasQuery, onDropFilter, onDropAll }: EmptyStateProps) {
  const options = hasFilters ? (result.relaxedOptions ?? []).filter((option) => option.total > 0) : [];
  return (
    <section class="rcs-empty" aria-live="polite">
      <h2>{hasFilters ? t("empty.title") : t("empty.titleNoFilter")}</h2>
      <p>{hasFilters ? (hasQuery ? t("empty.intro") : t("empty.introNoTerm")) : t("empty.introNoFilter")}</p>
      {options.length > 0 ? (
        <div class="rcs-relax">
          {options.map((option) => (
            <button key={option.filter} type="button" onClick={() => onDropFilter(option.filter)}>
              <span class="rcs-big">{option.total}</span>
              <span class="rcs-relaxtext">
                <span>{t("empty.without", { filter: filterLabel(option.filter, t) })}</span>
              </span>
              <Icon name="arrow" />
            </button>
          ))}
          {result.relaxedTotal !== undefined && result.relaxedTotal > 0 ? (
            <button type="button" onClick={onDropAll}>
              <span class="rcs-big">{result.relaxedTotal}</span>
              <span class="rcs-relaxtext">
                <span>{t("empty.withoutAll")}</span>
              </span>
              <Icon name="arrow" />
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/* -------------------------------------------------------------- Footer */

function relativeAge(iso: string | null, language: string, now = Date.now()): string {
  if (iso === null) return "";
  const stamp = Date.parse(iso);
  if (Number.isNaN(stamp)) return "";
  const seconds = Math.max(0, Math.round((now - stamp) / 1000));
  const locale = language === "en" ? "en-GB" : "de-DE";
  const unit = (value: number, name: Intl.RelativeTimeFormatUnit): string =>
    new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(-value, name);
  if (seconds < 60) return unit(seconds, "second");
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return unit(minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (hours < 24) return unit(hours, "hour");
  return unit(Math.round(hours / 24), "day");
}

export interface FooterProps {
  t: Translator;
  language: string;
  status: PublicStatus | undefined;
}

export function Footer({ t, language, status }: FooterProps) {
  const age = relativeAge(status?.lastIndexedAt ?? null, language);
  return (
    <footer class="rcs-footer">
      <a href={COPYRIGHT_URL} target="_blank" rel="noopener noreferrer">
        {COPYRIGHT_CREDIT}
      </a>
      <span class="rcs-indexstatus">
        {status === undefined
          ? ""
          : status.lastIndexedAt === null
            ? t("footer.indexUnknown")
            : t("footer.indexCurrent", { age })}
      </span>
    </footer>
  );
}
