# ADR-0010: Interactive Cursor-only; background model profiles

## Status

accepted

## Context and Problem Statement

An earlier design contemplated an `LlmGateway` with optional cloud LLM API keys for language-only steps. The current design splits interactive and background lanes.

## Decision Drivers

- AI use policy: approved tools only; the operator stays accountable for output
- No interactive step reads an LLM API key; the gateway process has none
- Background jobs still need model routing
- The `harness.allowed` setting names the harnesses that may run interactive turns; an organisation pack may lock it to a narrower list

## Considered Options

1. **Cursor agents and skills only for interactive and language-only steps** — decided
2. **Cursor first, optional Bedrock with approval** — superseded
3. **LLM API keys in gateway** — ruled out by option 1

## Decision Outcome

Chosen option: **Cursor-only interactive path** — every chat and language-only step runs as a Cursor agent turn via `AgentGatewayService`; interactive blueprints use lane `interactive`. **The optional-Bedrock design is superseded** by this ADR together with ADR-0014 (background providers).

The former core-wide `gateway.cursorOnly` lock is replaced by the `harness.allowed` setting. The gateway refuses an interactive turn with `forbidden` when `cursor` is not in the allowed list, and an organisation pack that must keep interactive work on one harness locks `harness.allowed` to that harness in `spec.locked`.

### Consequences

**Good**

- No provider secrets in the gateway process
- Blueprint `lane` field distinguishes interactive vs background

**Bad**

- Background quality depends on which background providers the operator enables (ADR-0014)

## Related decisions

- [ADR-0014](0014-background-model-profiles.md) — background model routing
- The optional-Bedrock design is superseded by this ADR and ADR-0014
