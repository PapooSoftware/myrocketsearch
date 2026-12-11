// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Contrast in the dark theme (K-021).
 *
 * What is checked are the pairs Carsten could not tell apart in the live test:
 * link on background and surface, active chip, focus ring, facet and
 * muted text. The thresholds are WCAG AA: 4.5:1 for text and links,
 * 3:1 for borders and large surfaces.
 *
 * Two sources, one target: the steps in the dark block of `style.css` (mode
 * standalone) and the values `applyTheme` sets from the client palette
 * both have to reach the thresholds. The arithmetic stands here, not in
 * the production code — the page itself does not need it.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { applyTheme, themeFromVars, type RocketTheme } from "../../web/app/theme.ts";

/** Palette of the Rocket.Chat dark theme as it stands at the client's body. */
const DARK: Record<string, string> = {
  "--rcx-color-surface-room": "#1f2329",
  "--rcx-color-surface-tint": "#2f343d",
  "--rcx-color-stroke-light": "#404754",
  "--rcx-color-font-default": "#f2f3f5",
  "--rcx-color-font-secondary-info": "#a2a8b0",
  "--rcx-color-button-background-primary-default": "#095ad2",
  "--rcx-color-button-font-on-primary": "#ffffff",
};

const MIN_TEXT = 4.5;
const MIN_BORDER = 3;

