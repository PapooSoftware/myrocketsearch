// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import type { Settings } from "../../src/config/settings.ts";
import type { SetupSetting } from "../../src/setup/apply.ts";
import { runDoctor, type DoctorInput, type DoctorRocketChat } from "../../src/setup/doctor.ts";

const DELIVERY_STATE: Record<string, unknown> = {
  Custom_Script_Logged_In:
    "var s=document.createElement('script');s.src='/rc-search/static/loader.js';s.defer=true;document.head.appendChild(s);",
  Layout_Home_Body: '<div id="rc-search-root"></div>',
  Layout_Home_Custom_Block_Visible: true,
  Language: "de",
  Site_Url: "http://127.0.0.1:3000",
};

function settings(overrides: { host?: string; language?: string } = {}): Settings {
  return {
    server: { basePath: "/rc-search", host: overrides.host ?? "127.0.0.1", port: 8080, frameAncestors: [], trustProxy: [] },
    index: { alias: "rcsearch-messages", language: overrides.language ?? "de" },
  } as unknown as Settings;
}

function rocketChat(values: Record<string, unknown> = DELIVERY_STATE): DoctorRocketChat {
  return {
    async getSetting(id: string): Promise<SetupSetting> {
      return id in values ? { found: true, value: values[id] } : { found: false };
    },
    async me() {
      return { ok: true, username: "mrs-admin", roles: ["admin", "user"] };
    },
  };
}

function input(overrides: Partial<DoctorInput> = {}): DoctorInput {
  return {
    settings: settings(),
    env: { RCSEARCH_SECRET_KEY: "x".repeat(64) },
    loaderUrl: "http://127.0.0.1:8190/rc-search/static/loader.js",
    rocketchat: rocketChat(),
    mongoReadable: async () => ({ ok: true, detail: "228 rooms read" }),
    openSearchReachable: async () => ({ ok: true }),
    aliasHolders: async () => ["rcsearch-messages-v4"],
    loaderFetch: async () => ({ status: 200, body: "const NAV_BUTTON_CLASS = 'rc-search-nav';" }),
    builtLanguage: async () => "de",
    now: () => new Date("2026-12-03T10:00:00.000Z"),
    ...overrides,
  };
}

function check(report: Awaited<ReturnType<typeof runDoctor>>, id: string) {
  const found = report.checks.find((entry) => entry.id === id);
  if (!found) throw new Error(`Check ${id} is missing from the report: ${report.checks.map((entry) => entry.id).join(", ")}`);
  return found;
}

