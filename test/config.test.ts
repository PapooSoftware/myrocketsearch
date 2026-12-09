// SPDX-License-Identifier: AGPL-3.0-only

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decryptSecret, encryptSecret } from "../src/config/secrets.ts";
import { loadSettings, lockedKeys, readSettingValue, saveSetting, searchConfig, sectionOf, validateSetting } from "../src/config/settings.ts";
import { readFileSync } from "node:fs";
import { INFRA_KEYS, isInfraKey, SETTINGS, SETTINGS_BY_KEY } from "../src/config/schema.ts";
import { MemoryStore, openSqliteStore } from "../src/config/store.ts";

describe("index.language (K-096)", () => {
  it("defaults to en and keeps the profile of a language code", () => {
    expect(loadSettings({}, new MemoryStore()).index.language).toBe("en");
    expect(loadSettings({ RCSEARCH_INDEX_LANGUAGE: "de" }, new MemoryStore()).index.language).toBe("de");
    expect(loadSettings({ RCSEARCH_INDEX_LANGUAGE: "en-GB" }, new MemoryStore()).index.language).toBe("en");
  });

  it("an unprepared language becomes the neutral profile", () => {
    expect(loadSettings({ RCSEARCH_INDEX_LANGUAGE: "fr" }, new MemoryStore()).index.language).toBe("neutral");
  });

  it("a value that is no language code stops the start", () => {
    expect(() => loadSettings({ RCSEARCH_INDEX_LANGUAGE: "xx!" }, new MemoryStore())).toThrow(
      /RCSEARCH_INDEX_LANGUAGE/,
    );
  });

  it("is an infrastructure setting: changeable through the environment only", () => {
    expect(isInfraKey("index.language")).toBe(true);
  });

  it("a stored value from before the change cannot keep the service from starting", () => {
    // Until K-096 the setting was writable and unvalidated: a stored "deutsch"
    // must not block the start, and it cannot be cleared through the
    // administration any more (the key is infrastructure-only now).
    const store = new MemoryStore();
    store.set("index.language", "deutsch");
    expect(loadSettings({}, store).index.language).toBe("en");
  });
});

describe("loadSettings", () => {
  it("environment variable takes precedence over the stored value", () => {
    const store = new MemoryStore();
    store.set("mongo.db", "rocketchat_test");
    const settings = loadSettings({ RCSEARCH_MONGO_DB: "from_environment" }, store);
    expect(settings.mongo.db).toBe("from_environment");
  });

  it("the stored value applies when the environment variable is missing", () => {
    const store = new MemoryStore();
    store.set("index.batchSize", "250");
    expect(loadSettings({}, store).index.batchSize).toBe(250);
  });

  it("the default applies without a stored value", () => {
    const settings = loadSettings({}, new MemoryStore());
    expect(settings.mongo.db).toBe("rocketchat");
    expect(settings.server.basePath).toBe("/rc-search");
    expect(settings.index.roomTypes).toEqual(["c", "p", "d"]);
    expect(settings.reconcile.time).toBe("03:30");
  });

  it("search.userCacheSeconds: default 60 s, a stored value applies", () => {
    expect(loadSettings({}, new MemoryStore()).search.userCacheSeconds).toBe(60);
    const store = new MemoryStore();
    store.set("search.userCacheSeconds", "5");
    expect(loadSettings({}, store).search.userCacheSeconds).toBe(5);
  });

  it("an unknown key is rejected", () => {
    const store = new MemoryStore();
    expect(() => saveSetting(store, "doesNotExist", "x")).toThrow(/unknown key/i);
  });

  it("an unknown stored key is rejected on load", () => {
    // A typo in the store must not be ignored silently: otherwise the service
    // runs with a default that nobody configured.
    const store = new MemoryStore();
    store.set("index.raumtypen", "c,p");
    expect(() => loadSettings({}, store)).toThrow(/unknown key/i);
  });

  it("a key the schema retired does not stop the start (2.0.0)", () => {
    // privacy.auditRetentionDays pretended an audit log that the service never
    // wrote; it is gone from the schema. An installation that stored it has to
    // come up anyway — the alternative is a service that refuses to start after
    // an update and can only be repaired in SQLite.
    expect(SETTINGS_BY_KEY.has("privacy.auditRetentionDays")).toBe(false);
    const store = new MemoryStore();
    store.set("privacy.auditRetentionDays", "30");
    store.set("mongo.db", "rocketchat");
    expect(loadSettings({}, store).mongo.db).toBe("rocketchat");
  });

  it("an invalid value is rejected with the key name", () => {
    expect(() => loadSettings({ RCSEARCH_INDEX_BATCH_SIZE: "many" }, new MemoryStore())).toThrow(
      /index.batchSize/,
    );
    expect(() => loadSettings({ RCSEARCH_INDEX_ATTACHMENTS: "maybe" }, new MemoryStore())).toThrow(
      /index.attachments/,
    );
    expect(() => loadSettings({ RCSEARCH_INDEX_ROOM_TYPES: " , " }, new MemoryStore())).toThrow(
      /index.roomTypes/,
    );
  });

  it("an empty environment variable counts as not set", () => {
    // Docker Compose passes variables that are missing from the .env as empty.
    // Whoever treats that as an error aborts the start in every environment in
    // which an optional variable is merely declared.
    const settings = loadSettings({ RCSEARCH_INDEX_ROOM_TYPES: "" }, new MemoryStore());
    expect(settings.index.roomTypes).toEqual(["c", "p", "d"]);
  });

  it("lists are split at commas and trimmed", () => {
    const settings = loadSettings({ RCSEARCH_INDEX_ROOM_TYPES: " c , p " }, new MemoryStore());
    expect(settings.index.roomTypes).toEqual(["c", "p"]);
  });

  it("saving checks the type and writes the value to the store", () => {
    const store = new MemoryStore();
    saveSetting(store, "index.batchSize", "500");
    expect(store.get("index.batchSize")).toBe("500");
    expect(() => saveSetting(store, "index.batchSize", "many")).toThrow(/index.batchSize/);
  });

  it("basePath is kept without a trailing slash", () => {
    expect(loadSettings({ RCSEARCH_BASE_PATH: "/rc-search/" }, new MemoryStore()).server.basePath).toBe(
      "/rc-search",
    );
  });

  it("a stored secret lies encrypted and is unreadable without the key", () => {
    const store = new MemoryStore();
    saveSetting(store, "opensearch.password", "secret", "master-for-the-test");
    expect(store.get("opensearch.password")).not.toContain("secret");
    const settings = loadSettings({ RCSEARCH_SECRET_KEY: "master-for-the-test" }, store);
    expect(settings.openSearch.password).toBe("secret");
    expect(() => loadSettings({}, store)).toThrow(/RCSEARCH_SECRET_KEY/);
  });
});

