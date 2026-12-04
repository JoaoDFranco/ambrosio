# ADR-0015: Workspace databases and database roles

## Status

accepted

## Context and Problem Statement

Ambrosio serves several workspaces from one loopback installation. Their knowledge, runs and approvals must never mix, and no part of the application should hold more database authority than it needs.

## Decision Drivers

- Physical isolation between workspaces, not only filtered queries
- Least privilege per concern (ingest, dream, review, evaluation, privacy, read-only SQL)
- Credentials that never reach logs, prompts or packs
- A development setup that still works with one database

## Considered Options

1. One database for everyone, separated by a `workspace_id` filter
2. One database per workspace with a single shared login
3. One database per workspace, with login roles per concern that are members of group roles

## Decision Outcome

One database per workspace, named `ambrosio_ws_<slug>`, with login roles per concern. Ten roles exist: the owner, the application, the read-only SQL role and seven group roles (ingest, dream, review, meta, read, evaluation, privacy) created without login and without inheritance. Per-workspace login roles are members of those groups and their passwords live only in the operating-system keychain under a workspace-scoped name. Grants are written in a repeatable migration so they can change without a new schema version. The `workspace_id` columns stay as defence in depth. Each role has its own small connection pool, and a pool refuses credentials whose login does not belong to the workspace it serves. Backups of a workspace live under that workspace's own root, so a restore cannot cross workspaces.

### Consequences

**Good**

- Isolation is physical: a bug in a filter cannot leak another workspace
- Each background concern can be reasoned about by the grants it holds
- Role pools make connection use predictable

**Bad**

- More roles, grants and pools to provision and test

## Related decisions

- [ADR-0002](0002-postgresql-and-flyway.md) — Flyway owns the schema; grants live in a repeatable migration
