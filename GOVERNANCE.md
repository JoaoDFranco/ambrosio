# Governance

Ambrosio is an Apache-2.0 project maintained by The Ambrosio Authors.

## Maintainers

Maintainers review and merge changes, triage reports and cut releases. A maintainer is anyone
listed with write access to the repository. New maintainers are added by consensus of the
existing maintainers after a sustained record of reviewed contributions.

## Decisions

- **Lazy consensus:** a proposal in an issue or pull request is accepted when no maintainer
  objects within a reasonable review window. Any maintainer may call for an explicit vote on a
  contested change; a simple majority of maintainers decides.
- **Architecture decisions:** significant or hard-to-reverse choices are recorded as short
  records under `docs/adr/` using `docs/adr/0000-template.md`. A later record supersedes an
  earlier one instead of rewriting it. The index is in
  [docs/architecture.md](docs/architecture.md#architecture-decisions).

## Releases

Releases are cut from `main` by a maintainer after the full pre-handoff command set in
[AGENTS.md](AGENTS.md) passes, the dependency licence audit is green and the changelog describes
user-visible changes. Released database migrations are never edited; fixes ship as new
forward-only migrations.

## Core stays generic

Core code, schemas, packs and documentation contain no organisation-specific identifiers.
Hostnames, project keys, people, channels and ticket-vendor names belong in organisation packs
and in the ticket adapters under `packages/adapters/src/tickets/`. The guards described in
[docs/pack-and-adapter-authoring.md](docs/pack-and-adapter-authoring.md) enforce this.

## Pull requests stay with people

Ambrosio never approves, requests changes on or merges a pull request, and it never scores
people. Those decisions belong to human reviewers and maintainers.

## Conduct and security

All participants follow the [Code of Conduct](CODE_OF_CONDUCT.md). Vulnerabilities are reported
privately as described in [SECURITY.md](SECURITY.md).
