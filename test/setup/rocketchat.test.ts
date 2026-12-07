// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loginAdmin, RocketChatSetupClient, type SetupFetch } from "../../src/setup/rocketchat.ts";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

/** A Rocket.Chat that answers without standing on the network. */
function recorder(
  answer: (call: Call) => { status: number; text: string },
): { fetch: SetupFetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl: SetupFetch = async (url, init) => {
    const call: Call = { url, method: init?.method ?? "GET", headers: init?.headers ?? {}, ...(init?.body === undefined ? {} : { body: init.body }) };
    calls.push(call);
    const result = answer(call);
    return { status: result.status, text: async () => result.text };
  };
  return { fetch: fetchImpl, calls };
}

const session = { userId: "u-admin", authToken: "token-1" };
const password = "MRS-Testpasswort-2026!";

describe("RocketChatSetupClient.setSetting", () => {
  it("confirms the write call with the SHA-256 of the password", async () => {
    const { fetch, calls } = recorder(() => ({ status: 200, text: '{"success":true}' }));
    const client = new RocketChatSetupClient({ url: "http://127.0.0.1:3000", session, password, fetchImpl: fetch });

    await client.setSetting("Layout_Home_Body", "<div id=\"rc-search-root\"></div>");

    // Without these two headers 8.9 answers 400 "TOTP Required"
    // (own/reports/compat/8.9.md): the write call then only appears to succeed.
    expect(calls[0]?.headers["x-2fa-method"]).toBe("password");
    expect(calls[0]?.headers["x-2fa-code"]).toBe(createHash("sha256").update(password, "utf8").digest("hex"));
    expect(calls[0]?.headers["X-Auth-Token"]).toBe("token-1");
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({ value: '<div id="rc-search-root"></div>' });
  });

  it("names the status code when Rocket.Chat refuses the call", async () => {
    const { fetch } = recorder(() => ({ status: 400, text: '{"error":"TOTP Required"}' }));
    const client = new RocketChatSetupClient({ url: "http://127.0.0.1:3000", session, password, fetchImpl: fetch });

    await expect(client.setSetting("Layout_Home_Body", "x")).rejects.toThrow(/400/);
  });
});

describe("RocketChatSetupClient.getSetting", () => {
  it("reports a missing setting as not present instead of as an error", async () => {
    const { fetch } = recorder(() => ({ status: 404, text: '{"success":false}' }));
    const client = new RocketChatSetupClient({ url: "http://127.0.0.1:3000", session, password, fetchImpl: fetch });

    await expect(client.getSetting("Does_Not_Exist")).resolves.toEqual({ found: false });
  });
});

describe("loginAdmin", () => {
  it("returns user id and token from the login answer", async () => {
    const { fetch, calls } = recorder(() => ({
      status: 200,
      text: '{"status":"success","data":{"userId":"u-admin","authToken":"token-1"}}',
    }));

    const result = await loginAdmin({ url: "http://127.0.0.1:3000", user: "mrs-admin", password, fetchImpl: fetch });

    expect(result).toEqual({ userId: "u-admin", authToken: "token-1" });
    expect(calls[0]?.url).toBe("http://127.0.0.1:3000/api/v1/login");
    expect(calls[0]?.method).toBe("POST");
  });

  it("says on a wrong login that the account does not fit", async () => {
    const { fetch } = recorder(() => ({ status: 401, text: '{"status":"error","message":"Unauthorized"}' }));

    await expect(
      loginAdmin({ url: "http://127.0.0.1:3000", user: "mrs-admin", password: "wrong", fetchImpl: fetch }),
    ).rejects.toThrow(/Login/);
  });
});

describe("RocketChatSetupClient under a base path", () => {
  it("keeps the path of the instance in the address", async () => {
    // Finding of the cold review (G3): `new URL("/api/v1/login", url)` discards
    // everything but the origin. An installation under /rocketchat broke on that.
    const { fetch, calls } = recorder(() => ({ status: 200, text: '{"value":true}' }));
    const client = new RocketChatSetupClient({ url: "https://host.test/rocketchat", session, password, fetchImpl: fetch });

    await client.getSetting("Layout_Home_Body");
    expect(calls[0]?.url).toBe("https://host.test/rocketchat/api/v1/settings/Layout_Home_Body");

    await client.setSetting("Layout_Home_Body", "x");
    expect(calls[1]?.url).toBe("https://host.test/rocketchat/api/v1/settings/Layout_Home_Body");
  });
});

describe("RocketChatSetupClient with an HTML answer", () => {
  it("names the address and the cause instead of a syntax error", async () => {
    // A proxy answers with 200 and an error page; `JSON.parse` otherwise throws
    // only "Unexpected token '<'" without an address (finding G4).
    const { fetch } = recorder(() => ({ status: 200, text: "<html>Error</html>" }));
    const client = new RocketChatSetupClient({ url: "http://127.0.0.1:3000", session, password, fetchImpl: fetch });

    await expect(client.getSetting("Layout_Home_Body")).rejects.toThrow(/no JSON/);
  });
});
