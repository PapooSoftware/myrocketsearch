// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Theme coupling: the results page adopts the palette that Rocket.Chat set in the
 * parent document. What is checked are the pure parts (reading, classifying
 * light/dark, applying) without a browser; the running switch is checked by
 * `own/e2e/ui-nacharbeit.spec.ts`.
 */

import { afterEach, describe, expect, it } from "vitest";
import {
  applyTheme,
  clearTheme,
  followParentTheme,
  luminanceOf,
  themeFromDocument,
  themeFromVars,
  type RocketTheme,
} from "../../web/app/theme.ts";

const LIGHT: Record<string, string> = {
  "--rcx-color-surface-room": "#ffffff",
  "--rcx-color-surface-tint": "#f7f8fa",
  "--rcx-color-stroke-light": "#cbced1",
  "--rcx-color-font-default": "#2f343d",
  "--rcx-color-font-secondary-info": "#6c737a",
  "--rcx-color-button-background-primary-default": "#156ff5",
  "--rcx-color-button-font-on-primary": "#ffffff",
  "--body-font-family": "-apple-system,blinkmacsystemfont,'Segoe UI'",
};

const DARK: Record<string, string> = {
  "--rcx-color-surface-room": "#1f2329",
  "--rcx-color-surface-tint": "#1f2329",
  "--rcx-color-stroke-light": "#404754",
  "--rcx-color-font-default": "#f2f3f5",
  "--rcx-color-font-secondary-info": "#a2a8b0",
  "--rcx-color-button-background-primary-default": "#095ad2",
  "--rcx-color-button-font-on-primary": "#ffffff",
  "--body-font-family": "-apple-system,blinkmacsystemfont,'Segoe UI'",
};

function reader(values: Record<string, string>): (name: string) => string {
  return (name) => values[name] ?? "";
}

afterEach(() => {
  document.documentElement.removeAttribute("style");
});