describe("encryptSecret / decryptSecret", () => {
  const key = "a-long-test-secret-for-the-derivation";

  it("encrypt/decrypt yields plaintext", () => {
    const cipher = encryptSecret("sk-live-123", key);
    expect(cipher.startsWith("v1:")).toBe(true);
    expect(cipher).not.toContain("sk-live-123");
    expect(decryptSecret(cipher, key)).toBe("sk-live-123");
  });

  it("two encryptions of the same value are different", () => {
    expect(encryptSecret("same", key)).not.toBe(encryptSecret("same", key));
  });

  it("decrypt with a wrong key throws", () => {
    const cipher = encryptSecret("sk-live-123", key);
    expect(() => decryptSecret(cipher, "another-key")).toThrow(/decryption/i);
  });

  it("tampered data throws instead of returning nonsense", () => {
    const cipher = encryptSecret("sk-live-123", key);
    const parts = cipher.split(":");
    const tampered = [...parts.slice(0, 4), Buffer.from("evil").toString("base64")].join(":");
    expect(() => decryptSecret(tampered, key)).toThrow(/decryption/i);
  });

  it("an empty key is rejected", () => {
    expect(() => encryptSecret("x", "")).toThrow(/key/i);
  });

  describe("cache (K-016: cost per request)", () => {
    // scrypt is the price of every decryption (measured ~80-100 ms). The service
    // reads the settings per request; without a cache it recomputes that for
    // every stored secret.
    it("an already decrypted ciphertext yields the same plaintext", () => {
      const cipher = encryptSecret("sk-live-cache", key);
      expect(decryptSecret(cipher, key)).toBe("sk-live-cache");
      expect(decryptSecret(cipher, key)).toBe("sk-live-cache");
    });

    it("the second decryption of the same ciphertext costs no scrypt any more", () => {
      // That is the measured price (80-100 ms per call, synchronous): the service
      // reads the settings per request. Measured against the first call so that
      // the threshold does not depend on the machine speed.
      const cipher = encryptSecret("sk-live-speed", key);
      const coldStart = performance.now();
      decryptSecret(cipher, key);
      const cold = performance.now() - coldStart;
      const warmStart = performance.now();
      decryptSecret(cipher, key);
      const warm = performance.now() - warmStart;
      expect(warm).toBeLessThan(cold / 4);
    });

    it("a changed key does not decrypt from the cache", () => {
      // Otherwise the service would silently keep running after a key change,
      // although the ciphertext is not readable with the new key at all.
      const cipher = encryptSecret("sk-live-123", key);
      expect(decryptSecret(cipher, key)).toBe("sk-live-123");
      expect(() => decryptSecret(cipher, "another-key")).toThrow(/decryption/i);
    });

    it("a newly stored secret applies immediately", () => {
      // The change in the administration creates a new ciphertext; the old
      // plaintext must not come out after that.
      const first = encryptSecret("old", key);
      expect(decryptSecret(first, key)).toBe("old");
      const second = encryptSecret("new", key);
      expect(decryptSecret(second, key)).toBe("new");
      expect(decryptSecret(first, key)).toBe("old");
    });
  });
});

