<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Reverse proxy: nginx

MyRocketSearch serves its `/rc-search` path itself. `proxy_pass` is therefore
written **without** a trailing slash: with a `/` at the end nginx would cut the
path off and the interface would come back empty.

`http://127.0.0.1:8080` applies when nginx runs on the same machine as the
container. `8080` is the port `init` found free — `RCSEARCH_HOST_PORT` in `.env`;
substitute yours in the snippet below. If nginx runs as a container in the
Rocket.Chat installation's network, enter `http://rc-search:8080` instead and put
the service into that network (`networks: [default, rc]` in
`deploy/compose.example.yml`).

```nginx
# Search service. No rewriting of the path, no caching.
location /rc-search/ {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;

    proxy_set_header Host              $host;
    proxy_set_header X-Real-IP         $remote_addr;
    # Replace instead of append ($proxy_add_x_forwarded_for): the address is then
    # unambiguously the client's. If the proxy appends, the leftmost entry
    # is a claim by the client — the service must not read it.
    proxy_set_header X-Forwarded-For   $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;

    proxy_buffering off;
    proxy_cache off;
    # The agent answers as an event stream; without this line nginx holds the
    # response back until it is complete.
    proxy_read_timeout 300s;
    proxy_send_timeout 300s;
}

# Do NOT add `$request_body` to a `log_format` here. Since 2.0.0 the search
# parameters travel in a POST body precisely because a term in a URL lands in
# every access log on the way; logging bodies would put it back. If a body log
# is unavoidable for an incident, switch `privacy.logQueries` semantics on in
# the proxy's own retention rules first — the service's redaction cannot reach
# a proxy log.

# Short address without the trailing slash: the service has no route for it,
# so the proxy redirects itself (the query string is preserved).
location = /rc-search {
    return 302 /rc-search/$is_args$args;
}

# Metrics have not been public: the service requires an
# access token (metrics.token) or an administrator session and otherwise
# answers 404. Through the proxy the path therefore gets to see nothing at all —
# not even a request without a token. Prometheus collects the figures on the
# internal network directly from the service. This block stands before the
# general rule for /rc-search/; nginx takes the exact address first.
location = /rc-search/metrics {
    return 404;
}
```

## When Rocket.Chat runs on the same server

The existing block for Rocket.Chat stays unchanged; it needs
`proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection "upgrade";`
for the WebSocket connection. The search service uses no WebSocket — its
events run over HTTP (server-sent events), and that is exactly what
`proxy_buffering off` is there for. nginx picks the longest matching `location`
block, so `/rc-search/` does not collide with `/`.

## Gzip

With `gzip on` set, it excludes event streams:

```nginx
gzip_types text/css application/javascript application/json image/svg+xml;
# text/event-stream deliberately stays out.
```

## Checking

```bash
curl -s https://chat.example.org/rc-search/healthz
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' \
  https://chat.example.org/rc-search/static/loader.js
# Metrics: 404 through the proxy (without a token the service answers 404 too).
curl -s -o /dev/null -w '%{http_code}\n' https://chat.example.org/rc-search/metrics
# The first line of the event stream must appear immediately:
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

```js
var s=document.createElement('script');
s.src='/rc-search/static/loader.js';
s.defer=true;
document.head.appendChild(s);
```

For mode `home`: `<div id="rc-search-root"></div>` in `Layout_Home_Body`
and `Layout_Home_Custom_Block_Visible=true`.
