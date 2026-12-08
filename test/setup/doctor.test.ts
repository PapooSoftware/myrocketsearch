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
  First_Channel_After_Login: "",
};

/** The bundle the browser receives, in the shape measured on 8.9.1. */
function bundleOf(field: string): string {
  return [
    "",
    "",
    "// Custom_Script_Logged_Out",
    "window.addEventListener('Custom_Script_Logged_Out', function() {",
    "\t//Add your script",
    "})",
    "",
    "",
    "// Custom_Script_Logged_In",
    "window.addEventListener('Custom_Script_Logged_In', function() {",
    `\t${field}`,
    "})",
  ].join("\n");
}

const BUNDLE = bundleOf(DELIVERY_STATE.Custom_Script_Logged_In as string);
const BUNDLE_BYTES = Buffer.byteLength(BUNDLE, "utf8");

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
    env: { RCSEARCH_SECRET_KEY: "x".repeat(64), RCSEARCH_TRUST_PROXY: "10.99.0.9" },
    loaderUrl: "http://127.0.0.1:8190/rc-search/static/loader.js",
    rocketchat: rocketChat(),
    mongoReadable: async () => ({ ok: true, detail: "228 rooms read" }),
    openSearchReachable: async () => ({ ok: true }),
    aliasHolders: async () => ["rcsearch-messages-v4"],
    loaderFetch: async () => ({ status: 200, body: "const NAV_BUTTON_CLASS = 'rc-search-nav';" }),
    builtLanguage: async () => "de",
    servedScripts: async () => ({ ok: true, contentLength: BUNDLE_BYTES, byteLength: BUNDLE_BYTES, complete: true, text: BUNDLE }),
    proxyAddress: async () => ({ checked: true, address: "10.99.0.9", network: "mrs_default" }),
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
    expect(report.checks).toHaveLength(16);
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

describe("runDoctor: what the browser actually receives (P4)", () => {
  it("is green when the bundle arrives complete, parses and carries the loader", async () => {
    const report = await runDoctor(input());
    const bundle = check(report, "rocketchat.bundle");

    expect(bundle.ok).toBe(true);
    expect(bundle.hint).toContain(`${BUNDLE_BYTES} bytes`);
  });

  it("names the field and the bytes a character outside ASCII costs", async () => {
    // 8.9 announces the bundle's Content-Length as the number of UTF-16 code
    // units, so 24 umlauts make it 24 bytes short. The field says exactly how
    // many — no HTTP answer and no parser luck needed. A served bundle that is
    // still complete means the entry is newer than what Rocket.Chat serves: a
    // hint to restart, not a red point.
    const field = `(function(){${DELIVERY_STATE.Custom_Script_Logged_In as string}})();\n// ${"ä".repeat(24)}`; // lang-de
    const values = { ...DELIVERY_STATE, Custom_Script_Logged_In: field };
    const report = await runDoctor(input({ rocketchat: rocketChat(values) }));
    const bundle = check(report, "rocketchat.bundle");

    expect(bundle.ok, "the served file is complete right now").toBe(true);
    expect(bundle.warn).toBe(true);
    expect(bundle.hint).toContain("Custom_Script_Logged_In");
    expect(bundle.hint).toContain("24 bytes");
    expect(bundle.hint).toContain("ASCII");
    expect(bundle.hint).toContain("Restart");
  });

  it("reports the shortfall as red when the served bundle is damaged", async () => {
    // A field with characters outside ASCII that the bundle already reflects: the
    // measured file is cut, so the operator needs the escape, not a restart.
    const field = `(function(){${DELIVERY_STATE.Custom_Script_Logged_In as string}})();\n// ${"ä".repeat(24)}`; // lang-de
    const values = { ...DELIVERY_STATE, Custom_Script_Logged_In: field };
    const without = bundleOf("//Add your script");
    const report = await runDoctor(
      input({
        rocketchat: rocketChat(values),
        servedScripts: async () => ({
          ok: true,
          contentLength: Buffer.byteLength(without, "utf8"),
          byteLength: Buffer.byteLength(without, "utf8"),
          complete: true,
          text: without,
        }),
      }),
    );
    const bundle = check(report, "rocketchat.bundle");

    expect(bundle.ok).toBe(false);
    expect(bundle.hint).toContain("24 bytes");
    expect(report.ok).toBe(false);
  });

  it("reports an answer that ends before its announced length as red", async () => {
    // A proxy that shortens the answer: the body ends 24 bytes early, the browser
    // gets an incomplete file.
    const report = await runDoctor(
      input({ servedScripts: async () => ({ ok: true, contentLength: BUNDLE_BYTES + 24, byteLength: BUNDLE_BYTES, complete: true, text: BUNDLE }) }),
    );
    const bundle = check(report, "rocketchat.bundle");

    expect(bundle.ok).toBe(false);
    expect(bundle.hint).toContain("24");
    expect(bundle.hint).toContain("difference");
    expect(report.ok).toBe(false);
  });

  it("reports a bundle that does not parse as red and names the parse error", async () => {
    const cut = `${BUNDLE.slice(0, BUNDLE.lastIndexOf("})"))}`;
    const report = await runDoctor(
      input({
        servedScripts: async () => ({ ok: true, contentLength: Buffer.byteLength(cut, "utf8"), byteLength: Buffer.byteLength(cut, "utf8"), complete: true, text: cut }),
      }),
    );
    const bundle = check(report, "rocketchat.bundle");

    expect(bundle.ok).toBe(false);
    expect(bundle.hint.toLowerCase()).toContain("parse");
  });

  it("reports a bundle without the loader as red", async () => {
    const without = bundleOf("//Add your script");
    const report = await runDoctor(
      input({
        servedScripts: async () => ({
          ok: true,
          contentLength: Buffer.byteLength(without, "utf8"),
          byteLength: Buffer.byteLength(without, "utf8"),
          complete: true,
          text: without,
        }),
      }),
    );
    const bundle = check(report, "rocketchat.bundle");

    expect(bundle.ok).toBe(false);
    expect(bundle.hint).toContain("/rc-search/static/loader.js");
  });

  it("reports an answer that ended early without a length as red", async () => {
    // A chunked answer that ends mid-body: no Content-Length to compare, and a
    // prefix can still parse and name the loader — so completeness has to be part
    // of the check.
    const report = await runDoctor(
      input({ servedScripts: async () => ({ ok: true, byteLength: 120, complete: false, text: BUNDLE }) }),
    );
    const bundle = check(report, "rocketchat.bundle");

    expect(bundle.ok).toBe(false);
    expect(bundle.hint).toContain("ended before the body was complete");
  });

  it("reports an unreachable bundle as red with the reason", async () => {    const report = await runDoctor(input({ servedScripts: async () => ({ ok: false, hint: "Rocket.Chat answered 502 under http://rocketchat:3000/home" }) }));
    const bundle = check(report, "rocketchat.bundle");

    expect(bundle.ok).toBe(false);
    expect(bundle.hint).toContain("502");
  });

  it("notes in yellow when the loader stands behind the operator's script", async () => {
    // The 1.0.0-1.0.2 shape: the loader was appended. The setting still looks
    // right, but one throwing statement above it kills the magnifier — a hint,
    // because without a throwing statement it works.
    const values = {
      ...DELIVERY_STATE,
      Custom_Script_Logged_In: `defaultUserLanguage();\n(function(){${DELIVERY_STATE.Custom_Script_Logged_In as string}})();`,
    };
    const report = await runDoctor(input({ rocketchat: rocketChat(values) }));
    const script = check(report, "rocketchat.script");

    expect(script.ok).toBe(true);
    expect(script.warn).toBe(true);
    expect(script.hint).toContain("front");
    expect(report.ok).toBe(true);
  });

  it("says nothing extra when the loader already stands in front", async () => {
    const values = {
      ...DELIVERY_STATE,
      Custom_Script_Logged_In: `(function(){${DELIVERY_STATE.Custom_Script_Logged_In as string}})();\ndefaultUserLanguage();`,
    };
    const report = await runDoctor(input({ rocketchat: rocketChat(values) }));

    expect(check(report, "rocketchat.script").warn).toBeUndefined();
  });
});