describe("SettingsStore", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "rcsearch-config-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("the SQLite store survives closing", () => {
    const path = join(dir, "data.sqlite");
    const first = openSqliteStore(path);
    first.set("mongo.db", "test");
    first.close();
    const second = openSqliteStore(path);
    expect(second.get("mongo.db")).toBe("test");
    second.close();
  });

  it("operational state does not disturb loading the settings", () => {
    // Both live in one file but in separate tables: otherwise loadSettings would
    // reject its own resume token as an unknown key and the service would not
    // come up after the first run.
    const path = join(dir, "data.sqlite");
    const state = openSqliteStore(path, "state");
    state.set("stream.resumeToken", JSON.stringify({ _data: "abc" }));
    state.close();
    const settingsStore = openSqliteStore(path, "settings");
    settingsStore.set("mongo.db", "test");
    expect(() => loadSettings({}, settingsStore)).not.toThrow();
    expect(loadSettings({}, settingsStore).mongo.db).toBe("test");
    settingsStore.close();
  });

  it("deleting removes only the named key", () => {
    const store = openSqliteStore(join(dir, "data.sqlite"));
    store.set("a", "1");
    store.set("b", "2");
    store.delete("a");
    expect(store.get("a")).toBeUndefined();
    expect(store.list()).toEqual([["b", "2"]]);
    store.close();
  });
});

describe("settings for search and Rocket.Chat", () => {
  it("delivers defaults for search and Rocket.Chat keys", () => {
    const settings = loadSettings({}, new MemoryStore());
    expect(settings.rocketchat.url).toBe("http://127.0.0.1:3000");
    expect(settings.search.includePublicRooms).toBe(false);
    expect(settings.search.recencyWeight).toBe(0.2);
    expect(settings.search.recencyHalfLifeDays).toBe(180);
    // The nearness bonus is deliberately preset small (K-051): it should move a
    // dense ranking only at places that can be followed.
    expect(settings.search.nearnessWeight).toBe(0.1);
    expect(settings.search.pageSize).toBe(25);
  });

  it("the nearness weighting can be switched off and comes from the environment variable", () => {
    const settings = loadSettings({ RCSEARCH_SEARCH_NEARNESS_WEIGHT: "0" }, new MemoryStore());
    expect(settings.search.nearnessWeight).toBe(0);
  });

  it("rejects a nearness weighting outside 0 to 1", () => {
    const settings = loadSettings({ RCSEARCH_SEARCH_NEARNESS_WEIGHT: "1.5" }, new MemoryStore());
    expect(() => searchConfig(settings)).toThrow(/search.nearnessWeight/);
    expect(() => validateSetting("search.nearnessWeight", "5")).toThrow(/search\.nearnessWeight/);
  });

  it("reads the environment variables of the search", () => {
    const settings = loadSettings(
      {
        RCSEARCH_RC_INTERNAL_URL: "http://rocketchat:3000",
        RCSEARCH_SEARCH_PUBLIC_ROOMS: "true",
        RCSEARCH_SEARCH_RECENCY_WEIGHT: "0.35",
        RCSEARCH_SEARCH_RECENCY_HALF_LIFE_DAYS: "90",
        RCSEARCH_SEARCH_PAGE_SIZE: "50",
      },
      new MemoryStore(),
    );
    expect(settings.rocketchat.url).toBe("http://rocketchat:3000");
    expect(settings.search.includePublicRooms).toBe(true);
    expect(settings.search.recencyWeight).toBe(0.35);
    expect(settings.search.recencyHalfLifeDays).toBe(90);
    expect(settings.search.pageSize).toBe(50);
  });

  it("rejects a recency weighting outside 0 to 1 at the start of the API", () => {
    // loadSettings deliberately stays lenient: a typo in a pure search setting
    // must not keep the indexer from starting.
    const settings = loadSettings({ RCSEARCH_SEARCH_RECENCY_WEIGHT: "1.5" }, new MemoryStore());
    expect(() => searchConfig(settings)).toThrow(/search.recencyWeight/);
    expect(() => loadSettings({ RCSEARCH_SEARCH_RECENCY_WEIGHT: "much" }, new MemoryStore())).toThrow(
      /search.recencyWeight/,
    );
  });

  it("rejects an impossible page size at the start of the API", () => {
    expect(() => searchConfig(loadSettings({ RCSEARCH_SEARCH_PAGE_SIZE: "0" }, new MemoryStore()))).toThrow(
      /search.pageSize/,
    );
  });
});

