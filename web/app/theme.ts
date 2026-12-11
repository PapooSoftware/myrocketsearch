// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Coupling of the results page to the theme of Rocket.Chat (addendum to the
 * live test).
 *
 * Until here the page followed only `prefers-color-scheme`, that is the
 * operating system. The user however chooses their theme in Rocket.Chat. Its
 * palette does not lie at `:root` alone: the resolved version stands on
 * `.rcx-content--main`, and exactly this class the `body` of the client carries.
 * That is why the loader reads the values at the `body` of the PARENT document — allowed
 * with the same origin, the normal case in the mode `home` and `overlay`.
 *
 * The palette is hung in as a further `<style>` tag on every theme change
 * (measured: `main-palette-dark` stays next to `main-palette-light`).
 * Reliable are therefore not the tag identifiers, but the
 * computed variables — the observer reads them anew.
 *
 * Without a parent frame (mode `standalone`, foreign origin) it stays with the
 * system setting from the stylesheet.
 */

export type ThemeMode = "light" | "dark";

export interface RocketTheme {
  mode: ThemeMode;
  background: string;
  panel: string;
  border: string;
  foreground: string;
  muted: string;
  accent: string;
  accentForeground: string;
  fontFamily?: string;
}

/** The variables of the Fuselage palette that carry the appearance. */
export const THEME_VARS = {
  background: "--rcx-color-surface-room",
  panel: "--rcx-color-surface-tint",
  border: "--rcx-color-stroke-light",
  foreground: "--rcx-color-font-default",
  muted: "--rcx-color-font-secondary-info",
  accent: "--rcx-color-button-background-primary-default",
  accentForeground: "--rcx-color-button-font-on-primary",
  fontFamily: "--body-font-family",
} as const;

/** Relative luminance according to WCAG; `undefined` when the colour is unreadable. */
export function luminanceOf(color: string): number | undefined {
  const value = color.trim();
  let red: number;
  let green: number;
  let blue: number;
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value);
  if (hex) {
    const digits = hex[1] ?? "";
    const expand =
      digits.length === 3
        ? digits
            .split("")
            .map((c) => c + c)
            .join("")
        : digits;
    red = Number.parseInt(expand.slice(0, 2), 16);
    green = Number.parseInt(expand.slice(2, 4), 16);
    blue = Number.parseInt(expand.slice(4, 6), 16);
  } else {
    const rgb = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(value);
    if (!rgb) return undefined;
    red = Number(rgb[1]);
    green = Number(rgb[2]);
    blue = Number(rgb[3]);
  }
  const linear = (channel: number): number => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
}

/** Only real colour values count: #hex, rgb()/rgba(), hsl()/hsla() or a name. */
export function safeColor(value: string): string | undefined {
  const candidate = value.trim();
  if (!candidate || candidate.length > 64) return undefined;
  if (/^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(candidate)) return candidate;
  if (/^(rgb|rgba|hsl|hsla)\([\d\s.,%/]+\)$/i.test(candidate)) return candidate;
  if (/^[a-z]{3,20}$/i.test(candidate)) return candidate;
  return undefined;
}

/**
 * Builds the theme from a variable reader. If the surface colour is missing or is
 * not a colour, there is no reliable statement — then it stays with the
 * system setting. Other values are checked individually: they land as
 * CSS variables of the own page, and a `url(...)` from the parent document
 * has nothing to look for there.
 */
