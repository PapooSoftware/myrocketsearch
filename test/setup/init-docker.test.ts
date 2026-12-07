// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { discoverInstallation, listResources, type DockerRequest } from "../../src/setup/init-docker.ts";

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
