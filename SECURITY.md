<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Security policy

## Reporting a vulnerability

Please report a vulnerability **privately**, not in a public issue.

- Preferred: in this repository open **Security → Report a vulnerability**. That
  opens a private security advisory that only the maintainers see.
- If that is not possible, contact the copyright holder named in
  [NOTICE](NOTICE) (Papoo Software & Media GmbH) and ask for the security contact.

A useful report names the version (`/healthz` returns it in the field `version`),
the installation (image tag, Compose example or a checkout), what an attacker can
do, and the steps that reproduce it. A proof of concept helps; please do not test
against instances you do not own.

We acknowledge a report within a few working days and keep the reporter informed
until a fix is released. With the agreement of the reporter the advisory names
them after the fix.

## Supported versions

| Version | Supported |
|---|---|
| 0.9.x | yes — pre-release, fixes land in the next patch version |
| older | no |

The version lives in `package.json` and is reported by `/healthz`, in the metrics
(`rcsearch_build_info`) and on the command line (`node src/cli/rcsearch.ts
--version` in the container, `npm run rcsearch -- --version` in a checkout). Before
the first public release (1.0.0) there are no older releases to support.

## Scope

In scope are the search service and the loader, the Compose example and the
proxy snippets in `deploy/`, the container image, and the documented defaults.

Out of scope:

- Rocket.Chat itself and its MongoDB — report those to the Rocket.Chat project.
- The AI provider configured by an administrator. The service sends it only the
  messages the asking person may read; what the provider does with them is a
  property of that provider.
- A compromised host or Docker socket, and installations whose `.env` (an
  administrative credential) is readable by others.

## What the project already does

The design and its limits are described on the [security page](docs/security.md):
read-only database access, a bind address that is local by default, an encrypted
store for settings and secrets, sanitised hit texts and agent answers, and a
content security policy.
Configuration that weakens these defaults is documented where it appears.