describe("runDoctor: trust proxy against the proxy container (P7)", () => {
  it("is green when the configured address is the proxy's address in the network", async () => {
    const report = await runDoctor(input());
    const proxy = check(report, "server.trustProxy");

    expect(proxy.ok).toBe(true);
    expect(proxy.warn).toBeUndefined();
    expect(proxy.hint).toContain("10.99.0.9");
  });

  it("notes in yellow when the proxy got another address", async () => {
    // Apache as a container in the Rocket.Chat network got a new IP on the next
    // `docker compose up`: loopback names no proxy at all from inside the network.
    const report = await runDoctor(
      input({
        env: { RCSEARCH_SECRET_KEY: "x".repeat(64), RCSEARCH_TRUST_PROXY: "loopback" },
        proxyAddress: async () => ({ checked: true, address: "10.99.0.5", network: "rocketchat_internal" }),
      }),
    );
    const proxy = check(report, "server.trustProxy");

    expect(proxy.ok).toBe(true);
    expect(proxy.warn).toBe(true);
    expect(proxy.hint).toContain("10.99.0.5");
    expect(report.ok).toBe(true);
  });

  it("notes in yellow when the socket does not let it look", async () => {
    const report = await runDoctor(
      input({ proxyAddress: async () => ({ checked: false, hint: "the Docker socket is not mounted" }) }),
    );
    const proxy = check(report, "server.trustProxy");

    expect(proxy.ok).toBe(true);
    expect(proxy.warn).toBe(true);
    expect(proxy.hint).toContain("socket");
  });

  it("matches an address that carries a prefix", async () => {
    // 1.0.2's install guide suggested `172.18.0.2/32`; that is the same side.
    const report = await runDoctor(
      input({ env: { RCSEARCH_SECRET_KEY: "x".repeat(64), RCSEARCH_TRUST_PROXY: "10.99.0.9/32" } }),
    );
    const proxy = check(report, "server.trustProxy");

    expect(proxy.ok).toBe(true);
    expect(proxy.warn).toBeUndefined();
  });

  it("accepts a range that contains the proxy", async () => {
    // docs/config.md allows a range instead of a single address; a match must not
    // be reported as "the proxy got another address".
    const report = await runDoctor(
      input({ env: { RCSEARCH_SECRET_KEY: "x".repeat(64), RCSEARCH_TRUST_PROXY: "10.99.0.0/24" } }),
    );
    const proxy = check(report, "server.trustProxy");

    expect(proxy.ok).toBe(true);
    expect(proxy.warn).toBeUndefined();
    expect(proxy.hint).toContain("names it");
  });

  it("notes a range that is wider than the proxy needs", async () => {
    for (const [range, width] of [["10.99.0.0/16", "/16"], ["10.0.0.0/8", "/8"]]) {
      const report = await runDoctor(
        input({ env: { RCSEARCH_SECRET_KEY: "x".repeat(64), RCSEARCH_TRUST_PROXY: range } }),
      );
      const proxy = check(report, "server.trustProxy");

      expect(proxy.ok, `${range} is the same side`).toBe(true);
      expect(proxy.warn, `${range} is wider than needed`).toBe(true);
      expect(proxy.hint).toContain(width);
    }
  });

  it("calls a prefix that cannot exist what it is", async () => {
    for (const value of ["10.99.0.9/33", "10.99.0.9/-1"]) {
      const report = await runDoctor(
        input({ env: { RCSEARCH_SECRET_KEY: "x".repeat(64), RCSEARCH_TRUST_PROXY: value } }),
      );
      const proxy = check(report, "server.trustProxy");

      expect(proxy.ok, value).toBe(true);
      expect(proxy.warn, value).toBe(true);
      expect(proxy.hint, value).toContain("no address or network");
    }
  });

  it("lets the narrowest entry decide", async () => {
    // A wide range beside the exact address is the operator hedging, not a fault.
    const report = await runDoctor(
      input({ env: { RCSEARCH_SECRET_KEY: "x".repeat(64), RCSEARCH_TRUST_PROXY: "10.0.0.0/8, 10.99.0.9" } }),
    );
    const proxy = check(report, "server.trustProxy");

    expect(proxy.ok).toBe(true);
    expect(proxy.warn).toBeUndefined();
  });

  it("names a web-publishing container it cannot recognise instead of claiming there is none", async () => {
    // The probe cannot see the container's role: it must not assert that no
    // container publishes a web port while one does.
    const report = await runDoctor(
      input({
        env: { RCSEARCH_SECRET_KEY: "x".repeat(64), RCSEARCH_TRUST_PROXY: "10.0.3.7" },
        proxyAddress: async () => ({ checked: true, network: "mrs_default", unknown: ["mrs-pangolin-1"] }),
      }),
    );
    const proxy = check(report, "server.trustProxy");

    expect(proxy.ok).toBe(true);
    expect(proxy.warn).toBe(true);
    expect(proxy.hint).toContain("mrs-pangolin-1");
    expect(proxy.hint).not.toContain("No container");
  });

  it("is green with loopback when no container in the network publishes a web port", async () => {    // A proxy on the host: the request arrives from the loopback address.
    const report = await runDoctor(
      input({
        env: { RCSEARCH_SECRET_KEY: "x".repeat(64), RCSEARCH_TRUST_PROXY: "loopback" },
        proxyAddress: async () => ({ checked: true, network: "mrs_default" }),
      }),
    );
    const proxy = check(report, "server.trustProxy");

    expect(proxy.ok).toBe(true);
    expect(proxy.warn).toBeUndefined();
  });
});