describe("settings for interface, filters, agent and privacy", () => {
  it("delivers the defaults from plan section 9", () => {
    const settings = loadSettings({}, new MemoryStore());
    expect(settings.ui.displayMode).toBe("home");
    expect(settings.ui.enterBehavior).toBe("button");
    expect(settings.ui.language, "the interface defaults to English (K-107)").toBe("en");
    expect(settings.filters.rooms).toBe(true);
    expect(settings.filters.defaultSort).toBe("newest");
    // Period presets are numbers, not text: the interface calculates with them.
    // The 0 is the "Today" preset and comes first (K-042).
    expect(settings.filters.agePresets).toEqual([0, 7, 30, 365]);
    expect(settings.agent.enabled).toBe(false);
    expect(settings.agent.maxSteps).toBe(6);
    expect(settings.agent.maxRunSeconds, "the released total time of a run").toBe(90);
    expect(settings.agent.roomTypes).toEqual(["c", "p"]);
    expect(settings.privacy.logQueries).toBe(false);
    // A saved search loses its agent history after 30 days (2.0.0 point 2);
    // 0 lifts the period.
    expect(settings.saved.agentRetentionDays).toBe(30);
    expect(settings.search.facets).toBe(true);
  });

  it("takes the retention of saved agent histories from the environment", () => {
    expect(loadSettings({ RCSEARCH_SAVED_AGENT_RETENTION_DAYS: "7" }, new MemoryStore()).saved.agentRetentionDays).toBe(7);
    expect(loadSettings({ RCSEARCH_SAVED_AGENT_RETENTION_DAYS: "0" }, new MemoryStore()).saved.agentRetentionDays).toBe(0);
    expect(() => loadSettings({ RCSEARCH_SAVED_AGENT_RETENTION_DAYS: "-1" }, new MemoryStore())).toThrow(
      /saved\.agentRetentionDays/,
    );
  });

  it("takes the interface language from RCSEARCH_UI_LANGUAGE (K-107)", () => {
    expect(loadSettings({ RCSEARCH_UI_LANGUAGE: "de" }, new MemoryStore()).ui.language).toBe("de");
    expect(loadSettings({ RCSEARCH_UI_LANGUAGE: "en" }, new MemoryStore()).ui.language).toBe("en");
  });

  it("a selection value outside the allowed list is rejected", () => {
    const store = new MemoryStore();
    expect(() => saveSetting(store, "ui.displayMode", "window")).toThrow(/ui\.displayMode/);
    // A valid value goes through.
    saveSetting(store, "ui.displayMode", "home");
    expect(store.get("ui.displayMode")).toBe("home");
    expect(loadSettings({}, store).ui.displayMode).toBe("home");
  });

  it("exactly the keys set through the environment variable count as locked", () => {
    const locked = lockedKeys({ RCSEARCH_UI_DISPLAY_MODE: "home", RCSEARCH_AGENT_ENABLED: "" });
    expect(locked.has("ui.displayMode")).toBe(true);
    // An empty variable is "not set" (compose passes missing ones as "").
    expect(locked.has("agent.enabled")).toBe(false);
    expect(locked.has("privacy.logQueries")).toBe(false);
  });

  it("assigns every setting to a section of the administration", () => {
    expect(sectionOf("ui.displayMode")).toBe("general");
    expect(sectionOf("index.alias")).toBe("index");
    expect(sectionOf("search.pageSize")).toBe("search");
    expect(sectionOf("filters.rooms")).toBe("filters");
    expect(sectionOf("agent.enabled")).toBe("agent");
    expect(sectionOf("privacy.logQueries")).toBe("privacy");
    expect(sectionOf("mongo.url")).toBe("operations");
  });

  it("marks exactly the connection to the infrastructure (K-029)", () => {
    // The inventory is the promise: each of these settings is read at start and
    // connects the service with foreign services.
    expect([...INFRA_KEYS].sort()).toEqual(
      [
        "auth.adminRoles",
        "auth.cacheSeconds",
        "auth.sessionSeconds",
        "index.extractUrl",
        "index.language",
        "mongo.db",
        "mongo.url",
        "opensearch.password",
        "opensearch.url",
        "opensearch.username",
        "rocketchat.url",
        "server.basePath",
        "server.frameAncestors",
        "server.host",
        "server.port",
        "server.trustProxy",
        "service.roles",
      ].sort(),
    );
    for (const key of INFRA_KEYS) {
      expect(SETTINGS_BY_KEY.get(key), `${key} is in the schema`).toBeDefined();
      expect(SETTINGS_BY_KEY.get(key)?.infra, `${key} carries the marker`).toBe(true);
    }
    // metrics.token takes effect immediately and is the only way to rotate the
    // token (K-028) — it stays changeable. log.level is an operational rule
    // without an outside connection.
    expect(isInfraKey("metrics.token")).toBe(false);
    expect(isInfraKey("log.level")).toBe(false);
    // The product settings stay as they are — including the edge cases: the
    // index rules together with the alias and the operational rule of the
    // reconcile. index.language is no longer here since K-096: the language of
    // the index affects every term and is therefore set through the environment
    // only.
    for (const key of [
      "index.alias",
      "index.roomTypes",
      "index.ocrLanguages",
      "reconcile.time",
      "ui.displayMode",
      "search.pageSize",
      "agent.enabled",
      "privacy.logQueries",
    ]) {
      expect(isInfraKey(key), `${key} remains a product setting`).toBe(false);
    }
  });

  it("rejects values at which the start of the API would fail", () => {
    // These limits are checked by searchConfig at start. Without the same check
    // on write, the service could lock itself out through the administration:
    // PUT pageSize=0 answers 200, and the next start throws.
    expect(() => validateSetting("search.pageSize", "0")).toThrow(/search\.pageSize/);
    expect(() => validateSetting("search.pageSize", "101")).toThrow(/search\.pageSize/);
    expect(() => validateSetting("search.recencyWeight", "5")).toThrow(/search\.recencyWeight/);
    expect(() => validateSetting("search.recencyHalfLifeDays", "0")).toThrow(/search\.recencyHalfLifeDays/);
  });
});