describe("runDoctor", () => {
  it("reports every point as green or red with a hint", async () => {
    const report = await runDoctor(input());

    expect(report.ok).toBe(true);
    expect(report.checkedAt).toBe("2026-12-03T10:00:00.000Z");
    expect(report.checks).toHaveLength(13);
    for (const entry of report.checks) {
      expect(entry.ok, `${entry.id} should be green: ${entry.hint}`).toBe(true);
      expect(entry.title.length, `${entry.id} needs a title`).toBeGreaterThan(0);
      expect(entry.hint.length, `${entry.id} needs a hint`).toBeGreaterThan(0);
    }
  });

  it("reports a missing anchor as red and names the way back", async () => {
    const values = { ...DELIVERY_STATE, Layout_Home_Body: "<div>something else</div>" };
    const report = await runDoctor(input({ rocketchat: rocketChat(values) }));

    const anchor = check(report, "rocketchat.anchor");
    expect(anchor.ok).toBe(false);
    expect(anchor.hint).toContain("setup");
    expect(report.ok).toBe(false);
  });

  it("reports a missing key as red", async () => {
    const report = await runDoctor(input({ env: {} }));
    const key = check(report, "secret.key");

    expect(key.ok).toBe(false);
    expect(key.hint).toContain("RCSEARCH_SECRET_KEY");
  });

  it("rates a binding to the loopback address as green", async () => {
    // The earlier version expected green for 0.0.0.0 as well; that is now bound
    // to a known proxy (finding of the cold review, W5). The two 0.0.0.0 cases
    // are covered by the block "Site-URL and bind address" below.
    const report = await runDoctor(input({ settings: settings({ host: "127.0.0.1" }) }));
    const bind = check(report, "server.bind");

    expect(bind.ok).toBe(true);
    expect(bind.hint).toContain("127.0.0.1");
  });

  it("rates a binding to a fixed foreign address as red", async () => {
    const report = await runDoctor(input({ settings: settings({ host: "10.1.2.3" }) }));
    expect(check(report, "server.bind").ok).toBe(false);
  });

  it("compares the site URL only by the host name", async () => {
    // The service sits behind the proxy: port and path differ, the host does not.
    const values = { ...DELIVERY_STATE, Site_Url: "http://127.0.0.1:3000" };
    const report = await runDoctor(input({ rocketchat: rocketChat(values) }));

    expect(check(report, "server.siteUrl").ok).toBe(true);
  });

  it("rates a differing host of the site URL as red", async () => {
    const values = { ...DELIVERY_STATE, Site_Url: "https://chat.example.org" };
    const report = await runDoctor(input({ rocketchat: rocketChat(values) }));

    expect(check(report, "server.siteUrl").ok).toBe(false);
  });

  it("keeps checking the other points when the administrative access is missing", async () => {
    const report = await runDoctor(
      input({ rocketchat: null, rocketchatError: "Login failed (401)" }),
    );

    const script = check(report, "rocketchat.script");
    expect(script.ok).toBe(false);
    expect(script.hint).toContain("401");
    expect(check(report, "mongo.readable").ok).toBe(true);
    expect(check(report, "loader.reachable").ok).toBe(true);
  });

  it("rates an empty instance language as read, not as missing", async () => {
    // 8.9 returns the empty value for Language as long as nobody has set an
    // instance language; the interface then follows the account setting.
    // Measured in the fresh test on 03.12.2026.
    const values = { ...DELIVERY_STATE, Language: "" };
    const report = await runDoctor(input({ rocketchat: rocketChat(values) }));

    const language = check(report, "rocketchat.language");
    expect(language.ok).toBe(true);
    expect(language.hint).toContain("account setting");
  });

  it("reports an unreachable loader as red", async () => {
    const report = await runDoctor(input({ loaderFetch: async () => ({ status: 404, body: "" }) }));
    expect(check(report, "loader.reachable").ok).toBe(false);
  });

  it("reports an alias without a holder as red", async () => {
    const report = await runDoctor(input({ aliasHolders: async () => [] }));
    expect(check(report, "opensearch.alias").ok).toBe(false);
  });

  it("removes credentials from an OpenSearch error before the hint", async () => {
    // The report is readable through the admin area; the error text of the
    // client carries the connection string (user:password@).
    const report = await runDoctor(
      input({
        aliasHolders: async () => {
          throw new Error("ConnectionError: HEAD https://mrs-admin:MRS-Testpasswort-2026!@127.0.0.1:9200");
        },
      }),
    );

    const alias = check(report, "opensearch.alias");
    expect(alias.ok).toBe(false);
    expect(alias.hint, "the password must not reach the report").not.toContain("MRS-Testpasswort-2026!");
    expect(alias.hint).toContain("//***@");
  });
});

