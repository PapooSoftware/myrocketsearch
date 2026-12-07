// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The copyright notice in the footer (K-095).
 *
 * The notice under §7(b) AGPLv3 is mandatory and deliberately the same wording
 * independent of language. The test therefore does not hang on the translation
 * but checks the drawn text and the target of the link: same wording in both
 * interface languages, link to the project archive.
 */

import { h, render } from "preact";
import { afterEach, describe, expect, it } from "vitest";
import { Footer } from "../../web/app/panels.tsx";
import { createTranslator } from "../../web/app/i18n.ts";

const REPOSITORY = "https://github.com/PapooSoftware/myrocketsearch";
const NOTICE = "MyRocketSearch by Papoo Software & Media GmbH";

let host: HTMLElement | undefined;

function show(language: string): HTMLElement {
  host = document.createElement("div");
  document.body.appendChild(host);
  render(h(Footer, { t: createTranslator(language), language, status: undefined }), host);
  return host;
}

afterEach(() => {
  if (host !== undefined) {
    render(null, host);
    host.remove();
    host = undefined;
  }
});

describe("Copyright notice in the footer", () => {
  it("names the same wording in both interface languages", () => {
    for (const language of ["de", "en"]) {
      const link = show(language).querySelector(".rcs-footer a");
      expect(link?.textContent, `wording in ${language}`).toBe(NOTICE);
      render(null, host);
      host?.remove();
      host = undefined;
    }
  });

  it("links the notice to the project archive", () => {
    const link = show("de").querySelector(".rcs-footer a");
    expect(link?.getAttribute("href"), "target of the link").toBe(REPOSITORY);
  });
});
