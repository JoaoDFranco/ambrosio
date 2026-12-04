# [Spike] Validate the Cursor TypeScript SDK for local Ambrosio runs

## Goal

Decide whether the Cursor TypeScript SDK can drive local Ambrosio runs (start, stream, cancel, usage), or whether the CLI fallback is needed.

## Background

The Work Engine needs a runner that starts an agent in a git worktree with a compiled prompt and context pack, streams progress to the console, and reports usage. The Cursor Python SDK documents agents, runs, typed stream messages, and cancellation. The TypeScript equivalents have not been verified yet.

## Investigation areas

- Creating an agent with a local workspace path and a model.
- Stream message types, and how they map to Ambrosio run events.
- Cancellation, timeouts, and recovery after a server restart.
- Usage and cost reporting per run.
- How hooks behave during runs driven by the SDK.

## Deliverables

- A written summary with a recommendation: SDK, CLI, or both.
- A minimal runner prototype behind the `AgentRunner` interface.
- Broken-out implementation tickets with T-shirt sizes.

## Acceptance criteria

- [ ] A local run starts in a test worktree and streams events to the console.
- [ ] Cancelling a run stops the agent within 10 seconds.
- [ ] Usage and cost are recorded for the run.
- [ ] Hooks block `git push` during the run.
- [ ] The recommendation lists the open risks and the fallback.

## Timebox

3 days.

## References

- [Cursor Python SDK](https://cursor.com/docs/sdk/python)
- Technical document section on local Cursor SDK integration