describe("runDoctor: language of index and instance (K-096)", () => {
  it("notes in yellow when the instance speaks another language than the index", async () => {
    // A hint, not an error: whether the messages are German is a question about
    // the installation, not a defect the service can prove.
    const values = { ...DELIVERY_STATE, Language: "de" };
    const report = await runDoctor(
      input({ settings: settings({ language: "en" }), rocketchat: rocketChat(values), builtLanguage: async () => "en" }),
    );
    const language = check(report, "rocketchat.language");

    expect(language.ok, "a hint leaves the point green").toBe(true);
    expect(language.warn).toBe(true);
    expect(language.hint).toContain("RCSEARCH_INDEX_LANGUAGE=de");
    expect(report.ok, "a hint does not turn the report red").toBe(true);
  });

  it("says nothing when instance and index name the same profile", async () => {
    const values = { ...DELIVERY_STATE, Language: "de" };
    const report = await runDoctor(input({ settings: settings({ language: "de" }), rocketchat: rocketChat(values) }));
    const language = check(report, "rocketchat.language");

    expect(language.warn).toBeUndefined();
    expect(language.hint).toContain("de");
  });

  it("does not warn when the instance names no language but the index is German", async () => {
    // An empty instance language is the normal state on 8.9 and says nothing
    // about the messages; counting it as "en" would warn on every German install.
    const values = { ...DELIVERY_STATE, Language: "" };
    const report = await runDoctor(input({ settings: settings({ language: "de" }), rocketchat: rocketChat(values) }));
    const language = check(report, "rocketchat.language");

    expect(language.ok).toBe(true);
    expect(language.warn).toBeUndefined();
  });

  it("notes in yellow when the alias serves more than one index", async () => {
    // A manually added second index makes "the language of the index" ambiguous;
    // a red point would claim a defect that is not certain.
    const report = await runDoctor(
      input({
        settings: settings({ language: "en" }),
        aliasHolders: async () => ["rcsearch-messages-v3", "rcsearch-messages-v4"],
        builtLanguage: async () => "de",
      }),
    );
    const built = check(report, "index.language");

    expect(built.ok).toBe(true);
    expect(built.warn).toBe(true);
    expect(built.hint).toContain("several");
  });

  it("reports a built index with another profile as a red point naming the rebuild", async () => {
    const report = await runDoctor(input({ settings: settings({ language: "en" }), builtLanguage: async () => "de" }));
    const built = check(report, "index.language");

    expect(built.ok).toBe(false);
    expect(built.hint).toContain("rebuild");
    expect(built.hint).toContain("de");
    expect(built.hint).toContain("en");
    expect(report.ok).toBe(false);
  });

  it("stays green when the index carries the configured profile", async () => {
    const report = await runDoctor(input({ settings: settings({ language: "en" }), builtLanguage: async () => "en" }));
    const built = check(report, "index.language");

    expect(built.ok).toBe(true);
    expect(built.warn).toBeUndefined();
    expect(built.hint).toContain("en");
  });

  it("notes in yellow when the profile of the index cannot be read", async () => {
    // An unreadable mapping is no statement about the language; calling it red
    // would be an alarm without a finding.
    const report = await runDoctor(input({ builtLanguage: async () => undefined }));
    const built = check(report, "index.language");

    expect(built.ok).toBe(true);
    expect(built.warn).toBe(true);
    expect(built.hint.length).toBeGreaterThan(0);
  });

  it("notes in yellow when the built profile cannot be read because OpenSearch fails", async () => {
    const report = await runDoctor(
      input({
        builtLanguage: async () => {
          throw new Error("connect ECONNREFUSED 127.0.0.1:9200");
        },
      }),
    );
    const built = check(report, "index.language");

    expect(built.ok).toBe(true);
    expect(built.warn).toBe(true);
  });
});

describe("runDoctor: site URL and bind address with a clear condition", () => {
  it("reports the site URL as red as long as the address of the browser is missing", async () => {
    // Finding of the cold review: without RCSEARCH_LOADER_URL the check compared
    // the instance address with itself and reported green — a tautology.
    const report = await runDoctor(input({ loaderUrl: "" }));
    const siteUrl = check(report, "server.siteUrl");

    expect(siteUrl.ok).toBe(false);
    expect(siteUrl.hint).toContain("RCSEARCH_LOADER_URL");
  });

  it("rates the binding to all interfaces without a known proxy as red", async () => {
    // Finding: 0.0.0.0 counted as green unconditionally, although only the port
    // release shields it — which the service cannot see.
    const report = await runDoctor(
      input({
        settings: settings({ host: "0.0.0.0" }),
        env: { RCSEARCH_SECRET_KEY: "x".repeat(64), RCSEARCH_TRUST_PROXY: "" },
      }),
    );
    const bind = check(report, "server.bind");

    expect(bind.ok).toBe(false);
    expect(bind.hint).toContain("RCSEARCH_TRUST_PROXY");
  });

  it("rates the binding to all interfaces with a known proxy as green", async () => {
    const report = await runDoctor(
      input({
        settings: settings({ host: "0.0.0.0" }),
        env: { RCSEARCH_SECRET_KEY: "x".repeat(64), RCSEARCH_TRUST_PROXY: "loopback" },
      }),
    );
    expect(check(report, "server.bind").ok).toBe(true);
  });
});
