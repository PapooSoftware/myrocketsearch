<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Reverse proxy: Traefik

Traefik reads the rules from the container's labels when the Docker provider is
switched on (`--providers.docker`). Three things need attention: the path is
not cut off (the service knows `/rc-search` itself, so no `stripPrefix`), the
service stays in the network of the compose project (otherwise it does not
reach OpenSearch), and the metrics are locked down.

```yaml
services:
  rc-search:
    # … as in deploy/compose.example.yml …
    networks:
      - default   # the installation's own network (COMPOSE_PROJECT_NAME_default) with OpenSearch
      - rc        # network of the existing Rocket.Chat installation (MongoDB, Rocket.Chat)
      - traefik   # the proxy
    labels:
      - traefik.enable=true
      - traefik.http.routers.rcsearch.rule=Host(`chat.example.org`) && PathPrefix(`/rc-search`)
      - traefik.http.routers.rcsearch.entrypoints=websecure
      - traefik.http.routers.rcsearch.tls.certresolver=letsencrypt
      - traefik.http.services.rcsearch.loadbalancer.server.port=8080
      - traefik.http.services.rcsearch.loadbalancer.server.scheme=http
      # Metrics: the service requires an access token (metrics.token)
      # or an administrator session and otherwise answers 404. Traefik cannot
      # answer a path with 404 without a service behind it,
      # so the allowlist stays here — restricted to the proxy
      # itself, i.e. to nobody from outside (403). Prometheus collects the
      # figures on the internal network directly from the service; if a
      # monitoring server does need the way through the proxy, its address
      # stands in sourcerange in addition.
      - traefik.http.routers.rcsearch-metrics.rule=Host(`chat.example.org`) && Path(`/rc-search/metrics`)
      - traefik.http.routers.rcsearch-metrics.priority=100
      - traefik.http.routers.rcsearch-metrics.entrypoints=websecure
      - traefik.http.routers.rcsearch-metrics.tls.certresolver=letsencrypt
      - traefik.http.routers.rcsearch-metrics.service=rcsearch
      - traefik.http.routers.rcsearch-metrics.middlewares=metrics-allowlist
      - traefik.http.middlewares.metrics-allowlist.ipallowlist.sourcerange=127.0.0.1/32

networks:
  traefik:
    external: true
```

No `stripPrefix` middleware: it would remove `/rc-search`, and the service
would then no longer find its own endpoints. The short address without the
trailing slash (`/rc-search`) has no route in the service; the rule
`Path(`/rc-search`)` with a `redirectregex` middleware is suitable for that:

```yaml
      - traefik.http.routers.rcsearch-bare.rule=Host(`chat.example.org`) && Path(`/rc-search`)
      - traefik.http.routers.rcsearch-bare.priority=90
      - traefik.http.routers.rcsearch-bare.entrypoints=websecure
      - traefik.http.routers.rcsearch-bare.tls.certresolver=letsencrypt
      - traefik.http.routers.rcsearch-bare.middlewares=rcsearch-bare-redirect
      - traefik.http.middlewares.rcsearch-bare-redirect.redirectregex.regex=^(.*)/rc-search(\?.*)?$$
      - traefik.http.middlewares.rcsearch-bare-redirect.redirectregex.replacement=$${1}/rc-search/$${2}
      - traefik.http.middlewares.rcsearch-bare-redirect.redirectregex.permanent=false
```

`$$` escapes the dollar sign for Compose; Traefik sees `${1}` and `${2}`.
Braces without doubling are mandatory here: `${{1}}` would be no group
reference for Go, and the replacement would stay literal.

## No buffering, no compression on the event stream

If a `compress` middleware is configured, it excludes event streams:

```yaml
      - traefik.http.middlewares.rcsearch-compress.compress.excludedcontenttypes=text/event-stream
```

## Checking

```bash
curl -s https://chat.example.org/rc-search/healthz
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' \
  https://chat.example.org/rc-search/static/loader.js
# Metrics: 403 from outside (the allowlist lets only the proxy itself through), the
# service itself also answers 404 without a token.
curl -s -o /dev/null -w '%{http_code}\n' https://chat.example.org/rc-search/metrics
curl -N -s -X POST -H 'content-type: application/json' \
  -d '{"question":"What does the invoice say?"}' \
  -H 'X-User-Id: …' -H 'X-Auth-Token: …' \
  https://chat.example.org/rc-search/api/agent | head -3
```

The test call to `/rc-search/api/agent` presupposes the agent:
`RCSEARCH_ROLES` must contain `agent`, `agent.enabled` must be on and a
provider profile configured. If the path answers 404, the agent is
switched off — that is not a proxy error.

## Rocket.Chat settings

`Custom_Script_Logged_In` holds JavaScript, no HTML (docs/de/compatibility.md):
`var s=document.createElement('script');s.src='/rc-search/static/loader.js';s.defer=true;document.head.appendChild(s);`

For mode `home`: `<div id="rc-search-root"></div>` in `Layout_Home_Body`
and `Layout_Home_Custom_Block_Visible=true`.
