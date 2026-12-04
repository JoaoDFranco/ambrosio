# ADR-0018: Run cage and harness credentials

## Status

accepted

## Context and Problem Statement

Agents run code and shell commands chosen by a model. A run must not be able to read the owner's secrets, write outside its worktree or act with more authority than its step allows.

## Decision Drivers

- Contain untrusted agent behaviour
- One policy shared by hooks and shell shims
- Run artefacts kept out of the agent's reach
- No owner credential ever enters a child process

## Considered Options

1. Run the agent directly in the user's environment
2. Rely on the harness's own permission prompts
3. Run each step in a cage with sealed policy, scrubbed environment and run-scoped credentials

## Decision Outcome

Runs go through a harness port with one adapter per supported harness, and every step executes inside an execution cage. The cage seals its hook scripts and a per-step policy file, puts shell shims first on the path so hooks and shims call the same policy program, scrubs the child's environment and verifies the policy seal on every call. Run bundles are written under the workspace's own runs directory, never inside the agent's worktree. A child receives a run-scoped read-only token and its one model-service variable; owner tokens never enter a child, and a run token may call only the routes on a short allow-list. A harness that declares no environment variable for its login cannot run in the cage, because no login directory is mounted. Which harnesses may run is a setting, not a code path.

### Consequences

**Good**

- A misbehaving agent cannot reach secrets or rewrite its own policy
- Adding a harness means writing one adapter
- Run evidence is trustworthy because the agent cannot edit it

**Bad**

- Harnesses that need login files are unsupported in the cage
- The cage adds setup cost and platform-specific work

## Related decisions

- [ADR-0004](0004-cursor-cli-first-runner.md) — The first runner, now one harness among several
- [ADR-0005](0005-approval-tokens-bound-to-payload-hash.md) — Approvals stay outside the cage
