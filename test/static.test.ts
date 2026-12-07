// SPDX-License-Identifier: AGPL-3.0-only

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerStaticRoutes } from "../src/static.ts";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "rcsearch-static-"));
  await mkdir(join(dir, "app"), { recursive: true });
  await mkdir(join(dir, "assets"), { recursive: true });
  await writeFile(join(dir, "app", "index.html"), "<!doctype html><title>App</title>");
  await writeFile(join(dir, "assets", "app-abc123.js"), "console.log('app')");
  await writeFile(join(dir, "loader.js"), "window.__rcSearchLoaded=true");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function build() {
  const app = Fastify();
  registerStaticRoutes(app, { basePath: "/rc-search", distDir: dir });
  return app;
}

describe("static delivery", () => {
  it("redirects the short address to the app and keeps the query", async () => {
    const app = build();
    const response = await app.inject({ url: "/rc-search/?q=invoice&rooms=r1" });
    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe("/rc-search/app/?q=invoice&rooms=r1");
    await app.close();
  });

  it("delivers the app as HTML with embedding protection", async () => {
    const app = build();
    const response = await app.inject({ url: "/rc-search/app/" });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/html");
    const policy = String(response.headers["content-security-policy"]);
    // K-016 L2: the page carries a complete policy, not only frame-ancestors.
    // Every rule is necessary or justified (docs/security.md).
    expect(policy).toContain("default-src 'self'");
    expect(policy).toContain("script-src 'self'");
    expect(policy).toContain("style-src 'self' 'unsafe-inline'");
    expect(policy).toContain("img-src 'self'");
    expect(policy).toContain("connect-src 'self'");
    expect(policy).toContain("object-src 'none'");
    expect(policy).toContain("frame-ancestors 'self'");
    expect(response.body).toContain("<title>App</title>");
    await app.close();
  });

  it("the loader carries the same policy as the page", async () => {
    const app = build();
    const page = await app.inject({ url: "/rc-search/app/" });
    const loader = await app.inject({ url: "/rc-search/static/loader.js" });
    expect(loader.headers["content-security-policy"]).toBe(page.headers["content-security-policy"]);
    await app.close();
  });

  it("an own origin is taken up into frame-ancestors", async () => {
    const app = Fastify();
    registerStaticRoutes(app, {
      basePath: "/rc-search",
      distDir: dir,
      frameAncestors: ["https://chat.example.org"],
    });
    const response = await app.inject({ url: "/rc-search/app/" });
    expect(response.headers["content-security-policy"]).toContain("frame-ancestors 'self' https://chat.example.org");
    await app.close();
  });

  it("delivers hashed assets immutably and the loader with validation", async () => {
    const app = build();
    const asset = await app.inject({ url: "/rc-search/assets/app-abc123.js" });
    expect(asset.statusCode).toBe(200);
    expect(asset.headers["cache-control"]).toContain("immutable");
    expect(asset.headers["content-type"]).toContain("text/javascript");

    const loader = await app.inject({ url: "/rc-search/static/loader.js" });
    expect(loader.statusCode).toBe(200);
    expect(loader.headers["cache-control"]).toBe("no-cache");
    expect(loader.body).toContain("__rcSearchLoaded");
    await app.close();
  });

  it("rejects path escapes", async () => {
    const app = build();
    // Fastify normalises some paths; what is checked is an encoded escape.
    const response = await app.inject({ url: "/rc-search/app/..%2f..%2fetc%2fpasswd" });
    expect([404]).toContain(response.statusCode);
    await app.close();
  });

  it("missing files yield 404", async () => {
    const app = build();
    expect((await app.inject({ url: "/rc-search/assets/doesnotexist.js" })).statusCode).toBe(404);
    await app.close();
  });
});

describe("static delivery without a build", () => {
  it("reports 503 with a hint when the build is missing", async () => {
    const empty = await mkdtemp(join(tmpdir(), "rcsearch-nobuild-"));
    const app = Fastify();
    registerStaticRoutes(app, { basePath: "/rc-search", distDir: empty });
    const response = await app.inject({ url: "/rc-search/app/" });
    expect(response.statusCode).toBe(503);
    expect(response.body).toContain("build:web");
    await app.close();
    await rm(empty, { recursive: true, force: true });
  });
});