describe("Theme from the Rocket.Chat palette", () => {
  it("reads the light theme including surface, font and primary colour", () => {
    const theme = themeFromVars(reader(LIGHT));
    expect(theme).toEqual<RocketTheme>({
      mode: "light",
      background: "#ffffff",
      panel: "#f7f8fa",
      border: "#cbced1",
      foreground: "#2f343d",
      muted: "#6c737a",
      accent: "#156ff5",
      accentForeground: "#ffffff",
      fontFamily: "-apple-system,blinkmacsystemfont,Segoe UI",
    });
  });

  it("recognises the dark theme by the dark surface", () => {
    const theme = themeFromVars(reader(DARK));
    expect(theme?.mode).toBe("dark");
    expect(theme?.background).toBe("#1f2329");
    expect(theme?.accent).toBe("#095ad2");
  });

  it("without a surface colour there is no statement — then the system applies", () => {
    // Standalone or foreign origin: no palette, no override.
    expect(themeFromVars(() => "")).toBeUndefined();
    expect(themeFromVars(reader({ "--rcx-color-surface-room": "not-a-colour" }))).toBeUndefined();
  });

  it("fills in missing values without losing the surface", () => {
    const theme = themeFromVars(reader({ "--rcx-color-surface-room": "rgb(31, 35, 41)" }));
    expect(theme?.mode).toBe("dark");
    expect(theme?.panel).toBe("rgb(31, 35, 41)");
    expect(theme?.accent).toBe("#1565c0");
  });

  it("discards values that are no colour instead of adopting them", () => {
    // The palette comes from the parent document. A url(...) or a string there may
    // not land as the value of our own variable.
    const theme = themeFromVars(
      reader({
        "--rcx-color-surface-room": "#ffffff",
        "--rcx-color-surface-tint": "url(https://foreign.example/x)",
        "--rcx-color-font-default": "expression(alert(1))",
        "--rcx-color-button-background-primary-default": "var(--evil)",
      }),
    );
    expect(theme?.panel).toBe("#ffffff");
    expect(theme?.foreground).toBe("#1c1c1e");
    expect(theme?.accent).toBe("#1565c0");
  });

  it("separates light and dark by brightness, not by origin", () => {
    expect(luminanceOf("#ffffff")).toBeCloseTo(1, 5);
    expect(luminanceOf("#1f2329")).toBeLessThan(0.18);
    expect(luminanceOf("rgb(255, 255, 255)")).toBeCloseTo(1, 5);
    expect(luminanceOf("not-a-colour")).toBeUndefined();
  });

  it("sets the page's variables and the colour scheme", () => {
    applyTheme(document, themeFromVars(reader(DARK)) as RocketTheme);
    const root = document.documentElement;
    expect(root.style.getPropertyValue("--rcs-bg")).toBe("#1f2329");
    expect(root.style.getPropertyValue("--rcs-fg")).toBe("#f2f3f5");
    // In the dark the light step applies (K-021), not the client's primary tone.
    expect(root.style.getPropertyValue("--rcs-accent")).toBe("#8ab7ff");
    expect(root.style.getPropertyValue("--rcs-accent-fg")).toBe("#08111c");
    expect(root.style.getPropertyValue("--rcs-font")).toContain("Segoe UI");
    expect(root.style.colorScheme).toBe("dark");
  });

  it("reads the palette at the body of the document handed in", () => {
    document.body.style.setProperty("--rcx-color-surface-room", "#1f2329");
    document.body.style.setProperty("--rcx-color-surface-tint", "#1f2329");
    try {
      expect(themeFromDocument(document)?.mode).toBe("dark");
    } finally {
      document.body.removeAttribute("style");
    }
  });

  it("takes the set variables back when no palette is there any more", () => {
    applyTheme(document, themeFromVars(reader(DARK)) as RocketTheme);
    expect(document.documentElement.style.getPropertyValue("--rcs-bg")).toBe("#1f2329");

    clearTheme(document);
    expect(document.documentElement.style.getPropertyValue("--rcs-bg")).toBe("");
    expect(document.documentElement.style.getPropertyValue("--rcs-accent")).toBe("");
    expect(document.documentElement.style.colorScheme).toBe("");
  });

  it("subscribes and unsubscribes without a parent frame, without effect", () => {
    // jsdom: window.parent === window — exactly the standalone case.
    const stop = followParentTheme(document, window);
    expect(typeof stop).toBe("function");
    expect(() => stop()).not.toThrow();
    expect(document.documentElement.style.getPropertyValue("--rcs-bg")).toBe("");
  });
});

describe("derived tones", () => {
  it("mix surface, border and hint from the palette read", () => {
    // Without these tones, segment, tags and keycaps would stay light in the
    // client's dark theme, because the stylesheet knows only the standalone case.
    applyTheme(document, themeFromVars(reader(DARK)) as RocketTheme);
    const style = document.documentElement.style;
    expect(style.getPropertyValue("--rcs-panel-2")).toMatch(/^#[0-9a-f]{6}$/);
    expect(style.getPropertyValue("--rcs-border-strong")).toMatch(/^#[0-9a-f]{6}$/);
    expect(style.getPropertyValue("--rcs-hint")).toMatch(/^#[0-9a-f]{6}$/);
    expect(style.getPropertyValue("--rcs-panel-2")).not.toBe(style.getPropertyValue("--rcs-panel"));
    expect(style.getPropertyValue("--rcs-border-strong")).not.toBe(style.getPropertyValue("--rcs-border"));
  });

  it("takes the derived tones back too", () => {
    applyTheme(document, themeFromVars(reader(DARK)) as RocketTheme);
    clearTheme(document);
    for (const name of ["--rcs-panel-2", "--rcs-border-strong", "--rcs-hint", "--rcs-mark", "--rcs-mark-fg"]) {
      expect(document.documentElement.style.getPropertyValue(name), name).toBe("");
    }
  });
});
