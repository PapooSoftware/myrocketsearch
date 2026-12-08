// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { discoverInstallation, listResources, proxyCandidates, type DockerRequest } from "../../src/setup/init-docker.ts";

/**
 * A Docker Engine API that answers from a table. Paths are matched exactly, so a
 * test states which call it expects to be made.
 */
function fakeDocker(routes: Record<string, unknown>): { request: DockerRequest; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    request: async (path: string) => {
      calls.push(path);
      const body = routes[path];
      if (body === undefined) return { status: 404, body: '{"message":"not found"}' };
      return { status: 200, body: JSON.stringify(body) };
    },
  };
}

const ROCKETCHAT_ID = "aaaaaaaaaaaa";
const MONGO_ID = "bbbbbbbbbbbb";

/** A Rocket.Chat container in a compose network, next to its MongoDB. */
function installation(overrides: { networks?: Record<string, unknown>; mongoUrl?: string; exposed?: Record<string, unknown> } = {}) {
  return {
    "/containers/json": [
      {
        Id: ROCKETCHAT_ID,
        Names: ["/mrs-rocketchat-1"],
        Image: "registry.rocket.chat/rocketchat/rocket.chat:8.9.0",
        Labels: { "com.docker.compose.service": "rocketchat", "com.docker.compose.project": "mrs" },
      },
      {
        Id: MONGO_ID,
        Names: ["/mrs-mongo-1"],
        Image: "mongo:8.0.38",
        Labels: { "com.docker.compose.service": "mongo", "com.docker.compose.project": "mrs" },
      },
    ],
    [`/containers/${ROCKETCHAT_ID}/json`]: {
      Name: "/mrs-rocketchat",
      Config: {
        Env: [
          `MONGO_URL=${overrides.mongoUrl ?? "mongodb://mrs-admin:pw@mongo:27017/rocketchat?replicaSet=rs0&authSource=admin"}`,
          "ROOT_URL=http://127.0.0.1:13000",
        ],
        ExposedPorts: overrides.exposed ?? { "3000/tcp": null },
        Labels: { "com.docker.compose.service": "rocketchat" },
      },
      NetworkSettings: {
        Networks: overrides.networks ?? {
          mrs_default: { IPAddress: "172.19.0.3", Aliases: ["rocketchat", ROCKETCHAT_ID] },
          browser_internal: { IPAddress: "", Aliases: ["rocketchat-worker"] },
        },
      },
    },
    [`/containers/${MONGO_ID}/json`]: {
      Name: "/mrs-mongo",
      Config: { Env: [], ExposedPorts: { "27017/tcp": null }, Labels: {} },
      NetworkSettings: { Networks: { mrs_default: { IPAddress: "172.19.0.2", Aliases: ["mongo"] } } },
    },
  };
}

