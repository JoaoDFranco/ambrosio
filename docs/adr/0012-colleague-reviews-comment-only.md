# ADR-0012: Colleague reviews comment-only

## Status

accepted

## Context and Problem Statement

Reviewing others' PRs introduces untrusted code and agent configuration: a colleague's branch may carry hooks, rules, or scripts that would run with the operator's credentials. Ambrosio must assist without becoming a merge or approve bot; it never approves or merges a PR.

## Decision Drivers

- Never load colleague `.cursor/hooks.json`, rules, or linters for execution
- Post only `COMMENT` review events with approval bound to payload hash and head SHA
- Optional sandbox execution behind toggles, no network/credentials
- Disclosure line for datasets

## Considered Options

1. **Comment-only reviews with isolated checkout**
2. **Full reviewer including APPROVE** — Ambrosio must never approve a PR
3. **Skip colleague flows** — loses learning value

## Decision Outcome

Chosen option: **`ColleagueReviewService` drafts findings; posting uses `github.review.colleague` approval with head SHA binding; no APPROVE/REQUEST_CHANGES**. If the head moves before posting, the token is void and the preview is rebuilt.

### Consequences

**Good**

- Threat model mitigations map cleanly to the comment-only and no-profiling rules: references learned from code come only from merged PRs the operator did not write, and nothing stored scores or profiles a colleague
- Learning from merged PRs is optional and delayed

**Bad**

- Operator still merges manually in GitHub

## Related decisions

- [ADR-0005](0005-approval-tokens-bound-to-payload-hash.md) — approval tokens bound to payload hash and head SHA
