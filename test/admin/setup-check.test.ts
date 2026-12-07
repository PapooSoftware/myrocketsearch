// SPDX-License-Identifier: AGPL-3.0-only

import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { AuthService, type FetchLike } from "../../src/auth/user.ts";
import { MemoryStore } from "../../src/config/store.ts";
import { registerSetupCheckRoutes, DOCTOR_STATE_KEY, type SetupRoutesOptions } from "../../src/setup/routes.ts";
import type { DoctorReport } from "../../src/setup/doctor.ts";

const fetchImpl: FetchLike = async (_url, init) => {
  const token = (init?.headers ?? {})["X-Auth-Token"];
  if (token === "admin") {
    return { status: 200, json: async () => ({ success: true, _id: "u-admin", username: "admin", roles: ["admin", "user"] }) };
  }
  if (token === "user") {
    return { status: 200, json: async () => ({ success: true, _id: "u-user", username: "user", roles: ["user"] }) };
  }
  return { status: 401, json: async () => ({ success: false }) };
};

const report: DoctorReport = {
  ok: false,
  checkedAt: "2026-12-03T10:00:00.000Z",
  checks: [{ id: "secret.key", title: "Key", ok: false, hint: "RCSEARCH_SECRET_KEY missing" }],
};

function build(overrides: Partial<SetupRoutesOptions> = {}) {
  const app = Fastify();
  registerSetupCheckRoutes(app, {
    basePath: "/rc-search",
    auth: new AuthService({
      rcApiUrl: "http://rc.invalid",
      subscriptions: { roomsFor: async () => new Set() },
      cacheSeconds: 0,
      fetchImpl,
    }),
    adminRoles: ["admin"],
    state: new MemoryStore(),
    run: async () => report,
    ...overrides,
  });
  return app;
}

function headers(who: "admin" | "user" | "none"): Record<string, string> {
  return who === "none" ? {} : { "x-user-id": `u-${who}`, "x-auth-token": who };
}

describe("GET /api/admin/setup-check", () => {
  it("returns an empty list without a previous run", async () => {
    const app = build();
    const response = await app.inject({ method: "GET", url: "/rc-search/api/admin/setup-check", headers: headers("admin") });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: null, checkedAt: null, checks: [] });
  });

  it("rejects a person without an admin role", async () => {
    const app = build();
    const response = await app.inject({ method: "GET", url: "/rc-search/api/admin/setup-check", headers: headers("user") });

    expect(response.statusCode).toBe(403);
  });

  it("requires a sign-in at all", async () => {
    const app = build();
    const response = await app.inject({ method: "GET", url: "/rc-search/api/admin/setup-check", headers: headers("none") });

    expect(response.statusCode).toBe(401);
  });
});

describe("POST /api/admin/setup-check", () => {
  it("runs the check and stores the result", async () => {
    const state = new MemoryStore();
    let runs = 0;
    const app = build({
      state,
      run: async () => {
        runs += 1;
        return report;
      },
    });

    const post = await app.inject({ method: "POST", url: "/rc-search/api/admin/setup-check", headers: headers("admin") });
    expect(post.statusCode).toBe(200);
    expect(post.json()).toEqual(report);
    expect(runs).toBe(1);
    expect(state.get(DOCTOR_STATE_KEY)).toBe(JSON.stringify(report));

    // The "Check again" button calls POST; the view then loads via GET.
    const get = await app.inject({ method: "GET", url: "/rc-search/api/admin/setup-check", headers: headers("admin") });
    expect(get.json()).toEqual(report);
  });

  it("requires the admin role", async () => {
    const app = build();
    const response = await app.inject({ method: "POST", url: "/rc-search/api/admin/setup-check", headers: headers("user") });

    expect(response.statusCode).toBe(403);
  });
});

describe("POST /api/admin/setup-check with two concurrent calls", () => {
  it("runs the check only once", async () => {
    // Finding G6: the button could be pressed several times; every call signed
    // in again and loaded all services.
    let runs = 0;
    let release: (() => void) | undefined;
    const app = build({
      run: async () => {
        runs += 1;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return report;
      },
    });

    const first = app.inject({ method: "POST", url: "/rc-search/api/admin/setup-check", headers: headers("admin") });
    const second = app.inject({ method: "POST", url: "/rc-search/api/admin/setup-check", headers: headers("admin") });
    await new Promise((resolve) => setTimeout(resolve, 50));
    release?.();
    await Promise.all([first, second]);

    expect(runs).toBe(1);
  });
});