export function themeFromVars(read: (name: string) => string): RocketTheme | undefined {
  const get = (name: string): string => read(name).trim();
  const background = safeColor(get(THEME_VARS.background));
  const luminance = background !== undefined ? luminanceOf(background) : undefined;
  if (background === undefined || luminance === undefined) return undefined;
  const fallback = (value: string | undefined, alternative: string): string => value ?? alternative;
  const dark = luminance < 0.18;
  const panel = safeColor(get(THEME_VARS.panel));
  const border = safeColor(get(THEME_VARS.border));
  const foreground = safeColor(get(THEME_VARS.foreground));
  const muted = safeColor(get(THEME_VARS.muted));
  const accent = safeColor(get(THEME_VARS.accent));
  const accentForeground = safeColor(get(THEME_VARS.accentForeground));
  const fontFamily = get(THEME_VARS.fontFamily).replace(/["']/g, "").slice(0, 200);
  const defaultForeground = dark ? "#ececf1" : "#1c1c1e";
  return {
    mode: dark ? "dark" : "light",
    background,
    panel: fallback(panel, background),
    border: fallback(border, foreground ?? (dark ? "#3a3e47" : "#d4d6db")),
    foreground: fallback(foreground, defaultForeground),
    muted: fallback(muted, foreground ?? defaultForeground),
    accent: fallback(accent, "#1565c0"),
    accentForeground: fallback(accentForeground, "#ffffff"),
    ...(fontFamily.length > 0 ? { fontFamily } : {}),
  };
}

/** Reads the palette on a document (body carries `.rcx-content--main`). */
export function themeFromDocument(doc: Document): RocketTheme | undefined {
  const element = doc.body ?? doc.documentElement;
  if (!element) return undefined;
  const style = doc.defaultView?.getComputedStyle(element);
  if (!style) return undefined;
  return themeFromVars((name) => style.getPropertyValue(name));
}

/* ------------------------------------------------------- Colour gradations */

/**
 * Named steps for the dark theme (K-021). The primary tone from the
 * client palette is chosen for light surfaces and there serves at the same time as
 * fill; as text, border or focus outline on dark ground it stays below
 * 4.5:1 (measured: #095ad2 on #1f2329 = 2.56:1). In the dark, therefore, this
 * light blue step counts (6.1:1 on #2f343d, 5.1:1 on the chip surface), and
 * filled buttons carry the dark font. Only when the palette itself
 * reaches the higher minimum distance against its surfaces (mixed palette),
 * its primary tone stays — then no single tone can hold both surfaces.
 */
export const DARK_ACCENT = "#8ab7ff";
export const DARK_ACCENT_FOREGROUND = "#08111c";

/** Smallest contrast of a colour against the named surfaces; -1 when unreadable. */
function minimumContrast(color: string, surfaces: readonly string[]): number {
  const value = luminanceOf(color);
  if (value === undefined) return -1;
  let lowest = Number.POSITIVE_INFINITY;
  for (const surface of surfaces) {
    const other = luminanceOf(surface);
    if (other === undefined) continue;
    lowest = Math.min(lowest, (Math.max(value, other) + 0.05) / (Math.min(value, other) + 0.05));
  }
  return Number.isFinite(lowest) ? lowest : -1;
}

/**
 * Accent in the dark theme. The step counts for text, borders and focus outlines;
 * filled buttons carry the dark font.
 *
 * Against a mixed palette (dark ground, light surface) no
 * single tone can keep both surfaces readable. Then the tone with the
 * higher minimum distance counts — and because the client's primary tone applied before,
 * that is never worse than the state found. As a rule the
 * light step wins clearly (7.7:1 against #1f2329, 6.1:1 against #2f343d, 5.8:1 on the
 * chip surface).
 */
function darkAccent(theme: RocketTheme): { accent: string; foreground: string } {
  const surfaces = [theme.background, theme.panel];
  if (minimumContrast(theme.accent, surfaces) > minimumContrast(DARK_ACCENT, surfaces)) {
    return { accent: theme.accent, foreground: theme.accentForeground };
  }
  return { accent: DARK_ACCENT, foreground: DARK_ACCENT_FOREGROUND };
}

/** Read #rrggbb; everything else (rgb(), colour names) stays unchanged. */
function parseHex(color: string): [number, number, number] | undefined {
  const match = /^#([0-9a-f]{6})$/i.exec(color.trim());
  if (match === null) return undefined;
  const value = Number.parseInt(match[1] as string, 16);
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}

function toHex(rgb: [number, number, number]): string {
  const clamp = (value: number): number => Math.max(0, Math.min(255, Math.round(value)));
  return `#${clamp(rgb[0]).toString(16).padStart(2, "0")}${clamp(rgb[1]).toString(16).padStart(2, "0")}${clamp(rgb[2]).toString(16).padStart(2, "0")}`;
}

/** Mixes two colours; `weight` is the share of the second colour (0..1). */
function mixColors(from: string, to: string, weight: number): string {
  const a = parseHex(from);
  const b = parseHex(to);
  if (a === undefined || b === undefined) return from;
  return toHex([
    a[0] + (b[0] - a[0]) * weight,
    a[1] + (b[1] - a[1]) * weight,
    a[2] + (b[2] - a[2]) * weight,
  ]);
}

/**
 * Sets the variables of the results page to the read theme. The derived
 * tones (surface, border, hint) are mixed from the read palette,
 * so that they too follow the theme of the client — otherwise segments, tags
 * and keycaps would stay light in the dark theme.
 */
export function applyTheme(doc: Document, theme: RocketTheme): void {
  const style = doc.documentElement.style;
  style.setProperty("--rcs-bg", theme.background);
  style.setProperty("--rcs-panel", theme.panel);
  style.setProperty("--rcs-border", theme.border);
  style.setProperty("--rcs-fg", theme.foreground);
  style.setProperty("--rcs-muted", theme.muted);
  const accent =
    theme.mode === "dark" ? darkAccent(theme) : { accent: theme.accent, foreground: theme.accentForeground };
  style.setProperty("--rcs-accent", accent.accent);
  style.setProperty("--rcs-accent-fg", accent.foreground);
  // Surface of the second step (segment, tags, keycaps, popover foot). Mixed
  // against the text colour: in the dark theme surface and ground are equal, mixed
  // against the ground the tone would stay invisible.
  style.setProperty("--rcs-panel-2", mixColors(theme.panel, theme.foreground, theme.mode === "dark" ? 0.12 : 0.05));
  // Stronger border (field, segment, attachment card). In the dark mixed
  // higher: 0.28 would give only 2.78:1 against #2f343d, below the threshold for
  // borders; the light theme keeps its value.
  style.setProperty(
    "--rcs-border-strong",
    mixColors(theme.border, theme.foreground, theme.mode === "dark" ? 0.34 : 0.28),
  );
  // Weakest text (hints, placeholders, facet heads).
  style.setProperty("--rcs-hint", mixColors(theme.muted, theme.background, 0.45));
  // The surfaces and the soft stroke of the Fuselage look of Rocket.Chat 8.9
  // (the approved 2.1.0 draft): select boxes, chips, hovers, dividers.
  // Mixed from surface and text so that they follow every client theme.
  const dark = theme.mode === "dark";
  style.setProperty("--rcs-neutral", mixColors(theme.panel, theme.foreground, dark ? 0.12 : 0.12));
  style.setProperty("--rcs-hover", mixColors(theme.panel, theme.foreground, dark ? 0.18 : 0.06));
  // "Chosen" has to be stronger than "neutral" in both modes; the draft carries
  // #e4e7ea for neutral and #d7dbe0 for selected on the light page.
  style.setProperty("--rcs-selected", mixColors(theme.panel, theme.foreground, dark ? 0.22 : 0.18));
  style.setProperty("--rcs-line", mixColors(theme.panel, theme.foreground, dark ? 0.08 : 0.05));
  style.setProperty("--rcs-titles", dark ? theme.foreground : mixColors(theme.foreground, "#000000", 0.12));
  style.setProperty("--rcs-soft", mixColors(theme.panel, theme.accent, dark ? 0.3 : 0.14));
  // Highlighting of the search terms (K-033): neutral grey, no yellow. The same
  // pairs stand in the stylesheet (font 11.0:1 light, 7.7:1 dark).
  style.setProperty("--rcs-mark", theme.mode === "dark" ? "#404650" : "#d3d8df");
  style.setProperty("--rcs-mark-fg", theme.mode === "dark" ? "#e6e8eb" : "#1f2329");
  if (theme.fontFamily !== undefined) style.setProperty("--rcs-font", theme.fontFamily);
  style.setProperty("--rcs-error", theme.mode === "dark" ? "#ff8a80" : "#b3261e");
  style.colorScheme = theme.mode;
}

/** Takes the set variables back; then the stylesheet counts again. */
export function clearTheme(doc: Document): void {
  const style = doc.documentElement.style;
  for (const name of [
    "--rcs-bg",
    "--rcs-panel",
    "--rcs-panel-2",
    "--rcs-border",
    "--rcs-border-strong",
    "--rcs-fg",
    "--rcs-muted",
    "--rcs-hint",
    "--rcs-accent",
    "--rcs-accent-fg",
    "--rcs-mark",
    "--rcs-mark-fg",
    "--rcs-neutral",
    "--rcs-hover",
    "--rcs-selected",
    "--rcs-line",
    "--rcs-titles",
    "--rcs-soft",
    "--rcs-font",
    "--rcs-error",
  ]) {
    style.removeProperty(name);
  }
  style.removeProperty("color-scheme");
}

/**
 * Observes the theme of the parent document and takes over every change —
 * also the switch with the page running. If the palette disappears (logging out,
 * view without --rcx-*), the own values are taken back, so that the
 * system setting from the stylesheet takes effect again. Delivers the
 * unsubscribe function.
 */
export function followParentTheme(doc: Document, win: Window): () => void {
  let parentDoc: Document | undefined;
  let parentWin: Window | undefined;
  try {
    if (win.parent !== win) {
      parentDoc = win.parent.document;
      parentWin = win.parent;
    }
  } catch {
    // Foreign origin: no access, then the system setting counts.
    return () => undefined;
  }
  if (!parentDoc || !parentWin) return () => undefined;

  const update = (): void => {
    const theme = themeFromDocument(parentDoc as Document);
    if (theme) applyTheme(doc, theme);
    else clearTheme(doc);
  };
  update();

  let pending: ReturnType<typeof setTimeout> | undefined;
  const schedule = (): void => {
    if (pending !== undefined) return;
    pending = setTimeout(() => {
      pending = undefined;
      update();
    }, 50);
  };
  const Observer = (win as unknown as { MutationObserver: typeof MutationObserver }).MutationObserver;
  const observer = new Observer(schedule);
  observer.observe(parentDoc.documentElement, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
  });
  const media = parentWin.matchMedia("(prefers-color-scheme: dark)");
  media.addEventListener("change", update);

  return () => {
    if (pending !== undefined) clearTimeout(pending);
    observer.disconnect();
    media.removeEventListener("change", update);
  };
}
