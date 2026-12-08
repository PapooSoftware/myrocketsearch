// SPDX-License-Identifier: AGPL-3.0-only

/**
 * What `init` learns from the Docker socket (K-099): the network of the existing
 * Rocket.Chat installation, the name its containers answer to inside it, the
 * port it listens on and the parts of its MongoDB address.
 *
 * The socket is root-equivalent, so it stays optional: discovery only issues GET
 * requests, and the single write is the restart of the Rocket.Chat container
 * after `init` changed its settings in the database (Rocket.Chat reads them on
 * start). A `:ro` mount does not limit the API — the socket is a socket — which
 * is why the write is this one call and nothing else. Without the socket `init`
 * asks instead of guessing and names the restart. Reach addresses and
 * configuration addresses are kept apart on purpose — the installation talks to
 * `<service>:3000`, while a run on the host's network reaches the container by
 * its IP.
 */

import { request as httpRequest } from "node:http";
import { internalRocketChatUrl, parseMongoUrl, type DockerResource, type MongoTarget } from "./init.ts";

/** The one call shape discovery needs from the Docker Engine API. */
export type DockerRequest = (path: string) => Promise<{ status: number; body: string }>;

function socketCall(socketPath: string, method: "GET" | "POST", path: string, timeoutMs: number): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ socketPath, path, method, headers: { host: "docker" } }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    request.on("error", reject);
    request.setTimeout(timeoutMs, () => request.destroy(new Error(`the Docker socket did not answer within ${timeoutMs / 1000} s`)));
    request.end();
  });
}

/** The Engine API over the Unix socket; no CLI in the image, no extra package. */
export function dockerSocketRequest(socketPath = "/var/run/docker.sock"): DockerRequest {
  return (path: string) => socketCall(socketPath, "GET", path, 10_000);
}

/**
 * Restarts one container and returns when Docker reports it started again.
 * Docker stops the container with a grace period of 30 s, then starts it.
 */
export function dockerRestart(socketPath = "/var/run/docker.sock"): (container: string) => Promise<void> {
  return async (container: string) => {
    const { status, body } = await socketCall(socketPath, "POST", `/containers/${encodeURIComponent(container)}/restart?t=30`, 90_000);
    if (status !== 204) throw new Error(`Docker answered ${status} to the restart of ${container}: ${body.trim().slice(0, 200)}`);
  };
}

interface ContainerSummary {
  Id: string;
  Names?: string[];
  Image?: string;
  Labels?: Record<string, string>;
  Ports?: Array<{ PrivatePort?: number; PublicPort?: number; Type?: string; IP?: string }> | null;
}

interface ContainerNet {
  IPAddress?: string;
  Aliases?: string[] | null;
}

interface ContainerDetail {
  Name?: string;
  Config?: {
    Env?: string[] | null;
    ExposedPorts?: Record<string, unknown> | null;
    Labels?: Record<string, string> | null;
  };
  NetworkSettings?: { Networks?: Record<string, ContainerNet> | null };
}

/** What the socket said about the installation. */
export interface DockerDiscovery {
  /** Docker network the service containers have to join. */
  network: string;
  /** Name Rocket.Chat answers to inside that network. */
  serviceName: string;
  /** Address the run uses to reach Rocket.Chat's API. */
  adminUrl: string;
  /** Address Rocket.Chat's containers answer to inside the network. */
  internalUrl: string;
  /** MongoDB as the installation sees it, credentials removed. */
  mongo: MongoTarget;
  /** Address the run uses to reach MongoDB (container IP), when it could be identified. */
  mongoReachHost?: string;
  /** The Rocket.Chat container (id), for the restart after the settings changed. */
  container: string;
  /**
   * Address of the reverse proxy in the Rocket.Chat network, when exactly one
   * container there publishes a web port — the value `RCSEARCH_TRUST_PROXY`
   * needs, because a proxy in a container does not arrive from loopback.
   */
  trustProxy?: string;
  /** Notes for the summary: what was found and what was assumed. */
  notes: string[];
}

