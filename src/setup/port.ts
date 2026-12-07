// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The published port of the search service (K-106).
 *
 * `init` used to leave the port to the compose file, which named 8080 — on a
 * machine where that port already belongs to something else the start failed.
 * The run now probes from 127.0.0.1 and writes the port it found into `.env`.
 *
 * A probe is a statement about one moment: between it and `docker compose up -d`
 * the port can be taken by another program. That gap is documented, not closed —
 * binding the port for the whole time would need a process that outlives the run.
 */

import { createServer } from "node:net";

/** Whether this run can bind 127.0.0.1:<port> right now. */
export function isPortFree(port: number, host = "127.0.0.1"): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.unref();
    server.once("error", () => {
      // Any error means "not usable by this run": EADDRINUSE is the case this
      // function asks about, and EACCES or EADDRNOTAVAIL lead to a start that
      // fails later instead. Answering "free" there would hide the cause.
      resolve(false);
    });
    server.listen({ port, host, exclusive: true }, () => {
      server.close(() => resolve(true));
    });
  });
}

/**
 * The first port from `start` on that the probe reports free. A taken port is a
 * normal finding, not an error — only a range with nothing free is one, and then
 * the message names the range it tried.
 */
export async function firstFreePort(
  start: number,
  free: (port: number) => Promise<boolean>,
  attempts = 50,
): Promise<number> {
  for (let offset = 0; offset < attempts; offset += 1) {
    const port = start + offset;
    if (await free(port)) return port;
  }
  throw new Error(
    `no free port in ${start}..${start + attempts - 1} on 127.0.0.1; ` +
      "free a port in that range or set RCSEARCH_HOST_PORT in .env to a free one",
  );
}
