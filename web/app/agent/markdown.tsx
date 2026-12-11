// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The agent's answer as markdown, while it is being created.
 *
 * `streamdown` renders the growing answer (Apache-2.0, via preact/compat)
 * and in doing so sanitizes it itself on the parsed tree (rehype-raw →
 * rehype-sanitize → rehype-harden, see sanitize.ts). Two ingredients come from
 * here: the citation numbers become buttons that jump to the hit, and the
 * two expensive steps (set references, build components) run only when
 * text or sources really changed — otherwise the view recomputes
 * the whole answer on every keystroke.
 */

import type { ComponentChildren } from "preact";
import { lazy, Suspense } from "preact/compat";
import { useMemo, useRef } from "preact/hooks";
import type { Translator } from "../i18n.ts";
import { allowedTarget, citationFromHref, linkCitations } from "./markdown.ts";
import { useEffect } from "preact/hooks";

// streamdown weighs around 560 kB with dependencies; it is loaded only when
// an answer appears. The results page thereby stays lean.
const Streamdown = lazy(() => import("streamdown").then((module) => ({ default: module.Streamdown })));

export interface AgentMarkdownProps {
  /** The answer received so far, as markdown. */
  text: string;
  /** The citations of this run; their identifiers make numbers clickable. */
  citations: ReadonlyMap<number, unknown>;
  /**
   * The addresses that stand in the text of a message delivered in this run
   * (DSFA R5). Only they may stay clickable; the set comes from the service.
   */
  links: ReadonlySet<string>;
  /** True as long as the run is running: the caret blinks. */
  running: boolean;
  onCite: (n: number) => void;
  /** Shows the source at the number, `undefined` closes the display. */
  onPreview?: (n: number | undefined, element?: HTMLElement | null) => void;
  /** The number whose source is currently open (for the assignment at the button). */
  previewN?: number;
  t: Translator;
}

function CitationButton({ n, t }: { n: number; t: Translator }) {
  return (
    <button
      type="button"
      class="rcs-agcite"
      data-cite={n}
      title={t("agent.source", { n })}
      aria-label={t("agent.source", { n })}
    >
      {n}
    </button>
  );
}

