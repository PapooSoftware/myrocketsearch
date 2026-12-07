# SPDX-License-Identifier: AGPL-3.0-only
#
# Container image of the search service (plan section 10, task 8.1).
#
# One image carries both roles: the HTTP service (default) and the indexer that
# holds the change stream (`node src/cli/rcsearch.ts stream`). The separation
# happens at start through the subcommand, not through a second image — that way
# the interface and the indexer are guaranteed to run the same revision.
#
# Build tools: better-sqlite3 ships no prebuilt binary for this Node version
# (ABI 137), so `npm ci` compiles it from source. That happens in a stage of its
# own; only the finished modules reach the result, no compiler tools (measured:
# without the tools the build aborts with `gyp ERR! not ok`).
#
# Not in the image: web/dist is created in the build stage, the analyzer's word
# list is generated at setup and mounted in (origin: NOTICE) — it is third-party
# material and does not belong in a shipped image.
#
# Fixed base version: the patch release is pinned so that a new build does not
# silently bring another Node version.

ARG NODE_IMAGE=node:24.23.0-bookworm-slim

# ---------------------------------------------------- build environment for modules
FROM ${NODE_IMAGE} AS toolchain
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 build-essential \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./

# --------------------------------------------------------- dependencies (full)
# Including devDependencies: the web build needs Vite and Preact.
FROM toolchain AS deps
RUN npm ci --no-audit --no-fund

# --------------------------------------------- dependencies (runtime only)
FROM toolchain AS prod-deps
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

# ------------------------------------------------------------------- web build
# Interface (web/dist/app) and loader (web/dist/loader.js). Both are read at
# runtime by src/static.ts from `web/dist` below the program directory.
FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.json vite.config.ts vite.loader.config.ts ./
COPY web ./web
RUN npx vite build && npx vite build -c vite.loader.config.ts

# ---------------------------------------------------------------------- runtime
FROM ${NODE_IMAGE} AS runtime

# Release identity inside the image (K-108): the release workflow passes these
# labels itself, a build in a checkout has no such step — and
# `docker image inspect` then printed nothing where docs/install.md names the
# label as a check. The build argument carries the version; without it the image
# says `local`, which is what an untagged build is.
ARG MRS_VERSION=local
LABEL org.opencontainers.image.title="MyRocketSearch" \
      org.opencontainers.image.version="${MRS_VERSION}" \
      org.opencontainers.image.licenses="AGPL-3.0-only"

ENV NODE_ENV=production \
    RCSEARCH_DATA_DIR=/data

WORKDIR /app

# The modules translated in the build stage; the versions come from
# package-lock.json, `npm ci` has verified their integrity.
COPY --from=prod-deps /app/node_modules ./node_modules
COPY package.json ./

# Program, index definitions and the two files read at runtime: analyzer/mapping
# for the index build, fetch-analyzer-resources.mjs for the word list in the
# setup.
COPY src ./src
COPY opensearch/analyzers ./opensearch/analyzers
COPY opensearch/mapping.messages.json ./opensearch/mapping.messages.json
COPY scripts/fetch-analyzer-resources.mjs ./scripts/fetch-analyzer-resources.mjs
COPY --from=build /app/web/dist ./web/dist

# Licence and copyright notice belong in every copy, an image included.
COPY LICENSE NOTICE ./

# Store for data.sqlite (settings, stream token) and mount point of the analyzer
# word list. Both belong to the non-privileged user.
RUN mkdir -p /app/opensearch/resources/de /data && chown -R node:node /app/opensearch /data

USER node

EXPOSE 8080

# Checks the service's own status endpoint, not just the open port: `healthz`
# also reports MongoDB and OpenSearch. No curl needed in the image (slim base
# image), Node is there anyway.
HEALTHCHECK --interval=10s --timeout=5s --start-period=20s --retries=12 \
  CMD node -e "const p=process.env.RCSEARCH_PORT||8080;const b=process.env.RCSEARCH_BASE_PATH||'/rc-search';fetch('http://127.0.0.1:'+p+b+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# The subcommand is the only thing a caller passes (K-099):
#   docker run --rm -it … <image> init
#   docker run … <image>            → server, as before
# `docker exec` and `docker compose exec` ignore the entrypoint, so the documented
# `node src/cli/rcsearch.ts rebuild` keeps working inside a running container.
ENTRYPOINT ["node", "src/cli/rcsearch.ts"]
CMD ["server"]