describe("discoverInstallation", () => {
  it("does not take a proxy or database container for Rocket.Chat because of its name (1.1.1)", async () => {
    // A compose project named rocketchat-docker (seen on the first production
    // installation, 08.12.2026): its proxy and database carry "rocketchat" in the
    // container name, the proxy even in its locally built image name. 1.1.0
    // counted all three and refused to guess.
    const routes = installation();
    (routes["/containers/json"] as unknown[]).push(
      {
        Id: "cccccccccccc",
        Names: ["/rocketchat-web"],
        Image: "rocketchat-docker-apache",
        Labels: { "com.docker.compose.service": "apache", "com.docker.compose.project": "rocketchat-docker" },
      },
      {
        Id: "dddddddddddd",
        Names: ["/rocketchat-db"],
        Image: "mongo:8.2.5",
        Labels: { "com.docker.compose.service": "db", "com.docker.compose.project": "rocketchat-docker" },
      },
    );
    const docker = fakeDocker(routes);

    const discovery = await discoverInstallation(docker.request);

    expect(discovery.serviceName).toBe("rocketchat");
    expect(discovery.internalUrl).toBe("http://rocketchat:3000");
  });

  it("still finds Rocket.Chat by its image without a compose label", async () => {
    const routes = installation();
    const list = routes["/containers/json"] as Array<{ Labels?: Record<string, string>; Names: string[] }>;
    const rocketChat = list[0];
    if (rocketChat === undefined) throw new Error("the fixture lists no container");
    rocketChat.Labels = {};
    rocketChat.Names = ["/chat"];
    const docker = fakeDocker(routes);

    const discovery = await discoverInstallation(docker.request);

    expect(discovery.internalUrl).toBe("http://rocketchat:3000");
  });

  it("reads network, service name, port and MongoDB from the running installation", async () => {
    const docker = fakeDocker(installation());

    const discovery = await discoverInstallation(docker.request);

    expect(discovery.network).toBe("mrs_default");
    expect(discovery.serviceName).toBe("rocketchat");
    expect(discovery.internalUrl).toBe("http://rocketchat:3000");
    expect(discovery.adminUrl).toBe("http://172.19.0.3:3000");
    expect(discovery.mongo).toEqual({
      host: "mongo",
      port: 27017,
      database: "rocketchat",
      replicaSet: "rs0",
      authSource: "admin",
    });
  });

  it("reaches MongoDB by the container IP, because the service name only resolves inside the network", async () => {
    // The run does not sit in the installation's network: `mongo` is no name for
    // it, the container's address is.
    const docker = fakeDocker(installation());

    const discovery = await discoverInstallation(docker.request);

    expect(discovery.mongoReachHost).toBe("172.19.0.2");
  });

  it("prefers the network its own MongoDB shares over another one", async () => {
    const docker = fakeDocker(
      installation({
        networks: {
          published: { IPAddress: "10.99.0.9", Aliases: ["rocketchat"] },
          mrs_default: { IPAddress: "172.19.0.3", Aliases: ["rocketchat"] },
        },
      }),
    );

    const discovery = await discoverInstallation(docker.request);

    expect(discovery.network).toBe("mrs_default");
    expect(discovery.adminUrl).toBe("http://172.19.0.3:3000");
  });

  it("takes the exposed port when the container does not listen on 3000", async () => {
    const docker = fakeDocker(installation({ exposed: { "8080/tcp": null } }));

    const discovery = await discoverInstallation(docker.request);

    expect(discovery.adminUrl).toBe("http://172.19.0.3:8080");
    expect(discovery.internalUrl).toBe("http://rocketchat:8080");
  });

  it("names the reason when no Rocket.Chat container is running", async () => {
    const docker = fakeDocker({ "/containers/json": [{ Id: "c", Names: ["/other"], Image: "nginx:1", Labels: {} }] });

    await expect(discoverInstallation(docker.request)).rejects.toThrow(/no running Rocket\.Chat container/);
  });

  it("names the reason when the container carries no MONGO_URL", async () => {
    const routes = installation();
    (routes[`/containers/${ROCKETCHAT_ID}/json`] as { Config: { Env: string[] } }).Config.Env = ["ROOT_URL=http://x"];
    const docker = fakeDocker(routes);

    await expect(discoverInstallation(docker.request)).rejects.toThrow(/no MONGO_URL/);
  });

  it("reports a socket that answers with an error instead of pretending to know", async () => {
    const request: DockerRequest = async () => ({ status: 500, body: "boom" });

    await expect(discoverInstallation(request)).rejects.toThrow(/Docker socket answered 500/);
  });
});

describe("discoverInstallation on a host with two installations", () => {
  it("refuses instead of taking the first container it sees", async () => {
    // The chosen container decides where the administrative passwords go and
    // which database is written; "the first one" is no choice.
    const routes = installation();
    const second = routes["/containers/json"] as Array<Record<string, unknown>>;
    second.push({
      Id: "cccccccccccc",
      Names: ["/old-rocketchat"],
      Image: "rocketchat/rocket.chat:7.0.0",
      Labels: { "com.docker.compose.service": "rocketchat", "com.docker.compose.project": "old" },
    });
    const docker = fakeDocker(routes);

    await expect(discoverInstallation(docker.request)).rejects.toThrow(/more than one Rocket\.Chat container.*MRS_INIT_RC_CONTAINER/s);
  });

  it("takes the container the operator names", async () => {
    const routes = installation();
    const second = routes["/containers/json"] as Array<Record<string, unknown>>;
    second.push({
      Id: "cccccccccccc",
      Names: ["/old-rocketchat"],
      Image: "rocketchat/rocket.chat:7.0.0",
      Labels: { "com.docker.compose.service": "rocketchat", "com.docker.compose.project": "old" },
    });

    const discovery = await discoverInstallation(fakeDocker(routes).request, { container: "mrs-rocketchat-1" });

    expect(discovery.internalUrl).toBe("http://rocketchat:3000");
  });

  it("names the addresses the administrative credentials go to", async () => {
    const discovery = await discoverInstallation(fakeDocker(installation()).request);

    expect(discovery.notes.join("\n")).toContain("http://172.19.0.3:3000");
    expect(discovery.notes.join("\n")).toContain("172.19.0.2");
  });
});

