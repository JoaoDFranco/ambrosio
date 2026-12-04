# ADR-0011: Agent packages and knowledge bags

## Status

accepted

## Context and Problem Statement

Agents ship as versioned packages with skills, evaluations, and layered knowledge bags. Sharing beyond a single machine touches catalogue layout and trial governance.

## Decision Drivers

- Package = blueprint + Agent Skills folders; bag outside package tarball
- Trial agents until trusted
- Team catalogue channel vs private repo
- Bag size and token budget
- No automated process writes to an agent package; it changes only through a new version the operator approves, and the knowledge bag is the only part that learns
- An imported agent never gets more permissions than the locked policies and allowlists grant; its scripts stay disabled until that version is trusted

## Considered Options

1. **Marketplace-oriented packages with external bag JSONL**
2. **Monolithic tar with embedded references only** — harder to learn/update bags
3. **Run agents only from core pack** — blocks team sharing

## Decision Outcome

Chosen option: **AgentPackageService import/export with trust per version, bags in layered JSONL, catalogue proposals gated by approvals**. A team chooses where its catalogue lives: a shared channel or a private repository.

### Consequences

**Good**

- Learning updates bag metadata and references, never skill files without a new version
- Export/import hash stability is covered by tests

**Bad**

- Each team has to choose and maintain a catalogue location

## Related decisions

- Package format
- Trial agents run only when named or in shadow mode
- Bag size and token limits
