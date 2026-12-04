# ADR-0020: Bag learning and bag accept

## Status

accepted

## Context and Problem Statement

Agents improve through outcomes, but their packages are immutable per version. Learning needs a place to accumulate without rewriting shipped packages, and acceptance of learned material needs the same care as other writes.

## Decision Drivers

- Agent packages stay immutable
- Learning is recorded with its evidence
- Acceptance is explicit, bound to the payload and consumed once
- Rejected or retired material stays visible in history

## Considered Options

1. Update the agent package in place
2. Learn into free-form notes
3. Learn into external knowledge bags with append-only history and a decision service

## Decision Outcome

Automated learning updates only external knowledge bags, never the agent package. A learning outcome is written in one transaction by the meta role: the signal row with whether it applied, the learning columns and a history entry. The history table is append-only. A person decides on a bag reference through one service: it locks the reference, checks the base revision and the recomputed payload hash, consumes the knowledge-accept approval, then writes the decision columns and a history entry. Accept, reject and retire all use the same approval binding of reference, base revision and payload hash. Bag references never enter a changeset. Imported agents start on trial with untrusted scripts until the owner trusts them.

### Consequences

**Good**

- Package versions remain reproducible
- Every learned item can be traced to its signals and decision
- Roles hold only the columns they need to write

**Bad**

- Bag decisions are a second acceptance path next to changesets
- Bags need their own retention and review attention

## Related decisions

- [ADR-0011](0011-agent-packages-and-knowledge-bags.md) — Packages and bags
- [ADR-0005](0005-approval-tokens-bound-to-payload-hash.md) — Accept consumes a payload-bound approval
