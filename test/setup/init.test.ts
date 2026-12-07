// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import {
  applyEnvChanges,
  defaultVolumeNames,
  foreignResources,
  freeSubnets,
  generateAdminPassword,
  generateReaderPassword,
  generateSecretKey,
  indexLanguageFor,
  installationName,
  installationNames,
  internalRocketChatUrl,
  loaderUrlFor,
  ownedLegacy,
  parseEnvFile,
  parseMongoUrl,
  planEnv,
  readerUrl,
  replaceConnectionHost,
  storedValue,
  uiLanguageFor,
  validInstallationName,
  type DockerResource,
  type Random,
} from "../../src/setup/init.ts";

/** Random bytes that count up, so a test can tell generated values apart. */
function countingRandom(): Random {
  let next = 0;
  return {
    bytes(size: number): Buffer {
      const buffer = Buffer.alloc(size);
      for (let index = 0; index < size; index += 1) buffer[index] = next++ % 256;
      return buffer;
    },
  };
}

describe("secrets", () => {
  it("generates a secret key of the length openssl rand -base64 48 produces", () => {
    const key = generateSecretKey(countingRandom());

    expect(key).toHaveLength(64);
    expect(key).toMatch(/^[A-Za-z0-9+/]+=*$/);
  });

  it("generates two different secret keys", () => {
    // Two runs must not produce the same key: a fixed value would be the same
    // in every copy of the installation.
    expect(generateSecretKey()).not.toBe(generateSecretKey());
  });

  it("keeps the OpenSearch password inside the classes the plugin demands", () => {
    const password = generateAdminPassword(countingRandom());

    expect(password.length).toBeGreaterThanOrEqual(8);
    expect(password).toMatch(/[A-Z]/);
    expect(password).toMatch(/[a-z]/);
    expect(password).toMatch(/[0-9]/);
    expect(password).toMatch(/[^A-Za-z0-9]/);
  });

  it("keeps the reader password out of URL encoding", () => {
    const password = generateReaderPassword(countingRandom());

    expect(password).toMatch(/^[0-9a-f]{48}$/);
    expect(encodeURIComponent(password)).toBe(password);
  });
});

