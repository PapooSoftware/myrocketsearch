// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Delivery of loader and interface (plan section 3 and 4).
 *
 * Two paths are maintained:
 *   {basePath}/static/loader.js   the loader from Custom_Script_Logged_In
 *   {basePath}/app/…              the result page (Vite build)
 *
 * `{basePath}/` redirects to `/app/`, so that the standalone address stays short.
 * Delivery comes from `web/dist`; when the build is missing (fresh checkout
 * without `npm run build:web`), the service answers with 503 and a hint instead of
 * showing an empty frame.
 */

import type { FastifyInstance, FastifyReply } from "fastify";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { ERROR_CODES, HttpError } from "./http/errors.ts";

const CONTENT_TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  json: "application/json; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  ico: "image/x-icon",
  woff2: "font/woff2",
  map: "application/json; charset=utf-8",
};

const IMMUTABLE = "public, max-age=31536000, immutable";
const REVALIDATE = "no-cache";

/**
 * Policy for the delivered page (K-016 L2).
 *
 * The rules follow what the Vite build actually loads: a module script and a
 * stylesheet from `assets/` (both under 'self'), no inline scripts. `style-src`
 * needs 'unsafe-inline' because Preact sets states as a style attribute (avatar
 * colour, order of the filters, bar width); hashes do not cover attributes.
 * Rationale and limit: docs/security.md.
 */
const CSP_BASE = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
];

/** The result page is framed in the same origin (modes home, overlay). */
function contentSecurityPolicy(frameAncestors: readonly string[] = []): string {
  return [...CSP_BASE, `frame-ancestors ${["'self'", ...frameAncestors].join(" ")}`].join("; ");
}

function typeFor(path: string): string {
  const extension = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  return CONTENT_TYPES[extension] ?? "application/octet-stream";
}

/** Allows only simple file names; a path with `..` is rejected. */
function safeSegments(path: string): string[] | undefined {
  if (path.length === 0) return undefined;
  const parts = path.split("/");
  for (const part of parts) {
    if (!/^[A-Za-z0-9._-]+$/.test(part) || part === "." || part === "..") return undefined;
  }
  return parts;
}

async function sendFile(
  reply: FastifyReply,
  filePath: string,
  cacheControl: string,
  policy: string,
): Promise<FastifyReply> {
  let data: Buffer;
  try {
    data = await readFile(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new HttpError(404, "File not found.", ERROR_CODES.fileNotFound);
    throw error;
  }
  reply.header("content-type", typeFor(filePath));
  reply.header("cache-control", cacheControl);
  reply.header("x-content-type-options", "nosniff");
  // Page and loader carry the same policy. On a script response the browser does
  // not evaluate it; it stands there anyway, so that both delivered artefacts carry
  // the same headers.
  reply.header("content-security-policy", policy);
  return reply.send(data);
}

export interface StaticOptions {
  basePath: string;
  /** Directory of the Vite build, usually `<repo>/web/dist`. */
  distDir: string;
  /** Additional origins for frame-ancestors; our own always applies. */
  frameAncestors?: readonly string[];
}

export function registerStaticRoutes(app: FastifyInstance, options: StaticOptions): void {
  const appDir = join(options.distDir, "app");
  const assetsDir = join(options.distDir, "assets");
  const policy = contentSecurityPolicy(options.frameAncestors);

  app.get(`${options.basePath}/app`, async (_request, reply) => reply.redirect(`${options.basePath}/app/`, 302));

  app.get(`${options.basePath}/app/`, async (_request, reply) => {
    try {
      await stat(join(appDir, "index.html"));
    } catch {
      throw new HttpError(503, "The web build is missing; run `npm run build:web` first.", ERROR_CODES.webBuildMissing);
    }
    return sendFile(reply, join(appDir, "index.html"), REVALIDATE, policy);
  });

  app.get<{ Params: { "*": string } }>(`${options.basePath}/app/*`, async (request, reply) => {
    const segments = safeSegments(request.params["*"]);
    if (!segments) throw new HttpError(404, "File not found.", ERROR_CODES.fileNotFound);
    return sendFile(reply, join(appDir, ...segments), IMMUTABLE, policy);
  });

  app.get<{ Params: { "*": string } }>(`${options.basePath}/assets/*`, async (request, reply) => {
    const segments = safeSegments(request.params["*"]);
    if (!segments) throw new HttpError(404, "File not found.", ERROR_CODES.fileNotFound);
    return sendFile(reply, join(assetsDir, ...segments), IMMUTABLE, policy);
  });

  app.get(`${options.basePath}/static/loader.js`, async (_request, reply) => {
    return sendFile(reply, join(options.distDir, "loader.js"), REVALIDATE, policy);
  });

  // Short address of the standalone view; the query is preserved.
  app.get(`${options.basePath}/`, async (request, reply) => {
    const url = request.url;
    const questionMark = url.indexOf("?");
    const query = questionMark >= 0 ? url.slice(questionMark) : "";
    return reply.redirect(`${options.basePath}/app/${query}`, 302);
  });
}
