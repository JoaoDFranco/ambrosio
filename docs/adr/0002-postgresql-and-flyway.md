# ADR-0002: PostgreSQL and Flyway

## Status

accepted

## Context and Problem Statement

Ambrosio needs durable structured storage for knowledge provenance, runs, approvals, and job queues, with forward-only schema evolution: released migrations are never edited, and every change ships as a new versioned SQL file.

## Decision Drivers

- Relational integrity for revisions, evidence, and reviews
- `pgvector` path for optional semantic retrieval
- Permissive licence for a potentially open-sourced core
- SQL-first migrations reviewable in PRs

## Considered Options

1. **Flyway** — versioned SQL migrations, Apache-2.0
2. **Liquibase Community** — Functional Source License since 5.0 and a contributor CLA, both friction for an open-source core
3. **SQLite** — simpler but weak concurrency and no pgvector

## Decision Outcome

Chosen option: **PostgreSQL 17 with pgvector in Docker, migrated by Flyway**, because it gives one relational store with a vector extension and avoids Liquibase licensing friction.

### Consequences

**Good**

- One database for domain data and the job queue ([ADR-0009](0009-postgres-job-queue.md))
- Repeatable roles and grants via Flyway repeatable migrations

**Bad**

- Requires Docker locally; a lite SQLite mode remains a possible alternative

## Related decisions

- [ADR-0003](0003-db-canonical-knowledge-with-git-mirror.md) — the database is canonical for knowledge
- [ADR-0009](0009-postgres-job-queue.md) — job queue in the same database
