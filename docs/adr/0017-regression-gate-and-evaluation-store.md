# ADR-0017: Regression gate and evaluation store

## Status

accepted

## Context and Problem Statement

A knowledge change can make answers worse without any test failing. Changes need a measured check before they publish, and the measurements must not leak into the data they evaluate.

## Decision Drivers

- Detect quality regressions before publish
- Safety shortfalls must never be overridable
- Bounded model spend per check
- Evaluation data kept apart from the knowledge it grades

## Considered Options

1. Rely on review only
2. Run a fixed test set against every change with no cost bound
3. Run a stratified probe set under a lease, with scopes by risk and a token cap

## Decision Outcome

Every changeset passes a gate before it publishes. The gate runs at one of three scopes: static checks only, safety checks only (used in shadow mode) and the full probe run (used in enforce mode). A probe set holds at most ninety questions, ten per stratum, and a stratum needs a minimum number of questions to count. A lease prevents two gate runs on one changeset, and a token cap derived from the planned number of answers bounds spend. A quality shortfall beyond the margin blocks the changeset, and the owner may override it only with a payload-bound approval. A safety shortfall always blocks and can never be overridden. In shadow mode a quality shortfall is returned as a warning. The gate builds its treatment context from gate-only functions, runs its probes through its own runner, and a full run adds a baseline arm without memory. Golden questions, judge labels and run results live in an evaluation store under their own role, with leakage checks between the tuning and held-out splits.

### Consequences

**Good**

- Regressions surface before readers see them
- Spend is bounded and predictable
- Safety checks cannot be talked around

**Bad**

- Probe sets need curation and calibration
- A full gate run adds latency to publishing

## Related decisions

- [ADR-0016](0016-changesets-and-pinned-visibility.md) — The gate runs over staged changesets
- [ADR-0015](0015-workspace-databases-and-database-roles.md) — The evaluation role holds the store
