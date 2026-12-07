<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Reverse proxy: Apache httpd

MyRocketSearch brings its own path prefix: the service serves everything
under `/rc-search` (`RCSEARCH_BASE_PATH`). The proxy therefore passes the path
on **unchanged**. A `ProxyPass /rc-search/ http://…/` with a trailing slash
would cut the path off and leave the interface with nothing to answer.

Prerequisites: `mod_proxy`, `mod_proxy_http`, `mod_headers`. For the
WebSocket connection of Rocket.Chat (same host, different path)
`mod_proxy_wstunnel`.

The address `http://127.0.0.1:8080` applies when Apache runs on the same machine
as the container (the service publishes `127.0.0.1:<RCSEARCH_HOST_PORT>` — `8080`
is the port `init` found free, substitute yours in the snippet below). If Apache
runs as a container in the Rocket.Chat installation's network, enter
`http://rc-search:8080` instead and put the service into that network
(`networks: [default, rc]` in `deploy/compose.example.yml`).

```apache
# Search service: no path rewriting, because the service knows /rc-search itself.
# The short address without the trailing slash has no route of its own in the service;
# it is redirected to the page (the query string is preserved).
RedirectMatch 302 ^/rc-search$ /rc-search/
ProxyPass        /rc-search/ http://127.0.0.1:8080/rc-search/
ProxyPassReverse /rc-search/ http://127.0.0.1:8080/rc-search/

ProxyPreserveHost On

# An agent run may take longer than the default time. `ProxyTimeout` applies
# only at server or vhost level, not inside a <Location> block; the
# limit in the service itself (the provider's time limit, the maximum number of steps)
# remains decisive.
ProxyTimeout 300

# The agent answers as a server-sent event stream. If the response arrives
# collected, the stream is worthless. With mod_proxy_http `flushpackets=on` is
# ineffective (per the httpd documentation it applies only to mod_proxy_ajp and
# mod_proxy_fcgi) — and in a second ProxyPass to the same target httpd
# discards it anyway with AH01146 (worker sharing). What counts is therefore that
# no compression buffers; the ProxyPass above stays the only one for this
# path, so that no second worker comes into being.
<LocationMatch "^/rc-search/api/agent$">
    SetEnv no-gzip 1
</LocationMatch>

# If the response still arrives collected, no further
# ProxyPass parameter helps at this point: mod_proxy_http cannot force an event stream.
# Then route the agent through nginx or Caddy (see nginx.md, caddy.md); they
# pass the lines on unbuffered.

# Metrics have not been public: the service requires an
# access token (metrics.token) or an administrator session and otherwise
# answers 404. Through the proxy the path stays closed (403 from this block);
# Prometheus collects the figures on the internal network directly from the service.
# `Require all denied` instead of `RedirectMatch 404`: the block thus stands in
# the same statement form as before, and Apache is sure to evaluate it before the
# ProxyPass. Whoever wants to show 404 instead of 403 here as well takes mod_rewrite
# (`RewriteRule ^/rc-search/metrics$ - [R=404]`).
<LocationMatch "^/rc-search/metrics$">
    Require all denied
</LocationMatch>
```

## When Rocket.Chat runs on the same host

The WebSocket connection of Rocket.Chat remains the job of the existing
proxy block (`/websocket`, `mod_proxy_wstunnel`). The search service uses no
WebSocket; the agent's events run over HTTP (server-sent events).
The only thing that matters is that the existing configuration survives the
insertion of the `/rc-search` lines — Apache evaluates the longest match
first, `/rc-search` does not collide with `/websocket` or `/api`.

## Checking

```bash
# Service status (reports MongoDB and OpenSearch along with it)
curl -s https://chat.example.org/rc-search/healthz

# Loader (must return 200 and JavaScript)
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' \
  https://chat.example.org/rc-search/static/loader.js

# Interface
curl -s -o /dev/null -w '%{http_code}\n' https://chat.example.org/rc-search/app/

# Metrics: blocked through the proxy (403 from the block above), the service itself
# answers 404 without a token.
curl -s -o /dev/null -w '%{http_code}\n' https://chat.example.org/rc-search/metrics

# Event stream: the first line must appear immediately, not only at the end.
curl -N -s -X POST -H 'content-type: application/json' \
  -d '{"question":"What does the invoice say?"}' \
  -H 'X-User-Id: …' -H 'X-Auth-Token: …' \
  https://chat.example.org/rc-search/api/agent | head -3
```

The test call to `/rc-search/api/agent` presupposes the agent:
`RCSEARCH_ROLES` must contain `agent`, `agent.enabled` must be on and a
provider profile configured. If the path answers 404, the agent is
switched off — that is not a proxy error.

If the first line appears immediately, buffering is off. If everything arrives
at once, a compression is still in effect (then `SetEnv no-gzip 1` is missing)
or another buffer sits in between. `flushpackets=on` is ineffective with
`mod_proxy_http`; it counts only for AJP and FastCGI binding.

## Rocket.Chat settings that belong with it

The loader is included through `Custom_Script_Logged_In`, and as
JavaScript, not as an HTML tag (docs/de/compatibility.md):

```js
var s=document.createElement('script');
s.src='/rc-search/static/loader.js';
s.defer=true;
document.head.appendChild(s);
```

For display mode `home`, an element `<div id="rc-search-root"></div>` belongs in
`Layout_Home_Body` and `Layout_Home_Custom_Block_Visible` must be
`true` — otherwise only an administrator sees the block.
