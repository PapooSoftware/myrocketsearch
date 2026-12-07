// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// lang-de-fixture
// Reason: German dictionary texts (setup.*) as data.

/**
 * The status card "Anbindung an Rocket.Chat" (K-037).
 *
 * It shows the stored report and runs a fresh check on a button press. Both are
 * tested here without a service running: the interface is an invented
 * counterpart.
 */

import { h, render } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Api, DoctorReport, StoredDoctorReport } from "../../web/app/api.ts";
import { createTranslator } from "../../web/app/i18n.ts";
import { SetupCheck } from "../../web/app/admin/setup-check.tsx";

const t = createTranslator("de");

const stored: StoredDoctorReport = {
  ok: false,
  checkedAt: "2026-12-03T09:00:00.000Z",
  checks: [
    { id: "rocketchat.script", title: "Loader script registered", ok: true, hint: "Custom_Script_Logged_In loads the loader" },
    { id: "secret.key", title: "Key set", ok: false, hint: "RCSEARCH_SECRET_KEY missing" },
  ],
};

const fresh: DoctorReport = {
  ok: true,
  checkedAt: "2026-12-03T10:00:00.000Z",
  checks: [{ id: "secret.key", title: "Key set", ok: true, hint: "RCSEARCH_SECRET_KEY is set" }],
};

let host: HTMLElement | undefined;

async function flush(): Promise<void> {
  // Preact runs effects in jsdom through a timer: 60 ms cover the effect, the
  // promise and the redraw.
  await new Promise((resolve) => setTimeout(resolve, 60));
}

function api(overrides: Partial<Api> = {}): Api {
  return {
    adminSetupCheck: async () => stored,
    runSetupCheck: async () => fresh,
    ...overrides,
  } as unknown as Api;
}

async function show(fake: Api): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.appendChild(host);
  render(h(SetupCheck, { api: fake, t }), host);
  await flush();
  return host;
}

afterEach(() => {
  if (host !== undefined) {
    render(null, host);
    host.remove();
  }
  host = undefined;
});

describe("SetupCheck", () => {
  it("shows the items of the stored report with their state", async () => {
    const host = await show(api());

    const items = host.querySelectorAll("[data-state]");
    expect(items).toHaveLength(2);
    expect(items[0]?.getAttribute("data-state")).toBe("ok");
    expect(items[1]?.getAttribute("data-state")).toBe("bad");
    expect(host.textContent).toContain("RCSEARCH_SECRET_KEY missing");
  });

  it("shows a hint with its own state and wording (K-096)", async () => {
    const host = await show(
      api({
        adminSetupCheck: async () => ({
          ok: true,
          checkedAt: "2026-12-05T09:00:00.000Z",
          checks: [
            { id: "index.language", title: "Index language", ok: true, warn: true, hint: "could not be read" },
          ],
        }),
      }),
    );

    const item = host.querySelector("[data-state]");
    expect(item?.getAttribute("data-state"), "a hint is neither fine nor broken").toBe("warn");
    expect(host.textContent).toContain("Hinweis");
    expect(host.textContent).toContain("could not be read");
  });

  it("runs a fresh check on a button press and shows it", async () => {
    const runSetupCheck = vi.fn(async () => fresh);
    const host = await show(api({ runSetupCheck }));

    const button = host.querySelector("button");
    expect(button?.textContent).toContain("Erneut prüfen");
    button?.click();
    await flush();

    expect(runSetupCheck).toHaveBeenCalledTimes(1);
    const items = host.querySelectorAll("[data-state]");
    expect(items).toHaveLength(1);
    expect(items[0]?.getAttribute("data-state")).toBe("ok");
    expect(host.textContent).toContain("RCSEARCH_SECRET_KEY is set");
  });

  it("says so when the report cannot be loaded", async () => {
    const host = await show(
      api({
        adminSetupCheck: async () => {
          throw new Error("503");
        },
      }),
    );

    expect(host.textContent).toContain("ließ sich nicht laden");
  });

  it("shows 'not checked yet' as long as no report is there", async () => {
    const host = await show(api({ adminSetupCheck: async () => ({ ok: null, checkedAt: null, checks: [] }) }));

    expect(host.querySelectorAll("[data-state]")).toHaveLength(0);
    expect(host.textContent).toContain("Noch nicht geprüft");
  });
});
