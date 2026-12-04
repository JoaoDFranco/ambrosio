# ADR-0014: Background model profiles

## Status

accepted

## Context and Problem Statement

Background blueprints (extraction, embeddings, judges, overnight jobs) need model routing beyond
interactive Cursor turns. Local and paid API providers carry different data risks, so each needs
an explicit opt-in.

## Decision Drivers

- Background work falls back to Cursor by default
- Local providers (`models.local`) and API providers (`models.api`) are off by default
- The data policy blocks restricted classifications from outbound prompts
- Fine-tuned local weights are treated as confidential

## Considered Options

1. **Cursor by default; local and paid API providers behind separate toggles**
2. **One cloud API provider for every language step**: puts an API key next to interactive work
3. **Always Cursor for background work**: too slow and costly for batch jobs

## Decision Outcome

Chosen option: **option 1**. `ModelRouterService` routes each background blueprint by its model
profile, falls back to Cursor, and refuses a provider whose toggle is off or whose data policy
does not allow the classification of the input.

### Consequences

**Good**

- The interactive path stays free of API keys ([ADR-0010](0010-interactive-cursor-only-background-model-profiles.md))
- Bake-off and `dataPolicy` fields live in `models.yaml`

**Bad**

- Embeddings and reranking stay off until an operator enables a background provider

## Related decisions

- [ADR-0010](0010-interactive-cursor-only-background-model-profiles.md): interactive steps run as Cursor agent turns
- The toggles `models.local` and `models.api` default to off