const NETWORKS_TO_IGNORE = new Set(["bridge", "host", "none"]);

/**
 * Rocket.Chat by its compose service or its image, never by the container name:
 * a compose project called rocketchat-docker names its proxy rocketchat-web and
 * its database rocketchat-db, and the proxy's locally built image is called
 * rocketchat-docker-apache (seen on the first production installation, 1.1.1).
 * The image counts by the last part of its repository path — rocket.chat or
 * rocketchat, as Rocket.Chat publishes it — not by a substring.
 */
function isRocketChat(container: ContainerSummary): boolean {
  const service = container.Labels?.["com.docker.compose.service"];
  if (service === "rocketchat" || service === "rocket.chat") return true;
  const repository = ((container.Image ?? "").toLowerCase().split("@")[0] ?? "").replace(/:[^/:]*$/, "");
  const last = repository.split("/").pop() ?? "";
  return last === "rocket.chat" || last === "rocketchat";
}

function isMongo(container: ContainerSummary): boolean {
  const service = container.Labels?.["com.docker.compose.service"];
  if (service === "mongo" || service === "mongodb") return true;
  const image = (container.Image ?? "").toLowerCase();
  return image.includes("mongo");
}

function nameOf(container: ContainerSummary): string {
  return (container.Names?.[0] ?? "").replace(/^\//, "");
}

function envOf(detail: ContainerDetail): Record<string, string> {
  const values: Record<string, string> = {};
  for (const entry of detail.Config?.Env ?? []) {
    const equals = entry.indexOf("=");
    if (equals === -1) continue;
    values[entry.slice(0, equals)] = entry.slice(equals + 1);
  }
  return values;
}

async function getJson<T>(request: DockerRequest, path: string): Promise<T> {
  const response = await request(path);
  if (response.status !== 200) {
    throw new Error(`Docker socket answered ${response.status} for ${path}: ${response.body.slice(0, 200)}`);
  }
  return JSON.parse(response.body) as T;
}

/** The network a container is in that also carries the given name as alias. */

/** A container that publishes a web port to the host and sits in the network. */
export interface ProxyCandidate {
  address: string;
  name: string;
}

/** The ports a reverse proxy publishes to the host. */
const PROXY_PORTS = new Set([80, 443]);

/**
 * Image and service names that serve as a reverse proxy in front of a web app.
 *
 * A container that publishes port 80 is not a proxy by that alone — a Grafana, an
 * older Rocket.Chat, any web app qualifies. Trusting its forwarded address would
 * turn `X-Forwarded-For` into a free pass past the per-connection limits, so the
 * address is only taken when the container names itself as one of these.
 */
const PROXY_HINTS = [
  "traefik",
  "nginx",
  "openresty",
  "tengine",
  "haproxy",
  "caddy",
  "httpd",
  "apache",
  "envoy",
  "varnish",
  "lighttpd",
  "swag",
  "kong",
  "pound",
];

function looksLikeProxy(entry: ContainerSummary): boolean {
  const words = [entry.Image ?? "", entry.Labels?.["com.docker.compose.service"] ?? "", nameOf(entry)]
    .join(" ")
    .toLowerCase();
  return PROXY_HINTS.some((hint) => words.includes(hint));
}

/** What a network said about the containers that publish a web port in it. */
export interface ProxyLookup {
  /** Containers with an address in the network that publish 80 or 443 and look like a proxy. */
  proxies: ProxyCandidate[];
  /** The same, but not recognisable as a proxy — named so the caller can say so. */
  unknown: string[];
}

async function proxiesIn(
  request: DockerRequest,
  containers: ContainerSummary[],
  network: string,
  skip: Set<string>,
): Promise<ProxyLookup> {
  const publishing = containers.filter(
    (entry) =>
      !skip.has(entry.Id) &&
      (entry.Ports ?? []).some((port) => port.PublicPort !== undefined && PROXY_PORTS.has(port.PublicPort)),
  );
  const proxies: ProxyCandidate[] = [];
  const unknown: string[] = [];
  for (const entry of publishing) {
    let address = "";
    try {
      const detail = await getJson<ContainerDetail>(request, `/containers/${entry.Id}/json`);
      address = detail.NetworkSettings?.Networks?.[network]?.IPAddress ?? "";
    } catch {
      // A container that vanished between the listing and the detail is no
      // candidate; its address would be a guess.
      continue;
    }
    if (address.length === 0) continue;
    if (looksLikeProxy(entry)) proxies.push({ address, name: nameOf(entry) });
    else unknown.push(nameOf(entry));
  }
  return { proxies, unknown };
}

/**
 * The reverse proxies in front of an installation, and the containers that
 * publish a web port without naming themselves as one.
 *
 * More than one candidate is no answer — the caller says so instead of taking
 * the first. The installation's own containers (Rocket.Chat, MongoDB) are never
 * candidates, however they publish their ports.
 */
export async function proxyLookup(request: DockerRequest, network: string): Promise<ProxyLookup> {
  const containers = await getJson<ContainerSummary[]>(request, "/containers/json");
  const own = new Set(containers.filter((entry) => isRocketChat(entry) || isMongo(entry)).map((entry) => entry.Id));
  return proxiesIn(request, containers, network, own);
}

/** Only the candidates, for the callers that do not need to name the rest. */
export async function proxyCandidates(request: DockerRequest, network: string): Promise<ProxyCandidate[]> {
  return (await proxyLookup(request, network)).proxies;
}

/**
 * Finds the installation and answers the questions `init` would otherwise ask.
 *
 * Throws with a readable message when the socket answers but the installation
 * cannot be identified — the caller then falls back to asking, and the operator
 * learns why discovery did not help. With more than one candidate, the run
 * refuses instead of taking the first: the chosen container decides where the
 * administrative passwords are sent and which database is written.
 */
export async function discoverInstallation(
  request: DockerRequest,
  options: { container?: string } = {},
): Promise<DockerDiscovery> {
  const containers = await getJson<ContainerSummary[]>(request, "/containers/json");
  const candidates = containers.filter(isRocketChat);
  const chosen = options.container === undefined ? undefined : candidates.find((entry) => nameOf(entry) === options.container);
  if (options.container !== undefined && chosen === undefined) {
    throw new Error(
      `no running Rocket.Chat container is named "${options.container}"; available: ${candidates.map(nameOf).join(", ") || "none"}`,
    );
  }
  if (chosen === undefined && candidates.length > 1) {
    throw new Error(
      `more than one Rocket.Chat container is running (${candidates.map((entry) => `${nameOf(entry)} [${entry.Image}]`).join(", ")}). ` +
        "init refuses to guess which one is the installation: set MRS_INIT_RC_CONTAINER to the name, or leave the Docker socket away and answer the questions.",
    );
  }
  const candidate = chosen ?? candidates[0];
  if (candidate === undefined) {
    throw new Error("no running Rocket.Chat container found on this Docker host");
  }
  const detail = await getJson<ContainerDetail>(request, `/containers/${candidate.Id}/json`);
  const mongoUrl = envOf(detail).MONGO_URL;
  if (typeof mongoUrl !== "string" || mongoUrl.length === 0) {
    throw new Error("the Rocket.Chat container carries no MONGO_URL, so its database cannot be found");
  }
  const mongo = parseMongoUrl(mongoUrl);
  const project = detail.Config?.Labels?.["com.docker.compose.project"];

  const networks = Object.entries(detail.NetworkSettings?.Networks ?? {}).filter(
    ([name]) => !NETWORKS_TO_IGNORE.has(name),
  );
  if (networks.length === 0) {
    throw new Error("the Rocket.Chat container is in no Docker network of its own");
  }
  // The installation's network is the one its own MongoDB container also has an
  // address in; `_internal` is the name `docker compose` gives the private side.
  // Every other network of the Rocket.Chat container (a proxy's, say) carries an
  // address that can be reached but is not where MongoDB answers.
  const mongoContainer = await mongoContainerOf(request, containers, mongo.host, project);
  const mongoNetworks = mongoContainer?.networks ?? [];
  const [network, netDetail] =
    networks.find(([name]) => mongoNetworks.includes(name)) ??
    networks.find(([name]) => name.endsWith("_internal")) ??
    networks.find(([, net]) => (net.IPAddress ?? "").length > 0) ??
    (networks[0] as [string, ContainerNet]);

  const labels = detail.Config?.Labels ?? {};
  const alias = (netDetail.Aliases ?? []).find((entry) => /rocket.?chat/i.test(entry));
  const serviceName = labels["com.docker.compose.service"] ?? alias ?? (detail.Name ?? "rocketchat").replace(/^\//, "");
  const port = exposedPort(detail);
  const ip = netDetail.IPAddress ?? "";
  const adminUrl = ip.length > 0 ? `http://${ip}:${port}` : `http://${serviceName}:${port}`;
  // Shown before the first password is typed: these are the addresses the
  // administrative credentials travel to.
  const notes: string[] = [
    `Rocket.Chat container ${(detail.Name ?? candidate.Id.slice(0, 12)).replace(/^\//, "")}: network ${network}, service name ${serviceName}`,
    `Rocket.Chat calls go to ${adminUrl}; the service uses ${internalRocketChatUrl(serviceName, port)}`,
    mongoContainer === undefined
      ? "the MongoDB container could not be identified unambiguously; init asks for its address"
      : `MongoDB is reached at ${mongoContainer.ip}:${mongo.port} (service name ${mongo.host})`,
  ];
  if (ip.length === 0) notes.push("the container has no IP on that network; init reaches it by the service name");

  // P7: a proxy in its own container does not arrive from loopback. The one
  // container in this network that publishes a web port AND names itself as a
  // proxy is the one; two are no answer, and a web port alone is no proof.
  const lookup = await proxiesIn(
    request,
    containers,
    network,
    new Set([candidate.Id, ...(mongoContainer === undefined ? [] : [mongoContainer.id])]),
  );
  const proxy = lookup.proxies.length === 1 ? lookup.proxies[0] : undefined;
  if (proxy !== undefined) {
    notes.push(`the reverse proxy is ${proxy.name} at ${proxy.address} in ${network}; RCSEARCH_TRUST_PROXY gets that address`);
    if (lookup.unknown.length > 0) {
      notes.push(`${lookup.unknown.join(", ")} also publishes a web port there but does not look like a proxy; it is left alone`);
    }
  } else if (lookup.proxies.length > 1) {
    notes.push(
      `more than one container publishes port 80 or 443 in ${network} (${lookup.proxies.map((entry) => entry.name).join(", ")}); ` +
        "no address is taken from that — set RCSEARCH_TRUST_PROXY by hand to the proxy's address",
    );
  } else if (lookup.unknown.length > 0) {
    notes.push(
      `${lookup.unknown.join(", ")} publishes port 80 or 443 in ${network} but does not look like a proxy; ` +
        "no address is taken from it — set RCSEARCH_TRUST_PROXY by hand if that container is the proxy",
    );
  }

  return {
    network,
    serviceName,
    adminUrl,
    internalUrl: internalRocketChatUrl(serviceName, port),
    mongo,
    ...(mongoContainer === undefined ? {} : { mongoReachHost: mongoContainer.ip }),
    ...(proxy === undefined ? {} : { trustProxy: proxy.address }),
    container: candidate.Id,
    notes,
  };
}

/**
 * The MongoDB container of this installation: exactly one candidate, in the same
 * compose project as Rocket.Chat. A name match alone is not enough — the
 * container is usually called `<project>-mongo-1`, and `mongo` is only an alias
 * inside the network.
 */
async function mongoContainerOf(
  request: DockerRequest,
  containers: ContainerSummary[],
  host: string,
  project: string | undefined,
): Promise<{ id: string; ip: string; networks: string[] } | undefined> {
  const all = containers.filter(isMongo);
  // With a compose project the membership is decided; without one (Rocket.Chat
  // started by `docker run`) only a name match counts — taking "the only mongo
  // container on the host" would aim the administrative password at a database
  // that belongs to something else.
  const sameProject =
    project === undefined ? [] : all.filter((entry) => entry.Labels?.["com.docker.compose.project"] === project);
  const byName = (project === undefined ? all : sameProject).filter(
    (entry) => nameOf(entry) === host || nameOf(entry).endsWith(`-${host}-1`) || nameOf(entry).endsWith(`_${host}_1`),
  );
  const pool = sameProject.length === 1 ? sameProject : byName;
  if (pool.length !== 1) return undefined;
  try {
    const detail = await getJson<ContainerDetail>(request, `/containers/${(pool[0] as ContainerSummary).Id}/json`);
    const nets = detail.NetworkSettings?.Networks ?? {};
    const names = Object.keys(nets).filter((name) => !NETWORKS_TO_IGNORE.has(name));
    const ip = (Object.entries(nets).find(([name, net]) => !NETWORKS_TO_IGNORE.has(name) && (net.IPAddress ?? "").length > 0)?.[1].IPAddress) ?? "";
    return { id: (pool[0] as ContainerSummary).Id, ip, networks: names };
  } catch {
    return undefined;
  }
}

function exposedPort(detail: ContainerDetail): number {
  const ports = Object.keys(detail.Config?.ExposedPorts ?? {})
    .map((entry) => Number(entry.split("/")[0]))
    .filter((port) => Number.isInteger(port) && port > 0);
  if (ports.includes(3000)) return 3000;
  const first = ports.sort((a, b) => a - b)[0];
  if (first === undefined) throw new Error("the Rocket.Chat container exposes no port");
  return first;
}

// ------------------------------------------------------- name check (K-106)

interface VolumeSummary {
  Name?: string;
  Labels?: Record<string, string> | null;
}

interface NetworkSummary {
  Name?: string;
  Labels?: Record<string, string> | null;
  IPAM?: { Config?: Array<{ Subnet?: string }> | null } | null;
}

/**
 * Every container, volume and network of the Docker host, with the compose
 * project it belongs to.
 *
 * `init` compares these with the names this installation will occupy: a resource
 * of the same name in another project is what breaks a start — or, worse, what
 * silently mounts a foreign volume. Stopped containers are listed as well
 * (`all=1`): a stopped container holds its name just as a running one does.
 *
 * A socket that answers an error makes this throw. The caller turns that into a
 * "not checked" line; an empty list would read as "nothing collides".
 */
export async function listResources(request: DockerRequest): Promise<DockerResource[]> {
  const containers = await getJson<ContainerSummary[]>(request, "/containers/json?all=1");
  const volumes = await getJson<{ Volumes?: VolumeSummary[] | null }>(request, "/volumes");
  const networks = await getJson<NetworkSummary[]>(request, "/networks");

  const resources: DockerResource[] = [];
  for (const container of containers) {
    const project = container.Labels?.["com.docker.compose.project"];
    const ports = (container.Ports ?? [])
      .map((entry) => entry.PublicPort)
      .filter((port): port is number => typeof port === "number" && port > 0);
    resources.push({
      kind: "container",
      name: nameOf(container),
      ...(project === undefined ? {} : { project }),
      ...(ports.length === 0 ? {} : { ports }),
    });
  }
  for (const volume of volumes.Volumes ?? []) {
    if (volume.Name === undefined) continue;
    const project = volume.Labels?.["com.docker.compose.project"];
    resources.push({ kind: "volume", name: volume.Name, ...(project === undefined ? {} : { project }) });
  }
  for (const network of networks) {
    if (network.Name === undefined) continue;
    const project = network.Labels?.["com.docker.compose.project"];
    const subnets = (network.IPAM?.Config ?? [])
      .map((entry) => entry.Subnet)
      .filter((subnet): subnet is string => typeof subnet === "string" && subnet.length > 0);
    resources.push({
      kind: "network",
      name: network.Name,
      ...(project === undefined ? {} : { project }),
      ...(subnets.length === 0 ? {} : { subnets }),
    });
  }
  return resources;
}
