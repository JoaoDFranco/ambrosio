# Contributing

## Development setup

1. Install Node.js ≥ 22.12 and enable Corepack for pnpm 10.11.0.
2. Clone the repository and run `pnpm install --frozen-lockfile`.
3. Copy `.env.example` to `.env` and configure local ports and database settings when working
   on database-backed features.
4. Start local infrastructure with Docker Compose when a change needs database checks.

See [README.md](README.md) for the quick-start commands.

## Branches and pull requests

Use short-lived branches from `main`. Open a pull request using
`.github/pull_request_template.md` and fill **What changed**, **How tested**, **Risk**,
**Results**, **References**, plus safety properties and the checklist.

## Migrations

Add **new** Flyway files only:

`db/migrations/V<nnn>__<snake_description>.sql` (three-digit zero-padded version, e.g. `V001__platform.sql`)

Never edit a migration that has already been applied on any shared environment.

## Architecture decisions

Record significant decisions under `docs/adr/` using `docs/adr/0000-template.md`.

## Writing

Comments, docs, test titles, config and skills are self-contained: they never cite tickets,
planning documents, spec section numbers or rule codes. See
[docs/writing-conventions.md](docs/writing-conventions.md) and, for agent packages,
[docs/skill-authoring.md](docs/skill-authoring.md).

## Licence and headers

Ambrosio is licensed under the Apache License 2.0 (see [LICENSE](LICENSE)). Contributions are
accepted under the same licence; no sign-off or contributor agreement is required. Every source
file under `packages/`, `apps/`, `scripts/`, `db/`, `docker/`, `packs/` and `tools/` carries
`SPDX-License-Identifier: Apache-2.0` in its first five lines. Run `pnpm check:spdx` to verify and
`pnpm check:spdx --fix` to insert missing headers. Released migrations keep their original text
because editing them changes the Flyway checksum. See
[docs/pack-and-adapter-authoring.md](docs/pack-and-adapter-authoring.md) for the other
repository guards.

## Tests

- Place unit tests beside sources as `*.test.ts`; the dependency-free Cursor hooks under
  `packs/core/hooks/` use `*.test.mjs` run by Vitest.
- Test titles describe the behaviour under test (for example
  `a plan for a stale dossier is rejected`).
- Database integration tests run only when `AMBROSIO_TEST_DATABASE_URL` is set.
- Browser tests live in `apps/web/e2e`. Install the browser once with
  `pnpm --filter @ambrosio/web exec playwright install chromium`, then run `pnpm test:e2e`. The run
  needs the database from `.env` to be reachable, `psql`, and either `flyway` or Docker; it builds
  the console, recreates the two demo workspace databases and starts the dev server on
  `127.0.0.1:4179` with a temporary home.

## UI and Odysseus

Console UI follows Odysseus **interaction patterns** described in `docs/ui/`. Do **not** copy
Odysseus source, CSS, or assets (AGPL-3.0); implement original styles using design tokens.

## Pre-handoff

Run the commands listed in [AGENTS.md](AGENTS.md) before requesting review.