describe("runDoctor: First_Channel_After_Login (P8)", () => {
  it("notes in yellow that a fresh login lands in a channel, not on the home page", async () => {
    const values = { ...DELIVERY_STATE, First_Channel_After_Login: "willkommen" };
    const report = await runDoctor(input({ rocketchat: rocketChat(values) }));
    const first = check(report, "rocketchat.firstChannel");

    expect(first.ok).toBe(true);
    expect(first.warn).toBe(true);
    expect(first.hint).toContain("willkommen");
    expect(first.hint).toContain("home");
    expect(report.ok, "a setting the operator chose is no defect").toBe(true);
  });

  it("says nothing when the setting is empty", async () => {
    const report = await runDoctor(input());
    const first = check(report, "rocketchat.firstChannel");

    expect(first.ok).toBe(true);
    expect(first.warn).toBeUndefined();
  });

  it("keeps control characters of the setting out of the report", async () => {
    // The report is printed to a terminal and stored in the administration; a CR
    // or ESC in a channel name would rewrite the line it appears on.
    const values = { ...DELIVERY_STATE, First_Channel_After_Login: "will\u001bkommen\r" };
    const report = await runDoctor(input({ rocketchat: rocketChat(values) }));
    const first = check(report, "rocketchat.firstChannel");

    expect(first.hint).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(first.hint).toContain("willkommen");
  });
});
