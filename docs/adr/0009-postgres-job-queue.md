# ADR-0009: PostgreSQL job queue

## Status

accepted

## Context and Problem Statement

Background work (PR sync, sweeps, dream, digests, intake staleness) must run locally without extra infrastructure.

## Decision Drivers

- Same PostgreSQL instance as domain data
- In-process workers and scheduler in the server process initially
- Adaptive schedules (e.g. `prsync.poll`)
- Later split to separate worker entrypoint without code fork

## Considered Options

1. **`job` and `job_schedule` tables with `JobService` / `SchedulerService`** — workers and scheduler inside the server process
2. **Redis / BullMQ** — an extra container to run on every laptop
3. **OS cron only** — no transactional enqueue with domain events

## Decision Outcome

Chosen option: **PostgreSQL-backed queue** processed by in-process workers co-located with the API server.

### Consequences

**Good**

- Enqueue in same transaction as domain writes via `UnitOfWork`
- Flyway owns queue schema alongside platform tables

**Bad**

- Worker CPU shares the API process until optionally split

## Related decisions

- Runtime topology: one local server process hosts API, workers, and scheduler
- Job names form a fixed vocabulary shared by the scheduler and workers
- [ADR-0002](0002-postgresql-and-flyway.md) — PostgreSQL choice
