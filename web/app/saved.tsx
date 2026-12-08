// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The block “Saved searches” in the right column (card K-024).
 *
 * Most recent on top; per entry the term, a short form of the filters, the relative point in time and
 * a marker when an agent history belongs to it. The click on the entry
 * opens it (the frame builds the address and the history), that is why the
 * entry is a button and not a link: it changes no location, but a state.
 *
 * Since K-049 a dot with the number of the hits stands behind the term, the hits
 * that have come in since the last look. With a search with a fixed
 * period a hint stands there instead — such a window can never report anything
 * new, a permanent zero would be a false statement.
 *
 * The operation buttons stand next to the entry, not inside it — a button in a
 * button would be no valid target for keyboard and screen reader.
 *
 * Expanded the block starts only where there is space: below 1000 pixels the
 * column becomes the bar above the hit list, and there the hits should keep the
 * space (as with the facets).
 */

import { useEffect, useState } from "preact/hooks";
import type { SavedEntry } from "./api.ts";
import { Icon } from "./icons.tsx";
import type { Translator } from "./i18n.ts";
import { periodLabel, relativeTime } from "./state.ts";

export interface SavedSearchesProps {
  t: Translator;
  language: string;
  entries: SavedEntry[];
  /** The entry that is currently open (for “Refresh search”). */
  activeId?: string;
  /** Display names of the rooms (id -> name). */
  roomNames: ReadonlyMap<string, string>;
  /** Display names of the persons (username -> name). */
  authorLabels: ReadonlyMap<string, string>;
  onOpen: (entry: SavedEntry) => void;
  onRefresh: (entry: SavedEntry) => void;
  onSave: () => void;
  /** Nothing to save: no term and no filter (1.1.0 point 12). */
  saveDisabled?: boolean;
  onDelete: (entry: SavedEntry) => void;
  onClearAgent: (entry: SavedEntry) => void;
  /** Clears the whole list of the person. */
  onClearAll: () => void;
  /** The request has failed; the list then stays empty instead of guessing. */
  error?: boolean;
  /** Testable: the reference point of the relative point in time. */
  now?: number;
}

/** Words of the agent question that name an entry without a term. */
const QUESTION_WORDS = 5;
/** Upper bound for that label: one long word must not widen the block. */
const QUESTION_CHARS = 60;

/**
 * The first words of the question, shortened with "…" when there is more.
 * Whitespace and line breaks become single spaces. The cut runs over characters
 * as a reader sees them (grapheme clusters: emoji sequences, flags, combined
 * accents) and falls back to code points where the runtime cannot segment them.
 */
function questionLabel(question: string): string {
  const words = question.trim().split(/\s+/).filter((word) => word.length > 0);
  if (words.length === 0) return "";
  const cut = words.length > QUESTION_WORDS;
  const label = words.slice(0, QUESTION_WORDS).join(" ");
  const characters = charactersOf(label);
  if (characters.length > QUESTION_CHARS) {
    return `${characters.slice(0, QUESTION_CHARS).join("").trimEnd()}…`;
  }
  return cut ? `${label}…` : label;
}

/** Characters as a reader sees them; code points where the runtime cannot segment. */
function charactersOf(text: string): string[] {
  if (typeof Intl.Segmenter === "function") {
    return [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)].map((part) => part.segment);
  }
  return Array.from(text);
}

/** Label of an entry: the term, otherwise the first words of the agent question. */
function labelOf(entry: SavedEntry, t: Translator): string {
  const q = entry.q.trim();
  if (q.length > 0) return q;
  const question = questionLabel(entry.agent?.question ?? "");
  return question.length > 0 ? question : t("saved.noQuery");
}

/** The filters of an entry as a short form, in the order of the facets. */
function chipsOf(
  entry: SavedEntry,
  t: Translator,
  language: string,
  roomNames: ReadonlyMap<string, string>,
  authorLabels: ReadonlyMap<string, string>,
): string[] {
  const chips: string[] = [];
  for (const room of entry.rooms) chips.push(roomNames.get(room) ?? room);
  for (const author of entry.authors) chips.push(authorLabels.get(author) ?? author);
  const period = periodLabel(entry.after, entry.before, language, t);
  if (period.length > 0) chips.push(period);
  if (entry.hasFile) chips.push(t("filters.attachments"));
  if (entry.threads === "only") chips.push(t("agent.scopeThreadsOnly"));
  return chips;
}

/** Expanded where the column stands wide; folded up in the narrow bar. */
function startsOpen(): boolean {
  return window.innerWidth >= 1000;
}

/**
 * From this number on the list gets a height of its own and scrolls inside
 * itself (K-035): otherwise it pushes the whole right column over the edge of the screen.
 */
const SAVED_SCROLL_FROM = 5;