describe("discoverInstallation without a compose project label", () => {
  it("does not adopt an unrelated mongo container, and says it asks", async () => {
    // Rocket.Chat via `docker run`, next to it a foreign mongo container: without
    // a project label and without a name match, "the only mongo" would be a foreign one.
    const routes = installation();
    const rcDetail = routes[`/containers/${ROCKETCHAT_ID}/json`] as {
      Config: { Labels: Record<string, string> };
    };
    delete rcDetail.Config.Labels["com.docker.compose.project"];
    // A name that does not carry the service (`db`), and no project label: here
    // init must not guess which mongo is meant.
    const mongoDetail = routes[`/containers/${MONGO_ID}/json`] as { Name: string };
    mongoDetail.Name = "/db";
    const mongoSummary = (routes["/containers/json"] as Array<{ Id: string; Names: string[] }>).find(
      (entry) => entry.Id === MONGO_ID,
    );
    if (mongoSummary !== undefined) mongoSummary.Names = ["/db"];

    const discovery = await discoverInstallation(fakeDocker(routes).request);

    expect(discovery.mongoReachHost).toBeUndefined();
    expect(discovery.notes.join("\n")).toMatch(/could not be identified unambiguously/);
  });

  it("takes the container whose name matches the host in MONGO_URL", async () => {
    const routes = installation();
    const rcDetail = routes[`/containers/${ROCKETCHAT_ID}/json`] as {
      Config: { Labels: Record<string, string> };
    };
    delete rcDetail.Config.Labels["com.docker.compose.project"];
    const mongoDetail = routes[`/containers/${MONGO_ID}/json`] as { Name: string };
    mongoDetail.Name = "/mongo";

    const discovery = await discoverInstallation(fakeDocker(routes).request);

    expect(discovery.mongoReachHost).toBe("172.19.0.2");
  });
});

describe("listResources", () => {
  it("lists containers, volumes and networks with their compose project and subnets", async () => {
    // What the name check needs (K-106): every resource on the host, with the
    // project it belongs to — that label is what separates "mine" from "foreign".
    const docker = fakeDocker({
      "/containers/json?all=1": [
        { Id: "a", Names: ["/mrs-search"], Labels: { "com.docker.compose.project": "mrs" } },
        { Id: "b", Names: ["/loose-container"] },
      ],
      "/volumes": {
        Volumes: [
          { Name: "mrs-opensearch-data", Labels: { "com.docker.compose.project": "mrs" } },
          { Name: "stray-volume" },
        ],
      },
      "/networks": [
        { Name: "mrs_default", Labels: { "com.docker.compose.project": "mrs" }, IPAM: { Config: [{ Subnet: "10.99.99.0/24" }] } },
        { Name: "bridge", IPAM: { Config: [{ Subnet: "172.17.0.0/16" }] } },
      ],
    });

    const resources = await listResources(docker.request);

    expect(resources).toContainEqual({ kind: "container", name: "mrs-search", project: "mrs" });
    expect(resources).toContainEqual({ kind: "container", name: "loose-container" });
    expect(resources).toContainEqual({ kind: "volume", name: "mrs-opensearch-data", project: "mrs" });
    expect(resources).toContainEqual({ kind: "volume", name: "stray-volume" });
    expect(resources).toContainEqual({
      kind: "network",
      name: "mrs_default",
      project: "mrs",
      subnets: ["10.99.99.0/24"],
    });
    expect(resources).toContainEqual({ kind: "network", name: "bridge", subnets: ["172.17.0.0/16"] });
    // Stopped containers hold a name just as a running one does; the listing asks
    // for all of them.
    expect(docker.calls).toContain("/containers/json?all=1");
  });

  it("fails loudly when the socket answers an error", async () => {
    // The caller turns this into a "names not checked" line; a silent empty list
    // would read as "nothing collides".
    await expect(listResources(fakeDocker({}).request)).rejects.toThrow(/answered 404/);
  });
});