describe("server.host (K-016 L1: bindable address)", () => {
  it("binds to the local loopback only by default", () => {
    // Without a setting the service must not be on the network: 0.0.0.0 was
    // finding L1 of the hardening. 127.0.0.1 is still reached by the dev proxy
    // and by the Playwright container with host networking.
    expect(loadSettings({}, new MemoryStore()).server.host).toBe("127.0.0.1");
  });

  it("RCSEARCH_HOST sets the bindable address", () => {
    expect(loadSettings({ RCSEARCH_HOST: "0.0.0.0" }, new MemoryStore()).server.host).toBe("0.0.0.0");
  });

  it("a stored value applies when the environment variable is missing", () => {
    const store = new MemoryStore();
    store.set("server.host", "::1");
    expect(loadSettings({}, store).server.host).toBe("::1");
  });

  it("rejects an address that is none", () => {
    // The value ends up in listen(); a stored nonsense would lock the service
    // out on the next start. That is why it is checked on write already.
    expect(() => validateSetting("server.host", "0.0.0.0 --help")).toThrow(/server\.host/);
    expect(() => validateSetting("server.host", "")).toThrow(/server\.host/);
    // With a port this is no host (the port is called server.port).
    expect(() => validateSetting("server.host", "1.2.3.4:8080")).toThrow(/server\.host/);
    expect(() => validateSetting("server.host", "..")).toThrow(/server\.host/);
  });

  it("accepts IPv4, IPv6 and host names", () => {
    for (const host of ["0.0.0.0", "127.0.0.1", "::", "::1", "localhost", "search.example.org"]) {
      expect(() => validateSetting("server.host", host)).not.toThrow();
    }
  });

  it("rejects an IPv4 part above 255", () => {
    // The security side promises that every part is checked. Without this branch
    // the host name rule caught the digit sequence and the promise would be false.
    for (const host of ["300.1.1.1", "999.1.1.1", "1.2.3.256"]) {
      expect(() => validateSetting("server.host", host)).toThrow(/server\.host/);
    }
  });
});

describe("server.trustProxy (K-016: address behind the proxy)", () => {
  it("is off without a setting", () => {
    // An open trustProxy lets every client claim its own address: Fastify then
    // takes the left-most X-Forwarded-For entry.
    expect(loadSettings({}, new MemoryStore()).server.trustProxy).toEqual([]);
  });

  it("takes the named ranges and addresses of the own proxies", () => {
    expect(loadSettings({ RCSEARCH_TRUST_PROXY: "loopback" }, new MemoryStore()).server.trustProxy).toEqual([
      "loopback",
    ]);
    expect(
      loadSettings({ RCSEARCH_TRUST_PROXY: "127.0.0.1, 10.0.0.0/8" }, new MemoryStore()).server.trustProxy,
    ).toEqual(["127.0.0.1", "10.0.0.0/8"]);
  });

  it("returns the normalised address, not the input", () => {
    // WHATWG removes TAB/LF/CR; `proxy-addr` rejects the raw string at start.
    // Only what the start also accepts may be stored.
    // The parser removes the TAB and delivers "::1abc" — a valid address that
    // the start accepts too. Exactly this form is stored.
    const normalised = loadSettings({ RCSEARCH_TRUST_PROXY: "::1\tabc" }, new MemoryStore()).server.trustProxy;
    expect(normalised).toEqual(["::1abc"]);
    expect(normalised[0]).not.toContain("\t");
    expect(validateSetting("server.trustProxy", "::1\tabc")).toBeUndefined();
  });

  it("a stored value applies when the environment variable is missing", () => {
    const store = new MemoryStore();
    store.set("server.trustProxy", "uniquelocal");
    expect(loadSettings({}, store).server.trustProxy).toEqual(["uniquelocal"]);
  });

  it("rejects what is no proxy", () => {
    // The values of the second group were rejected by `proxy-addr` at start
    // (review round 2): whatever passed here would keep the service from coming
    // up after the next restart.
    for (const value of [
      "all",
      "300.1.1.1",
      "loopback/8",
      "10.0.0.0/200",
      "1.2.3.4/8/9",
      "::::",
      "dead:beef",
      "0.0.0.0/0",
      "::/0",
      "0.0.0.0/1",
      "::/8",
      "010.0.0.1",
      "::ffff:0:0/96",
    ]) {
      expect(() => validateSetting("server.trustProxy", value)).toThrow(/server\.trustProxy/);
    }
  });
});