export function SavedSearches(props: SavedSearchesProps) {
  const {
    t,
    language,
    entries,
    activeId,
    roomNames,
    authorLabels,
    onOpen,
    onRefresh,
    onSave,
    onDelete,
    onClearAgent,
    onClearAll,
  } = props;
  const [open, setOpen] = useState(startsOpen);
  /** The second click on “Clear history” clears the list; the first one asks. */
  const [clearAsked, setClearAsked] = useState(false);
  const now = props.now ?? Date.now();
  const scrolls = entries.length >= SAVED_SCROLL_FROM;

  // When the window crosses the boundary, the start state applies again. Without
  // this listener an expanded block would stay in the narrow bar and
  // press the hits downwards.
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(max-width: 999px)");
    const apply = (): void => setOpen(!query.matches);
    query.addEventListener("change", apply);
    return () => query.removeEventListener("change", apply);
  }, []);

  return (
    <section class="rcs-saved" aria-label={t("saved.title")}>
      <div class="rcs-savedrow">
        <button
          type="button"
          class="rcs-savedtoggle"
          aria-expanded={open ? "true" : "false"}
          aria-controls="rcs-saved-body"
          onClick={() => setOpen((value) => !value)}
        >
          <span>{`${t("saved.title")}${entries.length > 0 ? ` · ${entries.length}` : ""}`}</span>
          <Icon name="caret" />
        </button>
        {entries.length > 0 ? (
          <button
            type="button"
            class={`rcs-savedact${clearAsked ? " rcs-savedact--ask" : ""}`}
            data-rcs-saved-clear-all
            onClick={() => {
              if (!clearAsked) {
                setClearAsked(true);
                return;
              }
              setClearAsked(false);
              onClearAll();
            }}
            onBlur={() => setClearAsked(false)}
          >
            {clearAsked ? t("saved.clearAllConfirm") : t("saved.clearAll")}
          </button>
        ) : null}
      </div>
      {/* The body always stands in the tree, so that `aria-controls` never
          points into the void; folded up it is empty and hidden. */}
      <div class="rcs-savedbody" id="rcs-saved-body" hidden={!open}>
        {open ? (
          <>
            <button
              type="button"
              class="rcs-savednew"
              onClick={onSave}
              disabled={props.saveDisabled === true}
              {...(props.saveDisabled === true ? { title: t("saved.nothingToSave") } : {})}
            >
              <Icon name="plus" />
              {t("saved.save")}
              {/* A locked button is not focusable; without this text the page
                  names no reason (as with the "Ask" button). */}
              {props.saveDisabled === true ? (
                <span class="rcs-visually-hidden"> – {t("saved.nothingToSave")}</span>
              ) : null}
            </button>
            {props.error === true ? <p class="rcs-notice rcs-notice--error">{t("saved.error")}</p> : null}
            {entries.length === 0 ? (
              <p class="rcs-savedempty">{t("saved.empty")}</p>
            ) : (
              <ul
                class={`rcs-savedlist${scrolls ? " rcs-savedlist--scroll" : ""}`}
                role="list"
                tabIndex={scrolls ? 0 : undefined}
                aria-label={t("saved.title")}
              >
                {entries.map((entry) => {
                  const label = labelOf(entry, t);
                  const chips = chipsOf(entry, t, language, roomNames, authorLabels);
                  const active = entry.id === activeId;
                  return (
                    <li class={`rcs-saveditem${active ? " rcs-saveditem--on" : ""}`} key={entry.id}>
                      <button
                        type="button"
                        class="rcs-savedopen"
                        aria-current={active ? "true" : undefined}
                        onClick={() => onOpen(entry)}
                      >
                        <span class="rcs-savedhead">
                          <span class="rcs-savedq">{label}</span>
                          {entry.newCount !== undefined && entry.newCount > 0 ? (
                            <span class="rcs-savedalarm" data-rcs-saved-count={String(entry.newCount)}>
                              <span class="rcs-saveddot" aria-hidden="true" />
                              {/* The number stands visible; for screen readers the
                                  sentence below carries the statement — otherwise one would hear “3 3
                                  new hits”. */}
                              <span class="rcs-savednum" aria-hidden="true">
                                {entry.newCount}
                              </span>
                              <span class="rcs-visually-hidden">{t("saved.newCount", { n: entry.newCount })}</span>
                            </span>
                          ) : null}
                          {entry.agent !== undefined ? (
                            <span class="rcs-savedagent" data-rcs-saved-agent="true">
                              <Icon name="spark" />
                              <span class="rcs-visually-hidden">{t("saved.hasAgent")}</span>
                            </span>
                          ) : null}
                          <span class="rcs-savedwhen">{relativeTime(entry.updatedAt, language, now)}</span>
                        </span>
                        {chips.length > 0 ? (
                          <span class="rcs-savedchips">
                            {chips.map((chip) => (
                              <span class="rcs-savedchip" key={chip}>
                                {chip}
                              </span>
                            ))}
                          </span>
                        ) : null}
                        {/* The window is fixed, nothing can be added: a hint
                            says that, instead of showing a zero permanently. */}
                        {entry.fixedPeriod === true ? (
                          <span class="rcs-savedfixed" data-rcs-saved-fixed="true">
                            {t("saved.fixedPeriod")}
                          </span>
                        ) : null}
                      </button>
                      <span class="rcs-savedactions">
                        {active ? (
                          <button
                            type="button"
                            class="rcs-savedact"
                            data-rcs-saved-refresh
                            onClick={() => onRefresh(entry)}
                          >
                            {t("saved.refresh")}
                          </button>
                        ) : null}
                        {entry.agent !== undefined ? (
                          <button
                            type="button"
                            class="rcs-savedact"
                            data-rcs-saved-clear-agent
                            onClick={() => onClearAgent(entry)}
                          >
                            {t("saved.clearAgent")}
                          </button>
                        ) : null}
                        <button
                          type="button"
                          class="rcs-saveddel"
                          data-rcs-saved-delete
                          aria-label={t("saved.delete", { q: label })}
                          title={t("saved.delete", { q: label })}
                          onClick={() => onDelete(entry)}
                        >
                          <Icon name="x" />
                        </button>
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        ) : null}
      </div>
    </section>
  );
}
