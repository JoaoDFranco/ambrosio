# ADR-0005: Approval tokens bound to payload hash

## Status

accepted

## Context and Problem Statement

External writes (Jira, GitHub, Slack, filesystem outside workspace, exports, SQL, and related actions) must be explicit, reviewable, and non-replayable: no external write happens without an approval token bound to the exact payload hash.

## Decision Drivers

- Fail closed by default: a missing, expired, or mismatched token blocks the write
- Operator previews exact payload in `ConfirmWriteDialog`
- Cryptographic binding via `hashPayload` (kernel)
- Colleague review posts bind the PR head SHA, so a moved head voids the token

## Considered Options

1. **Single-use tokens with TTL, action + payloadHash (+ destination | headSha)** — the approval action vocabulary
2. **Session-wide write consent** — rejected; too coarse to bind each write to its payload
3. **Post-hoc audit only** — rejected; no prevention

## Decision Outcome

Chosen option: **ApprovalService issues tokens consumed by ApprovalGate** with `APPROVAL_TTL_MINUTES = 15`, single use, binding `action + payloadHash` and optional `destination` (every Slack post binds its channel) or `headSha` (colleague reviews).

### Consequences

**Good**

- Every gateway checks consumption before I/O
- UI and CLI share the same schema actions (`ApprovalAction`)

**Bad**

- Operators must re-approve when payload changes slightly; intentional friction

## Related decisions

- Every external write needs approval; there is no bypass toggle
- The approval action vocabulary lists each write action and how Jira-write payloads are normalized before hashing
- [ADR-0012](0012-colleague-reviews-comment-only.md) — head SHA binding for colleague reviews
