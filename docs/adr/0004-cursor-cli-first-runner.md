# ADR-0004: Cursor CLI-first runner

## Status

accepted

## Context and Problem Statement

Agent steps run in git worktrees with tool policies and hooks. The runner needs a verified headless path before it relies on newer SDK bindings.

## Decision Drivers

- Runners are local-only
- Headless `agent -p` with stream-json output verified first
- Never pass `--approve-mcps`; MCP servers are approved explicitly, never in bulk
- Cloud agents disabled for side-effecting steps

## Considered Options

1. **Cursor CLI headless first** — `cursor-cli` adapter; the SDK adapter waits until its API is verified
2. **Cursor SDK local only from day one** — depends on an SDK API that was not yet verified
3. **Cloud Agents runner** — behind the `runs.cloud.enabled` toggle, default off

## Decision Outcome

Chosen option: **Cursor CLI as the first production adapter**, with `cursor-sdk-local` behind it once its SDK binding is verified. Other agent CLIs are out of the interactive path.

### Consequences

**Good**

- Aligns with hook and tool-policy files written per worktree
- Same runner port names across the CLI and SDK adapters

**Bad**

- Hook payload shapes and MCP coverage in headless mode stay unverified until each binding is tested against the real CLI

## Related decisions

- [ADR-0010](0010-interactive-cursor-only-background-model-profiles.md) — interactive steps run only as Cursor agent turns
- Cloud deployment is out of scope
