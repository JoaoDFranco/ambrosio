# ADR-0013: Three-repository split

## Status

accepted

## Context and Problem Statement

An installation mixes three kinds of content: generic product code, organisation-specific
configuration (ticket tracker sites, repository registries, team profiles) and the knowledge a
team builds up. They have different owners, audiences and confidentiality, so they should not
share one repository.

## Decision Drivers

- The core repository must stay free of organisation identifiers, and CI must prove it
- Organisation configuration is usually private
- Each workspace needs a reviewable, git-tracked copy of its knowledge

## Considered Options

1. **Three repositories: core, organisation pack, knowledge mirror**
2. **One repository with a private subfolder**: exports and CI can leak the subfolder
3. **One fork of the core per organisation**: every fork drifts from the core

## Decision Outcome

Chosen option: **three repositories**. The core ships `packs/core` and the `packs/oss-starter`
demo pack. An organisation pack holds tracker sites, the repository registry and team profiles,
and declares the core versions it supports. `ambrosio knowledge init` creates the knowledge
repository that the brain mirrors into.

### Consequences

**Good**

- `pnpm check:identifiers` enforces the boundary on the core
- The core is published under Apache-2.0 while organisation packs can stay private

**Bad**

- A change that spans the core and an organisation pack needs two coordinated pull requests

## Related decisions

- [ADR-0003](0003-db-canonical-knowledge-with-git-mirror.md): knowledge git mirror
- [ADR-0006](0006-layered-packs-with-locked-keys.md): layered packs with locked keys
