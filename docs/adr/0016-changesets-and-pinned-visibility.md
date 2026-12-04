# ADR-0016: Changesets and pinned visibility

## Status

accepted

## Context and Problem Statement

Knowledge changes arrive in batches that must be validated, published or reverted as one unit, and every run must see a stable view of the brain while it works.

## Decision Drivers

- Staged changes must be inert until published
- A revert must be exact and append-only
- Reads inside a run must not shift under it
- Caches must never serve stale visibility

## Considered Options

1. Edit knowledge rows in place with an audit table
2. Stage changes in a side table and copy them on publish
3. Stage new revisions in a changeset, publish by watermark, and read through pinned visibility functions

## Decision Outcome

Knowledge units are append-only revisions. A changeset stages new revisions, their evidence and new unit identities with a proposed status; staging changes nothing a reader can see. State such as accepted, superseded or human-confirmed is a column of the revision, and the matching columns on the unit row are only a cache written by one database function at publish and revert. A revert appends restoring revisions instead of deleting. A run records its watermark once when it starts and every context it compiles reads at that watermark, through functions that apply visibility and the classification ceiling. Publish, revert and purge bump a visibility epoch that is part of every retrieval and pack cache key, so no cache is cleared by hand. Accepting a proposal binds the base revision and the payload hash, and a stale base returns an error instead of rebasing inside the accept transaction. Operations the system cannot apply exactly, such as split and move, are refused. Raising a unit's classification is permanent.

### Consequences

**Good**

- Readers get exact, repeatable views
- Publish and revert are cheap and fully auditable
- Cache invalidation needs no manual step

**Bad**

- Visibility functions are a contract that every read path must use
- Revision tables grow monotonically and rely on retention rules

## Related decisions

- [ADR-0003](0003-db-canonical-knowledge-with-git-mirror.md) — The database is canonical; the mirror follows the published watermark
- [ADR-0017](0017-regression-gate-and-evaluation-store.md) — The gate decides whether a changeset may publish
