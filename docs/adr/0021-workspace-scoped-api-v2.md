# ADR-0021: Workspace-scoped API v2

## Status

accepted

## Context and Problem Statement

One installation hosts several workspaces. Every credential, request and stream must be bound to exactly one workspace, and clients must not depend on a hidden default.

## Decision Drivers

- No request acts on a workspace by accident
- No slug enumeration through error differences
- Route definitions that do not hard-code prefixes
- A single API version to document and test

## Considered Options

1. Keep a default-workspace alias next to the scoped routes
2. Select the workspace by header
3. Mount every route under a workspace prefix and remove the alias

## Decision Outcome

Workspace routes live under `/api/v2/ws/{workspace}`, and route tables store paths relative to that mount; the server adds the prefix when it mounts a module, and modules never hard-code it. Registry routes that span workspaces live under `/api/v2`. Credentials are bound to one workspace: the session cookie is named per workspace, bearer tokens belong to one workspace, and a credential for another workspace is refused with a workspace-mismatch problem before any existence check. Registry reads accept any owner session; registry changes need the default workspace's owner credential, and a cookie also needs the CSRF header. Run-scoped tokens may call only a short allow-list. The session token file is per workspace, `<home>/workspaces/<slug>/session-token`, with no home-level copy. The earlier unprefixed alias that served the default workspace and the read-only profile views are removed, so a request to the old prefix returns a not-found problem. The health route is the one unauthenticated read and doubles as the liveness probe for the command line.

### Consequences

**Good**

- Clients always name the workspace they act on
- One prefix and one set of route tables to maintain
- Credential misuse fails closed

**Bad**

- Existing scripts that used the alias must switch to the scoped paths
- The health route reveals check names to any local caller

## Related decisions

- [ADR-0015](0015-workspace-databases-and-database-roles.md) — Each workspace maps to its own database