describe("discoverInstallation: the reverse proxy in front (P7)", () => {
  /** The installation, plus containers that publish a web port to the host. */
  function withProxies(entries: Array<{ address?: string; ports?: number[]; network?: string }>): Record<string, unknown> {
    const routed = installation();
    const routes = routed as unknown as Record<string, unknown>;
    const list = routes["/containers/json"] as Array<Record<string, unknown>>;
    entries.forEach((entry, index) => {
      const id = `${index}`.repeat(12);
      list.push({
        Id: id,
        Names: [`/mrs-apache-${index}`],
        Image: "httpd:2.4",
        Labels: { "com.docker.compose.service": `apache${index}`, "com.docker.compose.project": "mrs" },
        Ports: (entry.ports ?? [80, 443]).map((port) => ({ PrivatePort: port, PublicPort: port, Type: "tcp" })),
      });
      routes[`/containers/${id}/json`] = {
        Name: `/mrs-apache-${index}`,
        Config: { Env: [], ExposedPorts: { "80/tcp": null }, Labels: {} },
        NetworkSettings: { Networks: { [entry.network ?? "mrs_default"]: { IPAddress: entry.address ?? "172.18.0.5", Aliases: ["apache"] } } },
      };
    });
    return routes;
  }

  it("names the address of the container that publishes a web port in the network", async () => {
    // A proxy in its own container does not arrive from the loopback address:
    // 172.19.0.3 by hand was the production workaround for exactly this.
    const discovery = await discoverInstallation(fakeDocker(withProxies([{}])).request);

    expect(discovery.trustProxy).toBe("172.18.0.5");
    expect(discovery.notes.join("\n")).toContain("172.18.0.5");
  });

  it("says nothing when no container publishes a web port in that network", async () => {
    const routes = withProxies([{ ports: [8080] }]);

    const discovery = await discoverInstallation(fakeDocker(routes).request);

    expect(discovery.trustProxy).toBeUndefined();
  });

  it("ignores a web port published by a container outside the Rocket.Chat network", async () => {
    // A load balancer in front of something else publishes 443 too; its address
    // in another network says nothing about who fronts Rocket.Chat.
    const discovery = await discoverInstallation(fakeDocker(withProxies([{ network: "published" }])).request);

    expect(discovery.trustProxy).toBeUndefined();
  });

  it("refuses to guess between two containers that both publish a web port", async () => {
    const discovery = await discoverInstallation(
      fakeDocker(withProxies([{ address: "172.18.0.5" }, { address: "172.18.0.4" }])).request,
    );

    expect(discovery.trustProxy).toBeUndefined();
    expect(discovery.notes.join("\n")).toMatch(/more than one container.*80 or 443/);
  });

  it("does not take Rocket.Chat itself for the proxy", async () => {
    // A container that is the installation must never be offered as the side to
    // trust: the service would believe its X-Forwarded-For.
    const routes = installation();
    const list = routes["/containers/json"] as Array<Record<string, unknown>>;
    const rocketChat = list.find((entry) => entry.Id === ROCKETCHAT_ID) as Record<string, unknown>;
    rocketChat.Ports = [{ PrivatePort: 80, PublicPort: 80, Type: "tcp" }];

    const discovery = await discoverInstallation(fakeDocker(routes).request);
    expect(discovery.trustProxy).toBeUndefined();

    const candidates = await proxyCandidates(fakeDocker(installation()).request, "mrs_default");
    expect(candidates).toEqual([]);
  });

  it("does not trust a container that publishes a web port but looks like no proxy", async () => {
    // Any web application can publish 80; trusting it would make its forwarded
    // address a free pass past the per-connection limits.
    const routes = withProxies([{}]);
    const list = routes["/containers/json"] as Array<Record<string, unknown>>;
    const names = (entry: Record<string, unknown>): unknown[] => (entry.Names ?? []) as unknown[];
    const candidate = list.find((entry) => names(entry)[0] === "/mrs-apache-0") as Record<string, unknown>;
    candidate.Image = "grafana/grafana:11";
    candidate.Names = ["/mrs-grafana-1"];
    candidate.Labels = { "com.docker.compose.service": "grafana", "com.docker.compose.project": "mrs" };

    const discovery = await discoverInstallation(fakeDocker(routes).request);

    expect(discovery.trustProxy).toBeUndefined();
    expect(discovery.notes.join("\n")).toMatch(/mrs-grafana-1.*does not look like a proxy/);
  });
});