describe("server.frameAncestors (K-016 L2: embedding origins)", () => {
  it("without a setting only the own origin is allowed", () => {
    expect(loadSettings({}, new MemoryStore()).server.frameAncestors).toEqual([]);
  });

  it("reads a comma list of origins", () => {
    const settings = loadSettings(
      { RCSEARCH_FRAME_ANCESTORS: "https://chat.example.org, http://127.0.0.1:3000" },
      new MemoryStore(),
    );
    expect(settings.server.frameAncestors).toEqual(["https://chat.example.org", "http://127.0.0.1:3000"]);
  });

  it("rejects a value that is no origin", () => {
    // The value ends up in a header; spaces or semicolons would smuggle further
    // rules in there.
    expect(() => validateSetting("server.frameAncestors", "https://chat.example.org; script-src *")).toThrow(
      /server\.frameAncestors/,
    );
    expect(() => validateSetting("server.frameAncestors", "javascript:alert(1)")).toThrow(/server\.frameAncestors/);
  });

  it("accepts IPv6 literals and a trailing slash", () => {
    // An IPv6 origin is the only valid spelling with brackets; a trailing slash
    // is no path and must not be rejected.
    const settings = loadSettings(
      { RCSEARCH_FRAME_ANCESTORS: "http://[::1]:3000, https://chat.example.org/" },
      new MemoryStore(),
    );
    expect(settings.server.frameAncestors).toEqual(["http://[::1]:3000", "https://chat.example.org"]);
  });

  it("rejects a path, a port outside the range and a wildcard", () => {
    for (const value of [
      "https://chat.example.org/path",
      "http://127.0.0.1:99999",
      "https://*.example.org",
      "https://name:secret@chat.example.org",
    ]) {
      expect(() => validateSetting("server.frameAncestors", value)).toThrow(/server\.frameAncestors/);
    }
  });

  it("rejects characters that smuggle another directive into the host part", () => {
    // The URL parser accepts semicolon and apostrophe in the host part and
    // returns them in `origin`; in the header that becomes an additional
    // instruction or a broken value (cold review, finding 2).
    for (const value of ["https://chat.example.org;sandbox", "https://chat.example.org'", "https://chat.example.org;frame-ancestors"]) {
      expect(() => validateSetting("server.frameAncestors", value)).toThrow(/server\.frameAncestors/);
    }
  });

  it("rejects addresses that no browser reads as an origin", () => {
    // Otherwise the operator believes embedding is allowed while it stays
    // blocked — a silent malfunction of the protective measure (security, round 2).
    for (const value of [
      "https://.example.org",
      "https://example..org",
      "https://example.org.",
      "https://-chat.example.org",
      "https://chat-.example.org",
      "https://example.org:0",
    ]) {
      expect(() => validateSetting("server.frameAncestors", value)).toThrow(/server\.frameAncestors/);
    }
  });

  it("accepts an underscore in the host name and a limited number of entries", () => {
    // An underscore occurs in names from container networks and cannot form an
    // instruction in a header.
    expect(() => validateSetting("server.frameAncestors", "https://search_service.example.org")).not.toThrow();
    // A part above 63 characters resolves in no browser; the entry would stay
    // ineffective while the operator believed in a permission.
    expect(() => validateSetting("server.frameAncestors", `https://${"a".repeat(64)}.example.org`)).toThrow(
      /server\.frameAncestors/,
    );
    expect(() => validateSetting("server.frameAncestors", `https://${"a".repeat(63)}.example.org`)).not.toThrow();
    expect(() => validateSetting("server.frameAncestors", `https://${"a".repeat(254)}`)).toThrow(
      /server\.frameAncestors/,
    );
    expect(() =>
      validateSetting("server.frameAncestors", Array.from({ length: 11 }, (_v, i) => `https://chat${i}.example.org`).join(",")),
    ).toThrow(/server\.frameAncestors/);
  });
});