function channel(value: number): number {
  const c = value / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function luminance(color: string): number {
  const match = /^#([0-9a-f]{6})$/i.exec(color.trim());
  if (match === null) throw new Error(`not a colour: ${color}`);
  const value = Number.parseInt(match[1] as string, 16);
  return (
    0.2126 * channel((value >> 16) & 0xff) +
    0.7152 * channel((value >> 8) & 0xff) +
    0.0722 * channel(value & 0xff)
  );
}

/** WCAG contrast ratio of two #rrggbb colours. */
function contrastRatio(a: string, b: string): number {
  const first = luminance(a);
  const second = luminance(b);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

/** Reproduces `color-mix(in srgb, <share> <to>, <from>)`. */
function mix(from: string, to: string, share: number): string {
  const parse = (color: string): number[] => {
    const hex = /^#([0-9a-f]{6})$/i.exec(color.trim());
    if (hex === null) throw new Error(`not a colour: ${color}`);
    const value = Number.parseInt(hex[1] as string, 16);
    return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
  };
  const base = parse(from);
  const target = parse(to);
  return `#${base
    .map((value, index) => Math.round(value + ((target[index] as number) - value) * share))
    .map((value) => value.toString(16).padStart(2, "0"))
    .join("")}`;
}

const css = readFileSync("web/app/style.css", "utf8");

/** The variables of a root block from the stylesheet. */
function variables(pattern: RegExp): Record<string, string> {
  const block = pattern.exec(css);
  if (block === null) throw new Error("Block missing in the stylesheet");
  const values: Record<string, string> = {};
  for (const line of (block[1] as string).split(";")) {
    const declaration = /^\s*(--[a-z0-9-]+)\s*:\s*([^;]+)$/i.exec(line);
    if (declaration !== null) values[declaration[1] as string] = (declaration[2] as string).trim();
  }
  return values;
}

const LIGHT_CSS = variables(/:root\s*\{([\s\S]*?)\}/);
const DARK_CSS = variables(/@media \(prefers-color-scheme: dark\)\s*\{\s*:root\s*\{([\s\S]*?)\}/);

describe("Root values in the dark theme (stylesheet, mode standalone)", () => {
  it("link and facet differ from background and surface (4.5:1)", () => {
    const accent = DARK_CSS["--rcs-accent"] as string;
    for (const surface of ["--rcs-bg", "--rcs-panel"]) {
      const value = contrastRatio(accent, DARK_CSS[surface] as string);
      expect(value, `link against ${surface} (${value.toFixed(2)}:1)`).toBeGreaterThanOrEqual(MIN_TEXT);
    }
  });

  it("the chosen chip stays legible (4.5:1 on the neutral surface)", () => {
    // Since 2.1.0 the chip is a Fuselage surface (draft, point 3): the neutral
    // surface carries the title tone, no longer the accent on a 10 % mix.
    for (const [name, vars] of [
      ["light", LIGHT_CSS],
      ["dark", DARK_CSS],
    ] as const) {
      const value = contrastRatio(vars["--rcs-titles"] as string, vars["--rcs-neutral"] as string);
      expect(value, `chip text on the neutral surface, ${name} (${value.toFixed(2)}:1)`).toBeGreaterThanOrEqual(
        MIN_TEXT,
      );
    }
  });

  it("the chosen facet and the day badge stay legible (4.5:1)", () => {
    // The chosen facet sits on the selected surface, the day badge on the
    // neutral one (draft, points 6 and 7).
    for (const [name, vars] of [
      ["light", LIGHT_CSS],
      ["dark", DARK_CSS],
    ] as const) {
      const facet = contrastRatio(vars["--rcs-titles"] as string, vars["--rcs-selected"] as string);
      expect(facet, `chosen facet, ${name} (${facet.toFixed(2)}:1)`).toBeGreaterThanOrEqual(MIN_TEXT);
      const badge = contrastRatio(vars["--rcs-fg"] as string, vars["--rcs-neutral"] as string);
      expect(badge, `day badge, ${name} (${badge.toFixed(2)}:1)`).toBeGreaterThanOrEqual(MIN_TEXT);
    }
  });

  it("the small labels of a chip stay legible (4.5:1)", () => {
    // The "free input" tag sits on the selected surface, the key of a chosen chip
    // on the neutral one; with the muted tone both fell below 4.5:1.
    for (const [name, vars] of [
      ["light", LIGHT_CSS],
      ["dark", DARK_CSS],
    ] as const) {
      const tag = contrastRatio(vars["--rcs-titles"] as string, vars["--rcs-selected"] as string);
      expect(tag, `free tag, ${name} (${tag.toFixed(2)}:1)`).toBeGreaterThanOrEqual(MIN_TEXT);
      const key = contrastRatio(vars["--rcs-fg"] as string, vars["--rcs-neutral"] as string);
      expect(key, `chip key, ${name} (${key.toFixed(2)}:1)`).toBeGreaterThanOrEqual(MIN_TEXT);
    }
  });

  it("the accent as border and the strong border reach 3:1", () => {
    const accent = DARK_CSS["--rcs-accent"] as string;
    for (const surface of ["--rcs-bg", "--rcs-panel"]) {
      const value = contrastRatio(accent, DARK_CSS[surface] as string);
      // The accent still carries the link, the focus of the input field and
      // active elements; the focus ring of the search line has stood on
      // --rcs-fg since K-033 (its own test).
      expect(value, `accent against ${surface} (${value.toFixed(2)}:1)`).toBeGreaterThanOrEqual(MIN_BORDER);
    }
    // A border pair of its own: the strong border of fields and segments.
    const border = contrastRatio(DARK_CSS["--rcs-border-strong"] as string, DARK_CSS["--rcs-panel"] as string);
    expect(border, `strong border against the surface (${border.toFixed(2)}:1)`).toBeGreaterThanOrEqual(MIN_BORDER);
  });

  it("muted text stays legible (4.5:1)", () => {
    for (const surface of ["--rcs-bg", "--rcs-panel"]) {
      const value = contrastRatio(DARK_CSS["--rcs-muted"] as string, DARK_CSS[surface] as string);
      expect(value, `muted text against ${surface} (${value.toFixed(2)}:1)`).toBeGreaterThanOrEqual(MIN_TEXT);
    }
  });

  it("the light theme stays unchanged", () => {
    expect(LIGHT_CSS["--rcs-accent"]).toBe("#156ff5");
    expect(LIGHT_CSS["--rcs-accent-fg"]).toBe("#ffffff");
  });
});

describe("Highlight and neutral borders (K-033)", () => {
  const THEMES: ReadonlyArray<[string, Record<string, string>]> = [
    ["light", LIGHT_CSS],
    ["dark", DARK_CSS],
  ];

  it("the highlight of the search terms is grey, not yellow", () => {
    expect(LIGHT_CSS["--rcs-mark"]).toBe("#d3d8df");
    expect(LIGHT_CSS["--rcs-mark-fg"]).toBe("#1f2329");
    expect(DARK_CSS["--rcs-mark"]).toBe("#404650");
    expect(DARK_CSS["--rcs-mark-fg"]).toBe("#e6e8eb");
  });

  it("the marker stands out from the hit without getting loud (above 1.3:1)", () => {
    // The old yellow owed its visibility to the hue; a grey has to carry it
    // through brightness, otherwise the highlight is invisible.
    for (const [name, vars] of THEMES) {
      const value = contrastRatio(vars["--rcs-mark"] as string, vars["--rcs-panel"] as string);
      expect(value, `marker against the hit surface ${name} (${value.toFixed(2)}:1)`).toBeGreaterThanOrEqual(1.3);
    }
  });

  it("the focus ring of the search line stays visible (3:1)", () => {
    // The state before K-033 measured the accent here; since the change the
    // font colour carries the ring.
    for (const [name, vars] of THEMES) {
      const value = contrastRatio(vars["--rcs-fg"] as string, vars["--rcs-panel"] as string);
      expect(value, `focus ring ${name} (${value.toFixed(2)}:1)`).toBeGreaterThanOrEqual(MIN_BORDER);
    }
  });

  it("the highlight stays legible in both themes (4.5:1)", () => {
    for (const [name, vars] of THEMES) {
      const value = contrastRatio(vars["--rcs-mark-fg"] as string, vars["--rcs-mark"] as string);
      expect(value, `highlight ${name} (${value.toFixed(2)}:1)`).toBeGreaterThanOrEqual(MIN_TEXT);
    }
  });

  it("the three text levels of the room line stay legible (K-070, 4.5:1)", () => {
    // The line sits on a surface of its own (--rcs-panel). On the page's
    // background the accent reached only 4.27:1 in the light theme and the muted
    // tone 4.57:1 — the background is therefore the surface, not the page.
    const rule = /\.rcs-roomhit\s*\{([\s\S]*?)\}/.exec(css);
    expect(rule, "the line has a rule of its own").not.toBeNull();
    expect(rule?.[1], "the line sits on the surface, not on the background").toContain(
      "background: var(--rcs-panel)",
    );
    for (const [name, vars] of THEMES) {
      for (const [role, variable] of [
        ["Name", "--rcs-fg"],
        ["Snippet", "--rcs-muted"],
        ["Target", "--rcs-accent"],
      ] as const) {
        const value = contrastRatio(vars[variable] as string, vars["--rcs-panel"] as string);
        expect(value, `${role} of the room line ${name} (${value.toFixed(2)}:1)`).toBeGreaterThanOrEqual(MIN_TEXT);
      }
    }
  });

  it("the citation number carries text on a quiet surface and a grey border", () => {
    for (const [name, vars] of THEMES) {
      const text = contrastRatio(vars["--rcs-fg"] as string, vars["--rcs-panel-2"] as string);
      expect(text, `citation number ${name} (${text.toFixed(2)}:1)`).toBeGreaterThanOrEqual(MIN_TEXT);
      // The border carries the shape: the second-level surface lies close to the background.
      const border = contrastRatio(vars["--rcs-muted"] as string, vars["--rcs-panel-2"] as string);
      expect(border, `border of the citation number ${name} (${border.toFixed(2)}:1)`).toBeGreaterThanOrEqual(MIN_BORDER);
      // Hovering fills the surface with the font colour; the number takes the
      // surface on. The same pair as text on background.
      const filled = contrastRatio(vars["--rcs-panel"] as string, vars["--rcs-fg"] as string);
      expect(filled, `filled citation number ${name} (${filled.toFixed(2)}:1)`).toBeGreaterThanOrEqual(MIN_TEXT);
    }
  });
});

describe("Values from the client palette (applyTheme, dark)", () => {
  function applied(): CSSStyleDeclaration {
    const theme = themeFromVars((name) => DARK[name] ?? "") as RocketTheme;
    expect(theme.mode).toBe("dark");
    applyTheme(document, theme);
    return document.documentElement.style;
  }

  it("replaces the dark primary tone with a light step", () => {
    const style = applied();
    const accent = style.getPropertyValue("--rcs-accent");
    expect(accent).toBe(DARK_CSS["--rcs-accent"]);
    expect(style.getPropertyValue("--rcs-accent-fg")).toBe(DARK_CSS["--rcs-accent-fg"]);
  });

  it("the room line stays legible with the client palette (K-070, 4.5:1)", () => {
    // The embedded operation (overlay, home page) takes the surface from the
    // client's palette, not from the stylesheet. The line sits on
    // --rcs-panel; all three text levels have to hold there.
    const style = applied();
    const panel = style.getPropertyValue("--rcs-panel");
    for (const variable of ["--rcs-fg", "--rcs-muted", "--rcs-accent"]) {
      const value = contrastRatio(style.getPropertyValue(variable), panel);
      expect(value, `${variable} against the surface (${value.toFixed(2)}:1)`).toBeGreaterThanOrEqual(MIN_TEXT);
    }
  });

  it("the values that were set reach the thresholds against background and surface", () => {
    const style = applied();
    const accent = style.getPropertyValue("--rcs-accent");
    const background = style.getPropertyValue("--rcs-bg");
    const panel = style.getPropertyValue("--rcs-panel");
    for (const surface of [background, panel]) {
      const text = contrastRatio(accent, surface);
      expect(text, `link against ${surface} (${text.toFixed(2)}:1)`).toBeGreaterThanOrEqual(MIN_TEXT);
    }
    const chip = contrastRatio(style.getPropertyValue("--rcs-titles"), style.getPropertyValue("--rcs-neutral"));
    expect(chip, `chip text on the neutral surface (${chip.toFixed(2)}:1)`).toBeGreaterThanOrEqual(MIN_TEXT);
    const foreground = contrastRatio(style.getPropertyValue("--rcs-accent-fg"), accent);
    expect(foreground, `text on a filled surface (${foreground.toFixed(2)}:1)`).toBeGreaterThanOrEqual(MIN_TEXT);
  });

  it("the highlight follows the stylesheet's values in both modes (K-033)", () => {
    const dark = applied();
    expect(dark.getPropertyValue("--rcs-mark")).toBe(DARK_CSS["--rcs-mark"]);
    expect(dark.getPropertyValue("--rcs-mark-fg")).toBe(DARK_CSS["--rcs-mark-fg"]);
    const darkPair = contrastRatio(dark.getPropertyValue("--rcs-mark-fg"), dark.getPropertyValue("--rcs-mark"));
    expect(darkPair, `highlight dark (${darkPair.toFixed(2)}:1)`).toBeGreaterThanOrEqual(MIN_TEXT);

    const light: Record<string, string> = {
      "--rcx-color-surface-room": "#ffffff",
      "--rcx-color-surface-tint": "#f2f3f5",
      "--rcx-color-button-background-primary-default": "#156ff5",
      "--rcx-color-button-font-on-primary": "#ffffff",
    };
    applyTheme(document, themeFromVars((name) => light[name] ?? "") as RocketTheme);
    const own = document.documentElement.style;
    expect(own.getPropertyValue("--rcs-mark")).toBe(LIGHT_CSS["--rcs-mark"]);
    expect(own.getPropertyValue("--rcs-mark-fg")).toBe(LIGHT_CSS["--rcs-mark-fg"]);
    const lightPair = contrastRatio(own.getPropertyValue("--rcs-mark-fg"), own.getPropertyValue("--rcs-mark"));
    expect(lightPair, `highlight light (${lightPair.toFixed(2)}:1)`).toBeGreaterThanOrEqual(MIN_TEXT);
  });

  it("the light theme keeps the client's primary tone", () => {
    const light: Record<string, string> = {
      "--rcx-color-surface-room": "#ffffff",
      "--rcx-color-button-background-primary-default": "#156ff5",
      "--rcx-color-button-font-on-primary": "#ffffff",
    };
    applyTheme(document, themeFromVars((name) => light[name] ?? "") as RocketTheme);
    const style = document.documentElement.style;
    expect(style.getPropertyValue("--rcs-accent")).toBe("#156ff5");
    expect(style.getPropertyValue("--rcs-accent-fg")).toBe("#ffffff");
    // The derived border also keeps the old weight in the light theme; in the
    // dark one it is mixed higher (its own test).
    expect(style.getPropertyValue("--rcs-border-strong")).toBe("#a0a2a6");
  });

  it("the derived strong border reaches 3:1 against the surface", () => {
    // The client path derives the border from border and text; in the dark theme
    // it otherwise lies below the threshold for borders.
    const style = applied();
    const border = style.getPropertyValue("--rcs-border-strong");
    const panel = style.getPropertyValue("--rcs-panel");
    const value = contrastRatio(border, panel);
    expect(value, `strong border ${border} against surface ${panel} (${value.toFixed(2)}:1)`).toBeGreaterThanOrEqual(
      MIN_BORDER,
    );
  });

  it("mixed palette: the light step gives way when the client tone lies better", () => {
    // Dark background, light surface: against both surfaces no tone can hold the
    // text threshold. Then the tone with the higher minimum distance applies —
    // here the client's primary tone, not the fixed light step.
    const mixed: Record<string, string> = {
      "--rcx-color-surface-room": "#1f2329",
      "--rcx-color-surface-tint": "#c8ccd4",
      "--rcx-color-button-background-primary-default": "#095ad2",
      "--rcx-color-button-font-on-primary": "#ffffff",
    };
    applyTheme(document, themeFromVars((name) => mixed[name] ?? "") as RocketTheme);
    const style = document.documentElement.style;
    expect(style.getPropertyValue("--rcs-accent")).toBe("#095ad2");
    expect(style.getPropertyValue("--rcs-accent-fg")).toBe("#ffffff");

    // The limit is stated, not calculated away: against a dark background and a
    // light surface no single tone holds 4.5:1. What is chosen is the palette's
    // primary tone; that is exactly the state before this change (2.56:1
    // against the background), so no regression.
    const chosen = style.getPropertyValue("--rcs-accent");
    const surfaces = [style.getPropertyValue("--rcs-bg"), style.getPropertyValue("--rcs-panel")];
    const smallest = Math.min(...surfaces.map((surface) => contrastRatio(chosen, surface)));
    expect(smallest).toBeCloseTo(2.56, 1);
    expect(smallest).toBeLessThan(MIN_TEXT);
  });
});
