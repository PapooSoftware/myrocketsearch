---
name: Bug report
about: Something does not work as documented
title: ""
labels: bug
assignees: ""
---

<!--
Do not paste real messages, names, room names or identifiers. Invented data
reproduces a problem just as well. Security problems belong in a private report —
see SECURITY.md, not here.
-->

**What happens**
A clear description of the wrong behaviour.

**What you expected**
What the documentation says should happen, with a link to the page if you have it.

**Steps to reproduce**
1. …
2. …
3. …

**Version**
- MyRocketSearch: output of `/healthz` (field `version`), or
  `node src/cli/rcsearch.ts --version` inside the service container
- Installed how: image tag / the Compose example / a checkout at commit …
- Rocket.Chat version:
- MongoDB and OpenSearch version:
- Browser (for interface problems):

**Logs**
The relevant lines from `docker compose logs rc-search` (and `rc-search-indexer`).
Remove addresses and anything personal before pasting.
