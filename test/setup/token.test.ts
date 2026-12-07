// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createPersonalAccessToken,
  RocketChatSetupClient,
  type SetupFetch,
} from "../../src/setup/rocketchat.ts";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

function recorder(answer: (call: Call) => { status: number; text: string }): { fetch: SetupFetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl: SetupFetch = async (url, init) => {
    const call: Call = {
      url,
      method: init?.method ?? "GET",
      headers: init?.headers ?? {},
      ...(init?.body === undefined ? {} : { body: init.body }),
    };
    calls.push(call);
    const result = answer(call);
    return { status: result.status, text: async () => result.text };
  };
  return { fetch: fetchImpl, calls };
}

describe("createPersonalAccessToken", () => {
  it("creates a personal access token with the two-factor confirmation of the password", async () => {
    const { fetch, calls } = recorder(() => ({
      status: 200,
      text: JSON.stringify({ success: true, token: "pat-1" }),
    }));

    const token = await createPersonalAccessToken({
      url: "http://127.0.0.1:3000",
      session: { userId: "u-admin", authToken: "token-1" },
      password: "pw",
      fetchImpl: fetch,
    });

    expect(token).toEqual({ userId: "u-admin", token: "pat-1" });
    expect(calls[0]?.method).toBe("POST");
    // Not `users.createToken`: since 8.0 that is a session token behind
    // CREATE_TOKENS_FOR_USERS_SECRET, which expires like a login.
    expect(calls[0]?.url).toBe("http://127.0.0.1:3000/api/v1/users.generatePersonalAccessToken");
    expect(calls[0]?.headers["X-User-Id"]).toBe("u-admin");
    expect(calls[0]?.headers["X-Auth-Token"]).toBe("token-1");
    // Without these two headers 8.9 answers 4xx (two-factor).
    expect(calls[0]?.headers["x-2fa-method"]).toBe("password");
    expect(calls[0]?.headers["x-2fa-code"]).toBe(createHash("sha256").update("pw", "utf8").digest("hex"));
    // The name is unique per run: Rocket.Chat refuses a second token of the
    // same name ("A token with this name already exists").
    expect(JSON.parse(calls[0]?.body ?? "{}").tokenName).toMatch(/^myrocketsearch-setup-[0-9a-f]{6}$/);
  });

  it("names the reason when the instance refuses to issue a token", async () => {
    const { fetch } = recorder(() => ({ status: 403, text: '{"success":false,"error":"Not authorized"}' }));

    await expect(
      createPersonalAccessToken({
        url: "http://127.0.0.1:3000",
        session: { userId: "u-admin", authToken: "token-1" },
        password: "pw",
        fetchImpl: fetch,
      }),
    ).rejects.toThrow(/403.*Not authorized/);
  });
});

describe("a session that carries a personal access token", () => {
  it("reads settings with the token and needs no password", async () => {
    const { fetch, calls } = recorder(() => ({ status: 200, text: '{"success":true,"value":"de"}' }));
    const client = new RocketChatSetupClient({
      url: "http://127.0.0.1:3000",
      session: { userId: "u-admin", authToken: "pat-1", personalToken: true },
      fetchImpl: fetch,
    });

    await expect(client.getSetting("Language")).resolves.toEqual({ found: true, value: "de" });
    expect(calls[0]?.headers["X-Auth-Token"]).toBe("pat-1");
    expect(calls[0]?.headers["x-2fa-code"]).toBeUndefined();
  });

  it("refuses to write a setting, because a token cannot confirm the write", async () => {
    // The write call demands the confirmation code from the password; without it
    // 8.9 answers 400. Letting a token fail silently would be half a setup run
    // that feels like a whole one.
    const { fetch, calls } = recorder(() => ({ status: 200, text: '{"success":true}' }));
    const client = new RocketChatSetupClient({
      url: "http://127.0.0.1:3000",
      session: { userId: "u-admin", authToken: "pat-1", personalToken: true },
      fetchImpl: fetch,
    });

    await expect(client.setSetting("Layout_Home_Body", "x")).rejects.toThrow(/password/);
    expect(calls).toHaveLength(0);
  });

  it("does not log out, because logging out would revoke the token", async () => {
    const { fetch, calls } = recorder(() => ({ status: 200, text: '{"success":true}' }));
    const client = new RocketChatSetupClient({
      url: "http://127.0.0.1:3000",
      session: { userId: "u-admin", authToken: "pat-1", personalToken: true },
      fetchImpl: fetch,
    });

    await client.logout();

    expect(calls).toHaveLength(0);
  });

  it("still logs out a password session", async () => {
    const { fetch, calls } = recorder(() => ({ status: 200, text: '{"success":true}' }));
    const client = new RocketChatSetupClient({
      url: "http://127.0.0.1:3000",
      session: { userId: "u-admin", authToken: "token-1" },
      password: "pw",
      fetchImpl: fetch,
    });

    await client.logout();

    expect(calls.map((call) => call.url)).toEqual(["http://127.0.0.1:3000/api/v1/logout"]);
  });
});

describe("remote text in an error message", () => {
  it("strips control characters, so a foreign host cannot paint the terminal", async () => {
    const { fetch } = recorder(() => ({ status: 400, text: "idea\u001b[2K\rnothing to change" }));

    await expect(
      createPersonalAccessToken({
        url: "http://127.0.0.1:3000",
        session: { userId: "u-admin", authToken: "token-1" },
        password: "pw",
        fetchImpl: fetch,
      }),
    ).rejects.toThrow(/idea \[2K nothing to change/);
  });
});