function Linkish({ href, children }: { href?: string; children?: ComponentChildren }) {
  // External references open in a new tab without a way back; the view
  // opens nothing by itself. An intermediate stop (streamdown's linkSafety) is
  // not shown, because our assignment renders the reference itself.
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

/** The visible text of a node tree — for comparing a label with its target. */
function textOf(children: ComponentChildren): string {
  if (children === null || children === undefined || typeof children === "boolean") return "";
  if (typeof children === "string" || typeof children === "number") return String(children);
  if (Array.isArray(children)) return children.map(textOf).join("");
  return textOf((children as { props?: { children?: ComponentChildren } }).props?.children);
}

/**
 * A link that may not be clicked (DSFA R5, 2.0.0): its target stands in no
 * message delivered in this run, so a click would leave the installation on the
 * model's word alone. The label stays readable. The target itself is shown
 * beside it whenever the label does not already spell it out — a label can look
 * like an address the answer does not carry ("[rocket.chat](https://…/x)"), and
 * hiding the real target would leave a misleading line.
 */
function PlainLink({ href, children }: { href?: string; children?: ComponentChildren }) {
  const echo = href !== undefined && href.length > 0 && !textOf(children).includes(href);
  return (
    <span>
      {children}
      {echo ? <span class="rcs-agurl">{href}</span> : null}
    </span>
  );
}

export function AgentMarkdown({ text, citations, links, running, onCite, onPreview, previewN, t }: AgentMarkdownProps) {
  const host = useRef<HTMLDivElement | null>(null);
  const latest = useRef(onCite);
  latest.current = onCite;
  const latestPreview = useRef(onPreview);
  latestPreview.current = onPreview;
  /** Which source stands open right now; the capture listener reads it. */
  const openNow = useRef<number | undefined>(previewN);
  openNow.current = previewN;

  const known = useMemo(() => new Set(citations.keys()), [citations]);
  const source = useMemo(() => linkCitations(text, known), [text, known]);

  // The click is collected natively in the capture phase: streamdown sets its own events on
  // references, which would otherwise intercept it before it reaches the frame.
  // The listener hangs on the frame that persists across the turns —
  // the citation buttons themselves are rebuilt with every piece.
  // Pointer and focus report the same number, so that the source at the number
  // appears without any state having to lie in the answer's tree.
  useEffect(() => {
    const element = host.current;
    if (element === null) return;
    const citeOf = (target: EventTarget | null): HTMLElement | null =>
      target instanceof Element ? target.closest<HTMLElement>(".rcs-agcite") : null;
    const show = (event: Event): void => {
      const cite = citeOf(event.target);
      const n = cite?.dataset.cite;
      if (cite === null || n === undefined) return;
      latestPreview.current?.(Number(n), cite);
    };
    const hide = (event: Event): void => {
      const to = (event as FocusEvent | PointerEvent).relatedTarget as EventTarget | null;
      if (citeOf(to) !== null) return;
      latestPreview.current?.(undefined);
    };
    const onClick = (event: Event): void => {
      const cite = citeOf(event.target);
      const n = cite?.dataset.cite;
      if (cite === null || n === undefined) return;
      event.preventDefault();
      event.stopPropagation();
      latest.current(Number(n));
    };
    // Escape closes the source at the answer that owns it, not only through the
    // window listener of the panel: the number keeps the focus, and the close
    // must not depend on listener order or on a state flush in between
    // (measured: the same commit failed in the full run and passed alone).
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      // Only while a source stands open: otherwise Escape has to keep its way to
      // the page (closing filters, suggestions and finally the overlay).
      if (openNow.current === undefined) return;
      if (citeOf(event.target) === null) return;
      event.preventDefault();
      event.stopPropagation();
      latestPreview.current?.(undefined);
    };
    element.addEventListener("click", onClick, true);
    element.addEventListener("keydown", onKey, true);
    element.addEventListener("pointerover", show, true);
    element.addEventListener("pointerout", hide, true);
    element.addEventListener("focusin", show, true);
    element.addEventListener("focusout", hide, true);
    return () => {
      element.removeEventListener("click", onClick, true);
      element.removeEventListener("keydown", onKey, true);
      element.removeEventListener("pointerover", show, true);
      element.removeEventListener("pointerout", hide, true);
      element.removeEventListener("focusin", show, true);
      element.removeEventListener("focusout", hide, true);
    };
  }, []);

  // The open source hangs on the number at which it stands. The reference is set at the
  // node instead of via the components: otherwise streamdown would rebuild the whole
  // answer as soon as the pointer comes onto a number.
  useEffect(() => {
    const element = host.current;
    if (element === null) return;
    for (const button of element.querySelectorAll<HTMLElement>(".rcs-agcite")) {
      if (previewN !== undefined && Number(button.dataset.cite) === previewN) {
        button.setAttribute("aria-describedby", "rcs-cite-preview");
      } else {
        button.removeAttribute("aria-describedby");
      }
    }
  }, [previewN, text]);

  // Without a stable identifier streamdown rebuilds the components on every render
  // and drops its memo.
  const components = useMemo(
    () => ({
      a: (props: { href?: string; children?: ComponentChildren }) => {
        const n = citationFromHref(props.href);
        if (n !== undefined && known.has(n)) return <CitationButton n={n} t={t} />;
        // Everything else is a link the answer wrote. It may be clicked only when
        // its target stands in a message delivered in this run (DSFA R5);
        // otherwise its text stays text.
        if (allowedTarget(props.href, links)) return <Linkish href={props.href}>{props.children}</Linkish>;
        return <PlainLink href={props.href}>{props.children}</PlainLink>;
      },
      // Images from an answer are not loaded: the answer arises from
      // messages, and an image in it would call a foreign host when displayed
      // (tracking pixel, IP, time). The reference stays visible.
      img: (props: { src?: string; alt?: string }) => (
        <span class="rcs-agimg" title={props.src ?? ""}>
          {props.alt ?? t("agent.image")}
        </span>
      ),
    }),
    [known, links, t],
  );

  return (
    <div class="rcs-agmd" ref={host}>
      <Suspense fallback={null}>
        <Streamdown
          caret={running ? "block" : undefined}
          isAnimating={running}
          components={components as never}
          linkSafety={{ enabled: false }}
        >
          {source}
        </Streamdown>
      </Suspense>
    </div>
  );
}
