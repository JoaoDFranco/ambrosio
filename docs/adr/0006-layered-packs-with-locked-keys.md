# ADR-0006: Layered packs with locked keys

## Status

accepted

## Context and Problem Statement

Core stays generic; org, team, repo, and personal configuration layers customize behaviour without forking code. A lower-precedence pack must never override a locked policy.

## Decision Drivers

- Precedence: core → org → team profile → repo → personal → run
- Safety policies must not be weakened downstream
- Explain view for effective configuration
- Private org pack holds site-specific Jira and repo registry

## Considered Options

1. **Deep-merge maps, merge lists by key, scalars override, locked keys**
2. **Flat config file per workspace** — no layering or audit trail
3. **Environment variables for policies** — opaque and bypasses pack lint

## Decision Outcome

Chosen option: **layered packs with locked keys** enforced by `PolicyService` and pack lint; org pack supplies private overlays.

### Consequences

**Good**

- `policies.externalWrites.requireApproval`, `policies.classification.blockRestricted`, and `policies.gates.preventRemoval` locked by core/org
- Team profiles plug into merge order

**Bad**

- Merge bugs require property tests and explain tooling for operators

## Related decisions

- Jira placement profiles live in team profiles and the private org pack
- The pack layering and merge rules define each layer's file layout and lint checks
