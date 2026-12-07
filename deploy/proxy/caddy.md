<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Reverse proxy: Caddy

Caddy passes the path on unchanged (no `handle_path` directive, because that
cuts the path off; the service knows `/rc-search` itself). For the agent's
event stream, Caddy must pass the response through instead of collecting
it: `flush_interval -1`.

**Order is a security question here:** Caddy checks `handle` blocks mutually
exclusively in the order in which they appear — unlike nginx there is no
sorting by specificity. The metrics block therefore comes **before** the
general `/rc-search/*`, and inside the metrics block two mutually exclusive
`handle` blocks (with `@internal` and without) decide who gets
through. `respond` and `reverse_proxy` one after the other in one block would be
wrong: Caddy runs `respond` first, regardless of the order in the
text.

```caddyfile
chat.example.org {
    # Metrics have not been public: the service requires an
    # access token (metrics.token) or an administrator session. Through the
    # proxy the path answers 404; Prometheus collects the figures on the
    # internal network directly from the service. Stands BEFORE the general block, otherwise
    # that one applies.
    @metrics path /rc-search/metrics
    handle @metrics {
        respond 404
    }

    # Search service: the path stays, responses are not collected.
    handle /rc-search/* {
        reverse_proxy 127.0.0.1:8080 {
            flush_interval -1
            transport http {
                read_timeout 300s
            }
        }
    }

    # Short address without the trailing slash: the service has no route for it,
    # so Caddy redirects itself (the query string is preserved).
    handle /rc-search {
        redir * /rc-search/ 302
    }

    # Rocket.Chat itself, unchanged; Caddy passes WebSocket connections on
    # by itself (Upgrade headers).
    handle {
        reverse_proxy 127.0.0.1:3000
    }
}
```

`127.0.0.1:8080` applies when the proxy runs on the same machine. `8080` is the
port `init` found free — `RCSEARCH_HOST_PORT` in `.env`; substitute yours in the
snippet above. If Caddy runs as a container in the Rocket.Chat installation's
network, enter `rc-search:8080` instead and put the service into that network
(`networks: [default, rc]` in `deploy/compose.example.yml`).

## Checking

```bash
curl -s https://chat.example.org/rc-search/healthz
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' \
  https://chat.example.org/rc-search/static/loader.js
# Metrics: 404 through the proxy (without a token the service answers 404 too).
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

If the first line appears immediately, buffering is off.

## Rocket.Chat settings

`Custom_Script_Logged_In` holds JavaScript, no HTML (docs/de/compatibility.md):
`var s=document.createElement('script');s.src='/rc-search/static/loader.js';s.defer=true;document.head.appendChild(s);`

For mode `home`: `<div id="rc-search-root"></div>` in `Layout_Home_Body`
and `Layout_Home_Custom_Block_Visible=true`.
