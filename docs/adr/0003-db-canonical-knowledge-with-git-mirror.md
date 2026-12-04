# ADR-0003: Database-canonical knowledge with git mirror

## Status

accepted

## Context and Problem Statement

The Brain must support queries, proposals, review workflow, and provenance. Operators also want git-friendly exports for backup and optional sharing.

## Decision Drivers

- Structured queries and transactional proposals
- Human-gated acceptance: every accepted revision has evidence or explicit human authorship, machine-originated changes never become accepted without a human decision, and the canonical text of DOK3 and DOK4 units is written by a human
- Optional git mirror under `~/.ambrosio/brain-mirror/`
- Avoid dual-write sync bugs

## Considered Options

1. **Database canonical, git mirror one-way** — mirror reflects accepted state; no automatic merge from files
2. **Files canonical with database index** — git Markdown wiki style
3. **Graph database** — an extra service to run on every laptop

## Decision Outcome

Chosen option: **PostgreSQL canonical with a one-way git mirror**, because it preserves the relational acceptance and provenance rules while still supporting export and `ambrosio knowledge init`. A file-only brain was rejected because it cannot enforce those rules transactionally.

### Consequences

**Good**

- Single source of truth for acceptance and revision history
- Mirror repo created at runtime, not shipped in core

**Bad**

- Colleagues cannot edit the brain purely through git without an import path

## Related decisions

- [ADR-0002](0002-postgresql-and-flyway.md) — PostgreSQL as the store
- [ADR-0013](0013-three-repository-split.md) — knowledge mirror as its own repository
