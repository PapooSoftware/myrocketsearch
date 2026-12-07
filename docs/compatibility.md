<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Compatibility

## Tested

MyRocketSearch is measured against **Rocket.Chat 8.9.0 and 9.1.0** in a local test
system, using Rocket.Chat's Docker images, MongoDB 8.0.38 as a replica set and
Chromium through Playwright. The detailed measurement notes are working material
and not part of this documentation; this page is the commitment that follows from
them.

| Component | Version | Note |
|---|---|---|
| Rocket.Chat | 8.9.0 and 9.1.0 | measured; see the version table below |
| MongoDB | 8.0.38 | replica set; change streams required |
| OpenSearch | 3.10.1 | other 3.x versions untested |
| Node in the service | 24.23.0 | pinned in the image |
| Browser | Chromium (Playwright 1.65.1) | Firefox and Safari untested |

Other versions are not excluded, merely not measured. With a different
Rocket.Chat version, at least run the compatibility check and check the loader
and the two header settings below.

### Version history

Every row is one run of the compatibility check against a freshly started
instance of that version; the check queries the assumptions of this page
(three setting identifiers, REST fields of users and subscriptions, the places in
the loaded client).

| Rocket.Chat | Result | Measured |
|---|---|---|
| 8.9.0 | 12 assumptions confirmed, 7 not observable, none disproved | 2026-12-03 |
| 9.1.0 | 12 assumptions confirmed, 7 not observable, none disproved | 2026-12-07 |

"Not observable" means the check could not decide the point on that instance —
for example the subscription fields, because the administrative account is in no
room. It is not a finding. A disproved assumption is one: the run then exits 1 and
names the point.

## What the integration relies on

These points are not a promised interface in Rocket.Chat 8.9 or 9.1; a new
version may change them. They are listed so an upgrade can be checked:

| Requirement | Where in the code | If it disappears |
|---|---|---|
| `Custom_Script_Logged_In` executes its content as **JavaScript** | installation | loader is never loaded (`SyntaxError: Unexpected token '<'`) |
| `Layout_Home_Body` renders for non-administrators with `Layout_Home_Custom_Block_Visible=true` | installation | search field in the main area stays empty |
| `localStorage` carries `Meteor.userId` and `Meteor.loginToken` | `web/loader` | loader cannot pass the session on |
| `GET /api/v1/me` returns `roles` | `src/auth/user.ts` | role checks for administration and agent fail |
| header search field `[role="search"] input` | `web/loader` | button missing; the floating button replaces it |
| permalinks `/channel/<name>?msg=<id>`, `/group/<name>?msg=<id>` | `web/app` | "Open in chat" leads nowhere |
| theme via CSS variables on the client's `body` | `web/app/theme.ts` | search falls back to the system setting |

## Known limits of the measured versions

- **Direct message permalink** untested: the test data contained no DMs.
- **AI search** (`NavBarAISearch`) does not exist without a licence; whether it
  renders a second `[role="search"]` is not measured. The loader takes the first
  search field.
- **Thread URLs** opened directly stay in a loading state; reliable is the way
  through the room message.
- **Rate limiting:** Rocket.Chat allows 10 calls per endpoint and minute. The
  service caches `/api/v1/me` (default 60 s) and stays inside that budget; the
  loader does not call Rocket.Chat at all.
- **Secure context:** the Rocket.Chat client needs HTTPS, `localhost` or
  `127.0.0.1` (it calls `crypto.randomUUID`). Serving it over plain HTTP with a
  foreign host name breaks the room view — that concerns Rocket.Chat, not
  search.
- **No `curl`** in the Rocket.Chat image: use Node for health checks there.
- **Theme without a switch:** the search page follows Rocket.Chat's theme; 8.9
  has no separate setting for it.

## After an upgrade

Follow `docs/upgrade.md` and walk the table above. The project's browser tests
(development environment only) check exactly these points.

For a run against any instance there is the compatibility check. It queries the
assumptions of this page against a running installation — the three setting IDs,
the REST fields of users and subscriptions, the spots in the loaded client — and
writes a report:

```bash
npm run compat -- --url http://127.0.0.1:8190 --admin mrs-admin --password-stdin \
  --report compat-$(date +%F).md
```

The password comes from stdin, from `RCSEARCH_SETUP_PASSWORD` or from
`--password`. The report is written as Markdown **and** JSON next to the given
file; without `--report` it goes to stdout, with `--json` as JSON.

Three states, and the difference is deliberate:

| State | Meaning |
|---|---|
| `ok` | the assumption is confirmed on this instance |
| `missing` | the assumption no longer holds — a finding, the run exits 1 |
| `skipped` | not observable on this instance, no finding |

`skipped` appears for `blocker`/`blocked`: a subscription carries those
fields only while a block exists. A run without a block cannot see them and says
so instead of claiming a failure. Same for the header search field
`[role=search]`: Rocket.Chat hides it, then the floating button carries the
search.

In CI, `node scripts/compat-check.ts --skip-without-instance` runs: without an
instance the run exits 0 with a note. Against a fresh version the check runs on
the development machine against the test system.
