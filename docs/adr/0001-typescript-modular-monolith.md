# ADR-0001: TypeScript modular monolith

## Status

accepted

## Context and Problem Statement

Ambrosio is a local-first console spanning a React UI, HTTP API, CLI, MCP server, domain logic, and many integrations. The implementation language must support shared schemas, strict typing across packages, and alignment with the Cursor agent toolchain, which Ambrosio drives through its CLI and TypeScript SDK.

## Decision Drivers

- One language for UI, server, adapters, and published schemas
- Strong ecosystem for JSON Schema / TypeBox and Vitest
- Match the Node.js runtime that hosts the modular monolith
- Avoid maintaining two language stacks

## Considered Options

1. **TypeScript end to end** — React, Fastify server, domain packages, adapters
2. **Python backend with React UI** — separate runtime and schema duplication
3. **TypeScript server with Python sidecar for document conversion only** — adds a second runtime for one feature

## Decision Outcome

Chosen option: **TypeScript end to end**, because it keeps types, tests, and schemas in one toolchain and matches the Cursor TypeScript SDK path. Document-heavy conversion can be added as an optional sidecar without changing the core decision. Forking an existing console such as Odysseus was rejected because its AGPL licence conflicts with a permissively licensed core.

### Consequences

**Good**

- Shared `@ambrosio/schemas` types across API, CLI, and web
- Single `pnpm` workspace whose dependency graph is limited to the pinned, approved package list

**Bad**

- CPU-bound Python libraries for some document pipelines are not native; adapters may shell out

## Related decisions

- Local-first modular monolith: one server process hosting API, workers, and scheduler
- [ADR-0008](0008-typebox-published-language.md) — TypeBox schemas shared across packages
