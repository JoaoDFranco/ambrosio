# ADR-0008: TypeBox as the published language

## Status

accepted

## Context and Problem Statement

Machine-readable artefacts (API bodies, orchestration plans, dossiers, agent outputs) need one schema story shared by server, CLI, web, and tests. Machine formats are defined as JSON Schema.

## Decision Drivers

- JSON Schema compatible validation
- TypeScript types via `@sinclair/typebox` `Static`
- `@ambrosio/schemas` imports only kernel (schema boundary)
- YAML remains for human-edited pack files

## Considered Options

1. **TypeBox schemas in `@ambrosio/schemas`** — the schemas layer imports only the kernel
2. **Hand-written interfaces only** — drift from API
3. **Zod in server only** — splits CLI/web validation story
4. **RDF / JSON-LD ontology** — heavy tooling

## Decision Outcome

Chosen option: **TypeBox as the published language** for JSON payloads; pack YAML validated against the same shapes where applicable.

### Consequences

**Good**

- Fastify type provider and Vitest fixtures share schemas
- `ProblemDetails` and approval payloads stay consistent

**Bad**

- Large schema module requires disciplined barrels

## Related decisions

- Machine formats are JSON Schema; human-edited files stay YAML or Markdown
- The schemas layer depends only on the kernel and never on domain or adapter packages
- A formal ontology is deferred