describe("parseMongoUrl", () => {
  it("reads host, port, database and replica set from Rocket.Chat's URL", () => {
    const target = parseMongoUrl("mongodb://mrs-admin:secret@mongo:27017/rocketchat?replicaSet=rs0&authSource=admin");

    expect(target).toEqual({
      host: "mongo",
      port: 27017,
      database: "rocketchat",
      replicaSet: "rs0",
      authSource: "admin",
    });
  });

  it("keeps a password containing an @ out of the host", () => {
    const target = parseMongoUrl("mongodb://mrs-admin:a@b@10.0.0.5:27018/rocketchat?replicaSet=rs0");

    expect(target.host).toBe("10.0.0.5");
    expect(target.port).toBe(27018);
    expect(target.replicaSet).toBe("rs0");
  });

  it("falls back to 27017 and rocketchat when the URL leaves them out", () => {
    const target = parseMongoUrl("mongodb://mongo");

    expect(target.host).toBe("mongo");
    expect(target.port).toBe(27017);
    expect(target.database).toBe("rocketchat");
    expect(target.replicaSet).toBeUndefined();
  });

  it("refuses a seed list instead of picking one of its hosts", () => {
    expect(() => parseMongoUrl("mongodb://a:27017,b:27017/rocketchat?replicaSet=rs0")).toThrow(/several hosts/);
  });

  it("refuses something that is no connection string", () => {
    expect(() => parseMongoUrl("http://mongo:27017")).toThrow(/not mongodb:\/\//);
  });

  it("names the scheme but never the credential when it cannot parse the URL", () => {
    // The value comes from the Rocket.Chat container and carries the
    // administrative password: the message must not quote it.
    expect(() => parseMongoUrl("mongodb+srv://mrs-admin:s3cret@mongo/rocketchat")).toThrow(/found mongodb\+srv/);
    try {
      parseMongoUrl("mongodb+srv://mrs-admin:s3cret@mongo/rocketchat");
    } catch (error) {
      expect((error as Error).message).not.toContain("s3cret");
    }
  });
});

describe("readerUrl", () => {
  it("encodes the password and authenticates against the message database", () => {
    const url = readerUrl({
      target: { host: "mongo", port: 27017, database: "rocketchat", replicaSet: "rs0" },
      user: "mrs_search",
      password: "a@b:c/d",
    });

    expect(url).toBe("mongodb://mrs_search:a%40b%3Ac%2Fd@mongo:27017/rocketchat?replicaSet=rs0&authSource=rocketchat");
  });

  it("leaves replicaSet out when the installation reports none", () => {
    const url = readerUrl({
      target: { host: "mongo", port: 27017, database: "rocketchat" },
      user: "mrs_search",
      password: "abc",
    });

    expect(url).toBe("mongodb://mrs_search:abc@mongo:27017/rocketchat?authSource=rocketchat");
  });
});

describe("addresses", () => {
  it("names the Rocket.Chat container inside its network", () => {
    expect(internalRocketChatUrl("rocketchat")).toBe("http://rocketchat:3000");
    expect(internalRocketChatUrl("rocketchat", 3001)).toBe("http://rocketchat:3001");
  });


  it("builds the loader address from Site_Url and the base path", () => {
    expect(loaderUrlFor("https://chat.example.org/rocketchat", "/rc-search")).toBe(
      "https://chat.example.org/rc-search/static/loader.js",
    );
  });

  it("refuses a Site_Url that is no address", () => {
    expect(() => loaderUrlFor("chat.example.org", "/rc-search")).toThrow();
  });
});

describe("indexLanguageFor", () => {
  it("keeps the release default for an empty instance language", () => {
    // The normal case on 8.9: the interface follows the account setting, the
    // instance language is empty and says nothing about the messages.
    expect(indexLanguageFor("")).toBe("en");
    expect(indexLanguageFor(undefined)).toBe("en");
  });

  it("takes German and English from the instance language", () => {
    expect(indexLanguageFor("de")).toBe("de");
    expect(indexLanguageFor("de-DE")).toBe("de");
    expect(indexLanguageFor("en")).toBe("en");
  });

  it("maps every other language to the neutral chain", () => {
    expect(indexLanguageFor("fr")).toBe("neutral");
  });

  it("keeps the default when the value is no language code at all", () => {
    expect(indexLanguageFor("german please")).toBe("en");
  });
});

describe("uiLanguageFor", () => {
  it("keeps the English default for an empty or foreign instance language", () => {
    expect(uiLanguageFor("")).toBe("en");
    expect(uiLanguageFor(undefined)).toBe("en");
    expect(uiLanguageFor("fr")).toBe("en");
  });

  it("proposes German for a German instance language", () => {
    expect(uiLanguageFor("de")).toBe("de");
    expect(uiLanguageFor("de-DE")).toBe("de");
    expect(uiLanguageFor("en")).toBe("en");
  });
});

describe("parseEnvFile", () => {
  it("reads assignments and ignores comments and blank lines", () => {
    const values = parseEnvFile("# a note\n\nMRS_VERSION=0.9.0\nexport RCSEARCH_MONGO_DB=rocketchat\n");

    expect(values.get("MRS_VERSION")).toBe("0.9.0");
    expect(values.get("RCSEARCH_MONGO_DB")).toBe("rocketchat");
    expect(values.size).toBe(2);
  });

  it("strips the quotes Compose would strip as well", () => {
    const values = parseEnvFile('A="x y"\nB=\'z\'\nC=\n');

    expect(values.get("A")).toBe("x y");
    expect(values.get("B")).toBe("z");
    expect(values.get("C")).toBe("");
  });

  it("keeps an equals sign inside the value", () => {
    expect(parseEnvFile("RCSEARCH_SECRET_KEY=a=b+c=\n").get("RCSEARCH_SECRET_KEY")).toBe("a=b+c=");
  });
});

describe("planEnv", () => {
  it("reports only the keys whose value differs", () => {
    const existing = parseEnvFile("MRS_VERSION=0.9.0\nRCSEARCH_MONGO_DB=rocketchat\n");

    const changes = planEnv(existing, [
      { key: "MRS_VERSION", value: "0.9.0" },
      { key: "RCSEARCH_MONGO_DB", value: "rc" },
      { key: "RCSEARCH_ADMIN_ROLES", value: "admin" },
    ]);

    expect(changes).toEqual([
      { key: "RCSEARCH_MONGO_DB", from: "rocketchat", to: "rc" },
      { key: "RCSEARCH_ADMIN_ROLES", from: undefined, to: "admin" },
    ]);
  });

  it("reports nothing for an .env that already carries every value", () => {
    const text = "MRS_VERSION=0.9.0\n";
    const changes = planEnv(parseEnvFile(text), [{ key: "MRS_VERSION", value: "0.9.0" }]);

    expect(changes).toEqual([]);
    expect(applyEnvChanges(text, changes)).toBe(text);
  });
});

describe("applyEnvChanges", () => {
  it("replaces a value in place and keeps the surrounding comments", () => {
    const before = "# why this value exists\nMRS_VERSION=0.9.0\n\n# another note\nRCSEARCH_MONGO_DB=rocketchat\n";

    const after = applyEnvChanges(before, [{ key: "MRS_VERSION", from: "0.9.0", to: "0.9.1" }]);

    expect(after).toBe("# why this value exists\nMRS_VERSION=0.9.1\n\n# another note\nRCSEARCH_MONGO_DB=rocketchat\n");
  });

  it("appends a new key below the existing ones", () => {
    const after = applyEnvChanges("MRS_VERSION=0.9.0\n", [{ key: "RCSEARCH_ADMIN_ROLES", to: "admin" }]);

    expect(after).toBe("MRS_VERSION=0.9.0\n\nRCSEARCH_ADMIN_ROLES=admin\n");
  });

  it("writes the header into an empty file and ends with a newline", () => {
    const after = applyEnvChanges("", [{ key: "MRS_VERSION", to: "0.9.0" }], "# generated by init");

    expect(after).toBe("# generated by init\n\nMRS_VERSION=0.9.0\n");
  });

  it("leaves a file without a trailing newline valid", () => {
    const after = applyEnvChanges("A=1", [{ key: "B", to: "2" }]);

    expect(after).toBe("A=1\n\nB=2\n");
  });
});

describe("replaceConnectionHost", () => {
  it("swaps the host and keeps credentials, database and options", () => {
    const url = replaceConnectionHost(
      "mongodb://mrs_search:pw@mongo:27017/rocketchat?replicaSet=rs0&authSource=rocketchat",
      "172.18.0.4",
    );

    expect(url).toBe("mongodb://mrs_search:pw@172.18.0.4:27017/rocketchat?replicaSet=rs0&authSource=rocketchat");
  });

  it("takes a different port, because a published MongoDB may listen elsewhere", () => {
    expect(replaceConnectionHost("mongodb://a:b@mongo:27017/rocketchat", "127.0.0.1", 27018)).toBe(
      "mongodb://a:b@127.0.0.1:27018/rocketchat",
    );
  });

  it("keeps a password containing an @ in the credentials", () => {
    expect(replaceConnectionHost("mongodb://user:a@b@mongo:27017/x", "10.0.0.2")).toBe(
      "mongodb://user:a@b@10.0.0.2:27017/x",
    );
  });
});

describe("storedValue", () => {
  it("treats an empty line as missing, because the example ships empty keys", () => {
    // `.env` often starts as a copy of deploy/env.example: every key exists with
    // an empty value. Calling that "already present" generated nothing and still
    // reported success, while compose refused to start.
    const existing = parseEnvFile("RCSEARCH_SECRET_KEY=\nOPENSEARCH_INITIAL_ADMIN_PASSWORD=  \nRCSEARCH_MONGO_DB=rocketchat\n");

    expect(storedValue(existing, "RCSEARCH_SECRET_KEY", "generated")).toBe("generated");
    expect(storedValue(existing, "OPENSEARCH_INITIAL_ADMIN_PASSWORD", "generated")).toBe("generated");
    expect(storedValue(existing, "RCSEARCH_MONGO_DB", "generated")).toBe("rocketchat");
    expect(storedValue(existing, "RCSEARCH_NOT_THERE", "generated")).toBe("generated");
  });
});

// ------------------------------------------------------- installation names

describe("installationName", () => {
  it("derives the compose project name from the directory", () => {
    // Compose itself uses the directory's basename; naming the installation
    // explicitly keeps that visible and lets two directories differ. The prefix
    // is the project's own rule (PROJECT_RULES 1004).
    expect(installationName("/srv/MyRocketSearch")).toBe("mrs-myrocketsearch");
    expect(installationName("/opt/chat search")).toBe("mrs-chat-search");
  });

  it("never starts with a character a compose project name may not start with", () => {
    expect(installationName("/srv/_intern")).toBe("mrs-intern");
    expect(installationName("/srv/--talk")).toBe("mrs-talk");
    expect(installationName("/")).toBe("mrs-myrocketsearch");
  });

  it("keeps an already valid name as it is", () => {
    expect(installationName("/srv/mrs-fresh_1")).toBe("mrs-fresh_1");
  });

  it("does not prefix a name that already carries the prefix", () => {
    expect(installationName("/srv/mrs-archive")).toBe("mrs-archive");
  });
});

describe("validInstallationName", () => {
  it("accepts what compose accepts and rejects the rest", () => {
    expect(validInstallationName("myrocketsearch")).toBe(true);
    expect(validInstallationName("mrs-fresh_1")).toBe(true);
    expect(validInstallationName("")).toBe(false);
    expect(validInstallationName("-leading")).toBe(false);
    expect(validInstallationName("with space")).toBe(false);
    expect(validInstallationName("Uppercase")).toBe(false);
    expect(validInstallationName("dot.name")).toBe(false);
  });
});

describe("installationNames", () => {
  it("lists the names compose creates for one installation", () => {
    // The names this installation will occupy — the check compares them with
    // what the Docker host already carries. Container and volume names follow
    // compose's own pattern: <project>-<service>-1 and <project>_<volume>.
    const names = installationNames("chat", { opensearch: "chat_data", search: "chat_store" });

    expect(names.containers).toContain("chat-opensearch-1");
    expect(names.containers).toContain("chat-rc-search-1");
    expect(names.containers).toContain("chat-rc-search-indexer-1");
    expect(names.volumes).toEqual(["chat_data", "chat_store"]);
    expect(names.networks).toEqual(["chat_default", "chat_extract"]);
  });
});

describe("defaultVolumeNames", () => {
  it("prefixes the volume names with the installation name", () => {
    expect(defaultVolumeNames("chat")).toEqual({ opensearch: "chat_opensearch-data", search: "chat_search-data" });
  });
});

describe("foreignResources", () => {
  const names = installationNames("chat", defaultVolumeNames("chat"));

  it("names a volume of the wanted name that belongs to another project", () => {
    const resources: DockerResource[] = [
      { kind: "volume", name: "chat_opensearch-data", project: "other" },
    ];

    expect(foreignResources(resources, names, "chat", true)).toEqual([
      { kind: "volume", name: "chat_opensearch-data", project: "other" },
    ]);
  });

  it("names a resource of that name without any compose project", () => {
    const resources: DockerResource[] = [{ kind: "container", name: "chat-opensearch-1" }];

    expect(foreignResources(resources, names, "chat", true)).toHaveLength(1);
  });

  it("ignores resources whose name this installation does not use", () => {
    // A foreign container called mrs-opensearch is exactly what the unique names
    // are for: it is neither named like us nor touched.
    const resources: DockerResource[] = [
      { kind: "container", name: "mrs-opensearch", project: "myrocketsearch" },
      { kind: "volume", name: "mrs-opensearch-data", project: "myrocketsearch" },
    ];

    expect(foreignResources(resources, names, "chat", true)).toEqual([]);
  });

  it("takes its own project's resources as its own on a run that has an .env", () => {
    // The acceptance case "own project: no abort": the second run of the same
    // installation meets the resources it created itself.
    const resources: DockerResource[] = [{ kind: "volume", name: "chat_opensearch-data", project: "chat" }];

    expect(foreignResources(resources, names, "chat", false)).toEqual([]);
  });

  it("does not trust the label on a first run, where nothing can be its own yet", () => {
    // Without an .env this directory owns nothing, so a resource that carries the
    // same project label belongs to another installation with the same name.
    const resources: DockerResource[] = [{ kind: "volume", name: "chat_opensearch-data", project: "chat" }];

    expect(foreignResources(resources, names, "chat", true)).toHaveLength(1);
  });
});

describe("ownedLegacy", () => {
  it("recognises the fixed names of an installation from before K-106", () => {
    const resources: DockerResource[] = [
      { kind: "container", name: "mrs-opensearch", project: "myrocketsearch" },
      { kind: "volume", name: "mrs-search-data", project: "myrocketsearch" },
      { kind: "volume", name: "mrs-opensearch-data", project: "somebody-else" },
    ];

    expect(ownedLegacy(resources, "myrocketsearch")).toEqual({
      containers: ["mrs-opensearch"],
      volumes: ["mrs-search-data"],
    });
  });

  it("finds nothing when only this installation's own names exist", () => {
    const resources: DockerResource[] = [{ kind: "volume", name: "chat_opensearch-data", project: "chat" }];

    expect(ownedLegacy(resources, "chat")).toEqual({ containers: [], volumes: [] });
  });
});

describe("freeSubnets", () => {
  it("skips every range a network on the host already uses", () => {
    // Two installations on one machine with the same fixed 10.99.97.0/24 would
    // refuse to start ("Pool overlaps with other one on this address space").
    expect(freeSubnets(["10.99.97.0/24", "10.99.99.0/24"], 2)).toEqual(["10.99.0.0/24", "10.99.1.0/24"]);
  });

  it("counts a range as taken when it overlaps, not only when it is identical", () => {
    expect(freeSubnets(["10.99.0.0/23"], 1)).toEqual(["10.99.2.0/24"]);
  });

  it("understands a host address written without a prefix", () => {
    expect(freeSubnets(["10.99.0.5"], 1)).toEqual(["10.99.1.0/24"]);
  });

  it("gives up with the range it searched when nothing is free", () => {
    const all = Array.from({ length: 256 }, (_, index) => `10.99.${index}.0/24`);
    expect(() => freeSubnets(all, 1)).toThrow(/10\.99\.0\.0\/16/);
  });
});
