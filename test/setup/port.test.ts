// SPDX-License-Identifier: AGPL-3.0-only

import { createServer, type AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { firstFreePort, isPortFree } from "../../src/setup/port.ts";

describe("isPortFree", () => {
  it("reports a port as taken while something listens on it", async () => {
    // A real listening socket on 127.0.0.1:0 — the kernel picks the port, so the
    // test cannot collide with anything else on the machine.
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    await expect(isPortFree(port)).resolves.toBe(false);

    await new Promise<void>((resolve) => server.close(() => resolve()));
    await expect(isPortFree(port)).resolves.toBe(true);
  });

  it("reports a port this run may not bind as not free", async () => {
    // A privileged port answers EACCES instead of EADDRINUSE; "free" there would
    // pick a port that the start cannot publish. Skipped as root, where the bind
    // succeeds and there is no error path to observe.
    if (process.getuid?.() === 0) return;
    await expect(isPortFree(1)).resolves.toBe(false);
  });
});

describe("firstFreePort", () => {
  it("takes the first port the probe reports free", async () => {
    expect(await firstFreePort(8080, async () => true)).toBe(8080);
  });

  it("skips a taken port instead of failing", async () => {
    // The fresh test that motivated K-106: 8080 belonged to a foreign nginx.
    expect(await firstFreePort(8080, async (port) => port !== 8080)).toBe(8081);
  });

  it("names the range it tried when no port is free", async () => {
    await expect(firstFreePort(8080, async () => false, 3)).rejects.toThrow(/8080\.\.8082/);
  });
});
