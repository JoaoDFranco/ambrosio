# ADR-0019: Routing envelopes and federation

## Status

accepted

## Context and Problem Statement

A project can draw on a personal brain and on team brains, and some of what it learns may be shared with a team. Reads and writes must follow explicit routing rules that can be explained and hashed.

## Decision Drivers

- Explicit read and write scopes per project
- Personal data stays personal unless promoted
- Read-only archives never become write targets
- Routing decisions that can be explained and verified

## Considered Options

1. Implicit routing by naming convention
2. A single team brain per project
3. A routing envelope compiled from bindings, with modes and a hash

## Decision Outcome

A project binds brains explicitly, and a routing mode of personal only, single team or multi team decides what the project can do. The binding order is core, organisation, mounted brains, project and personal, with run overrides innermost and locked keys always winning. The server compiles the bindings into a routing envelope: allowed read scopes, read-only archive scopes, whether personal writes are enabled, the target team brains with their repository, path and domain filters, the classification ceiling and an envelope hash. A brain mounted as a read-only archive enters read scopes only and is never a write target. Material moves between horizons only through an admission decision with separate personal and team thresholds, and promotion to a team brain needs an approval. Team profiles no longer exist; bindings replace them.

### Consequences

**Good**

- Every routing decision can be explained from the envelope
- Federation is opt-in and per project
- Promotion is auditable

**Bad**

- Mode and binding configuration is more involved than a single setting
- Routing changes must recompute and re-verify envelopes

## Related decisions

- [ADR-0006](0006-layered-packs-with-locked-keys.md) — The layer order extends with mounted brains and projects
- [ADR-0016](0016-changesets-and-pinned-visibility.md) — Promotion writes through changesets
