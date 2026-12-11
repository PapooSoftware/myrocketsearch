// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Focus without the accent colour (Carsten, 11.12.2026: the blue highlighting
 * frame has to go).
 *
 * No rule of a focus or open state may paint its frame in the accent or its
 * soft step: not the border of the search field and the popover field, not the
 * open select, not the outline of a keyboard focus. The keyboard focus itself
 * stays visible (WCAG 2.4.7) — in the neutral muted step instead of blue.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../../web/app/style.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

interface Rule {
  selector: string;
  body: string;
}

function rules(source: string): Rule[] {
  const found: Rule[] = [];
  const pattern = /([^{}]+)\{([^{}]*)\}/g;
  for (const match of source.matchAll(pattern)) {
    found.push({ selector: match[1]!.trim(), body: match[2]! });
  }
  return found;
}

const FRAME = /^\s*(border(-color)?|box-shadow|outline(-color)?)\s*:/;

function frameDeclarations(rule: Rule): string[] {
  return rule.body
    .split(";")
    .map((declaration) => declaration.trim())
    .filter((declaration) => FRAME.test(declaration));
}

describe("focus without the accent colour", () => {
  const all = rules(css);
  const focusRules = all.filter((rule) => /:focus(-visible|-within)?\b|chip--open/.test(rule.selector));

  it("finds the focus rules it guards", () => {
    expect(focusRules.length).toBeGreaterThanOrEqual(8);
  });

  it("paints no focus or open frame in the accent or its soft step", () => {
    const blue = focusRules.flatMap((rule) =>
      frameDeclarations(rule)
        .filter((declaration) => /var\(--rcs-(accent|soft)\)/.test(declaration))
        .map((declaration) => `${rule.selector} { ${declaration} }`),
    );
    expect(blue).toEqual([]);
  });

  it("keeps a visible keyboard focus in the neutral step", () => {
    const global = all.find((rule) => rule.selector === ":focus-visible");
    expect(global?.body).toMatch(/outline:\s*2px solid var\(--rcs-muted\)/);
  });

  it("draws no second frame inside the search field's box", () => {
    // The box shows the focus (.rcs-qbox:focus-within); an outline of the field
    // inside it drew a second frame within the first (seen 11.12.2026).
    const inner = all.find((rule) => rule.selector === ".rcs-qbox .rcs-input:focus-visible");
    expect(inner?.body).toMatch(/outline:\s*none/);
  });
});