describe("readSettingValue (one key without the others)", () => {
  it("reads with the same precedence as loadSettings", () => {
    const store = new MemoryStore();
    store.set("privacy.logQueries", "true");
    expect(readSettingValue({}, store, "privacy.logQueries")).toBe(true);
    // Environment before store before default.
    expect(readSettingValue({ RCSEARCH_PRIVACY_LOG_QUERIES: "false" }, store, "privacy.logQueries")).toBe(false);
    expect(readSettingValue({}, new MemoryStore(), "privacy.logQueries")).toBe(false);
  });

  it("answers even when loadSettings fails", () => {
    // loadSettings reads all settings, decrypts secrets and rejects unknown
    // stored keys. A switch that is read per request must not depend on that.
    const store = new MemoryStore();
    store.set("privacy.logQueries", "true");
    store.set("server.doesNotExist", "x");
    expect(() => loadSettings({}, store)).toThrow(/unknown key/);
    expect(readSettingValue({}, store, "privacy.logQueries")).toBe(true);
  });

  it("reports a key outside the schema", () => {
    expect(() => readSettingValue({}, new MemoryStore(), "does.not.exist")).toThrow(/unknown key/);
  });

  it("reads no secrets", () => {
    // A silent ciphertext would be a login with the wrong value; decryption
    // belongs to loadSettings.
    const store = new MemoryStore();
    store.set("opensearch.password", "ciphertext");
    expect(() => readSettingValue({ RCSEARCH_SECRET_KEY: "x".repeat(32) }, store, "opensearch.password")).toThrow(
      /secret/,
    );
  });
});

describe("descriptions of the settings (K-026)", () => {
  // The service no longer sends a description, only the key; the texts are in
  // the dictionaries (K-101a). What is checked is therefore the book.
  const books = ["de", "en"].map((language) => ({
    language,
    keys: JSON.parse(readFileSync(new URL(`../web/i18n/${language}.json`, import.meta.url), "utf8")) as Record<string, string>,
  }));
  const parts = ["effect", "when", "typical", "limits"] as const;

  it("every setting describes effect, effective time, typical values and limits", () => {
    for (const { language, keys } of books) {
      for (const spec of SETTINGS) {
        for (const part of parts) {
          expect(keys[`settings.${spec.key}.${part}`], `${language}: ${spec.key}/${part} missing`).toBeTypeOf("string");
        }
      }
    }
  });

  it("every part is a complete sentence", () => {
    for (const { language, keys } of books) {
      for (const spec of SETTINGS) {
        for (const part of parts) {
          const value = keys[`settings.${spec.key}.${part}`] as string;
          expect(value.trim().length, `${language}: ${spec.key}/${part} too short`).toBeGreaterThan(20);
          expect(value.trim().endsWith("."), `${language}: ${spec.key}/${part} not a whole sentence (${value})`).toBe(true);
          expect(
            value.trim().split(/\s+/).length,
            `${language}: ${spec.key}/${part} fewer than five words`,
          ).toBeGreaterThanOrEqual(5);
        }
      }
    }
  });

  it("names labelled values for every enumeration", () => {
    // A selection in the administration needs a word for every stored code that
    // explains it; otherwise the selection stays as cryptic as the comma text it
    // replaces.
    for (const { language, keys } of books) {
      for (const spec of SETTINGS) {
        if (spec.options === undefined) continue;
        for (const option of spec.options) {
          expect(option.value, `${spec.key}: empty value`).toMatch(/^[A-Za-z0-9_-]+$/);
          const label = keys[`settings.${spec.key}.option.${option.value}`];
          expect(label, `${language}: ${spec.key}/${option.value}: without label`).toBeTypeOf("string");
          expect((label as string).trim().length, `${language}: ${spec.key}/${option.value} too short`).toBeGreaterThan(2);
        }
      }
    }
    for (const spec of SETTINGS) {
      if (spec.options === undefined) continue;
      // An empty list switches the check off silently (fail-open).
      expect(spec.options.length, `${spec.key}: empty enumeration`).toBeGreaterThan(0);
    }
    // The index always excludes livechat (src/index/rooms.ts:22), which is why l
    // is not on offer there; the agent does not know this exclusion.
    const roomTypes = SETTINGS_BY_KEY.get("index.roomTypes");
    expect(roomTypes?.options?.map((option) => option.value)).toEqual(["c", "p", "d"]);
    expect(books[0]?.keys["settings.index.roomTypes.option.p"]).toBe("Private Gruppe");
    expect(SETTINGS_BY_KEY.get("agent.roomTypes")?.options?.map((option) => option.value)).toEqual([
      "c",
      "p",
      "d",
      "l",
    ]);
  });
});

describe("whitespace counts as not set (K-028)", () => {
  it("a value of pure whitespace falls back to the stored value", () => {
    const store = new MemoryStore();
    store.set("ui.language", "en");
    expect(loadSettings({ RCSEARCH_UI_LANGUAGE: "   " }, store).ui.language).toBe("en");
    expect(readSettingValue({ RCSEARCH_LOG_LEVEL: "   " }, store, "log.level")).toBe("info");
  });

  it("a value of pure whitespace does not lock the field", () => {
    // Otherwise the administration reports "locked" while the consumer discards
    // the value; an intended rotation would be impossible.
    expect(lockedKeys({ RCSEARCH_METRICS_TOKEN: "   " }).has("metrics.token")).toBe(false);
    expect(lockedKeys({ RCSEARCH_METRICS_TOKEN: "real" }).has("metrics.token")).toBe(true);
  });
});

