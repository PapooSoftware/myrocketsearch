<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Contributing

Thanks for helping. This page is short on purpose: the rules below are the ones a
pull request is checked against.

## Before you start

- For anything beyond a typo or a documentation fix, open an issue first and
  describe what you want to change and why.
- Security problems do not go into a public issue — see [SECURITY.md](SECURITY.md).
- Never paste real Rocket.Chat messages, names, room names or identifiers into an
  issue, a test or a commit. Use invented data; an installation for development is
  described in [docs/dev-environment.md](docs/dev-environment.md).

## Setting up

Node.js 24 is required (the image pins 24.23.0).

```bash
npm ci
npm run typecheck        # TypeScript in src, web, lib, scripts and test
npm run build:web        # web/dist with the interface and loader.js
```

## Tests

Every change comes with a test that would fail without it, and the full suite has
to pass:

```bash
npm test                 # vitest: unit and integration tests
npm run test:native      # invariants that need no third-party packages
npm run check:spdx       # the licence header of every source file
```

`npm run test:native` also runs the documentation invariants: no German
translation next to the English pages, no dead relative link, no reference from
the documentation into development material. Run it after touching `README.md` or
anything under `docs/`.

A test that hits OpenSearch, MongoDB or a Rocket.Chat instance is only meaningful
against a real one; the development environment page explains how to start it.
Never skip a test silently: a skipped test names what is missing.

## Language

- **Documentation is English.** `README.md` and every page under `docs/` are
  written in English; there is no German translation in the repository.
- **The interface is bilingual.** German and English strings live in `web/i18n/`;
  a new visible text goes into both catalogues.
- **Code and comments are English.** Commit messages are English, in the
  imperative mood (`fix(init): …`, `docs(install): …`), one logical change per
  commit. The history follows Conventional Commits, and a change that breaks the
  public interface is called out in `CHANGELOG.md` under the heading named there.
- **The configuration reference is generated.** `docs/config.md` comes from
  `src/config/schema.ts`; edit the schema and run `npm run docs:config`, never the
  Markdown file.

## Licence headers

MyRocketSearch is licensed under AGPL-3.0-only. Every source file starts with

```
SPDX-License-Identifier: AGPL-3.0-only
```

in the comment syntax of the file. `npm run check:spdx` finds files that are
missing it. New dependencies have to be compatible with AGPL-3.0 (MIT,
Apache-2.0, BSD, ISC; GPL and LGPL only as a runtime download, not checked in) —
say in the pull request why the dependency is needed.

## Pull requests

- Describe what changes and what you verified, with the command and its result.
- Keep the diff on the topic of the issue; unrelated cleanups belong in their own
  pull request.
- A pull request that changes behaviour names the tests that cover it and says
  whether the index has to be rebuilt.