describe("index.extractUrl and index.ocrLanguages (K-043)", () => {
  it("the extractor is off by default, text recognition set to deu+eng", () => {
    const settings = loadSettings({}, new MemoryStore());
    expect(settings.index.extractUrl).toBe("");
    expect(settings.index.ocrLanguages).toBe("deu+eng");
  });

  it("takes an address from the environment and cuts the trailing slash", () => {
    const settings = loadSettings({ RCSEARCH_INDEX_EXTRACT_URL: "http://xberg:8000/" }, new MemoryStore());
    expect(settings.index.extractUrl).toBe("http://xberg:8000");
  });

  it("rejects an address that is none", () => {
    expect(() => loadSettings({ RCSEARCH_INDEX_EXTRACT_URL: "xberg:8000" }, new MemoryStore())).toThrow(
      /index\.extractUrl/,
    );
    expect(() => validateSetting("index.extractUrl", "ftp://xberg/")).toThrow(/index\.extractUrl/);
  });

  it("rejects an address with credentials", () => {
    // A password in the address would end up unencrypted in the store.
    expect(() => validateSetting("index.extractUrl", "http://user:secret@xberg:8000")).toThrow(/credentials/);
    expect(() => validateSetting("index.extractUrl", "http://xberg:8000")).not.toThrow();
    expect(() => validateSetting("index.extractUrl", "")).not.toThrow();
  });

  it("rejects link-local, multicast and the unspecified address", () => {
    // The indexer sends bytes there, and the setting can be changed through the
    // administration: the metadata endpoint of a cloud does not belong within
    // reach.
    for (const address of [
      "http://169.254.169.254/latest/meta-data/",
      "http://0.0.0.0:8000",
      "http://239.1.2.3:8000",
      "http://[fe80::1]:8000",
      "http://[ff02::1]:8000",
    ]) {
      expect(() => validateSetting("index.extractUrl", address), address).toThrow(/index\.extractUrl/);
    }
    // The extractor in development and in the composite stays allowed.
    expect(() => validateSetting("index.extractUrl", "http://127.0.0.1:8123")).not.toThrow();
    expect(() => validateSetting("index.extractUrl", "http://xberg:8000")).not.toThrow();
  });

  it("checks the shape of the language list", () => {
    expect(() => validateSetting("index.ocrLanguages", "deu+eng")).not.toThrow();
    expect(() => validateSetting("index.ocrLanguages", "chi_sim")).not.toThrow();
    expect(() => validateSetting("index.ocrLanguages", "deu,eng")).toThrow(/index\.ocrLanguages/);
    expect(() => validateSetting("index.ocrLanguages", "deu+")).toThrow(/index\.ocrLanguages/);
  });
});

describe("default text of the agent (K-076)", () => {
  const prompt = (): string => String(SETTINGS_BY_KEY.get("agent.systemPrompt")?.fallback ?? "");

  it("names the sections of the working instruction", () => {
    // Regression protection: the one-sentence default text did not tell the
    // model how to work. The sections are the contract of this text.
    for (const section of ["Basis", "Working method", "Evidence", "Conversation", "Form", "Safety"]) {
      expect(prompt(), `section ${section} missing`).toContain(`\n${section}\n`);
    }
  });

  it("is an instruction and not a sentence again", () => {
    expect(prompt().length).toBeGreaterThan(1500);
  });

  it("holds the placeholders for date, language and person ready", () => {
    for (const placeholder of ["{date}", "{language}", "{user}"]) {
      expect(prompt(), `placeholder ${placeholder} missing`).toContain(placeholder);
    }
  });

  it("says that room hits prove no message content", () => {
    expect(prompt()).toMatch(/Room hits rank equal to message hits but prove no message content/);
  });

  it("resolves the conversation case in exactly one rule", () => {
    // K-073 said "from the history, do not search for that", the new text said
    // "include the history, search if necessary". Both in the same prompt is a
    // contradiction — here stands the one version, the other is gone.
    expect(prompt()).toMatch(/Questions about the conversation you answer first from the history/);
    expect(prompt()).toMatch(/Search only when the question asks for content that is not in there/);
    expect(prompt()).not.toContain("Suche dafür nicht in den Nachrichten der Räume"); // lang-de
  });

  it("a stored own text still wins", () => {
    const store = new MemoryStore();
    store.set("agent.systemPrompt", "Custom instruction.");
    expect(loadSettings({}, store).agent.systemPrompt).toBe("Custom instruction.");
  });
});

describe("minimum length of the metric token (K-028)", () => {  it("rejects a too short token and accepts one from 32 characters", () => {
    expect(() => validateSetting("metrics.token", "short")).toThrow(/at least 32 characters/);
    expect(() => validateSetting("metrics.token", "m".repeat(31))).toThrow(/at least 32 characters/);
    expect(() => validateSetting("metrics.token", "m".repeat(32))).not.toThrow();
  });
});
