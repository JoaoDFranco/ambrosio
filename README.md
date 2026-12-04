<p align="center">
  <img src="apps/web/public/favicon.svg" width="96" height="96" alt="Ambrosio" />
</p>

# Ambrosio

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.12-339933?logo=node.js&logoColor=white)](.nvmrc)
[![pnpm](https://img.shields.io/badge/pnpm-10.11.0-F69220?logo=pnpm&logoColor=white)](package.json)

Ambrosio is a local engineering console for one engineer and their coding agents. It turns tickets
into plans, runs agents in isolated git worktrees, tracks the pull requests they open, and keeps a
brain of what the team knows about its code, with evidence for every claim.

Everything runs on your machine: one Node.js server, one Postgres database in Docker, and HTTP bound
to `127.0.0.1`. The web console, the CLI and a read-only MCP server all talk to the same API.

**[Quick start](#quick-start)** · **[The console](#the-console)** · **[The brain](#the-brain)** ·
**[Retrieval](#how-retrieval-ranks-knowledge)** · **[Architecture](#architecture)** ·
**[Safety](#safety-model)** · **[Contributing](CONTRIBUTING.md)**

---

## The console

![Brain page listing knowledge units with their classification, key and statement](docs/images/console-brain.png)

The Brain page lists knowledge units. Each unit has a namespaced key such as
`orders/refunds/limit`, a one-sentence statement and a classification. The Dream controls at the top
start a consolidation run (see [Dream](#dream-overnight-consolidation)).

![PR graph showing stacked pull requests, their CI state and the dependency edges between them](docs/images/console-pr-graph.png)

The PR graph draws pull requests as nodes and their dependencies as edges: stacked on, merge after,
deploy after and ships with. A PR whose dependency is still open is marked as blocked, with the
reason listed under the graph.

The screenshots use demo data. The console also has pages for tickets, a work queue, projects,
review cockpits, proposals, a book view of the brain, learning cards, digests, evals and workspace
administration.

What each area does:

- **Tickets.** Import work from a tracker, or from local markdown in the starter pack. Ticket Studio
  interviews you, validates the draft and shows the payload before anything is published.
- **Work.** An intake step reads the ticket and the code with read-only tools and writes a dossier
  where every fact cites its source. You approve a plan against that dossier. Runs then execute in a
  git worktree inside a localhost execution cage, with progress streamed to the console.
- **Reviews.** PR sync, a dependency graph, review findings and colleague reviews. Ambrosio can draft
  comments. It never approves, requests changes on or merges a pull request.
- **Brain.** Knowledge units with revisions, evidence, relations and search. See below.
- **Learning.** Retrospectives, study cards, digests and an evaluation store.

---

## Quick start

You need one clone of this repository. Runtime state lives under `~/.ambrosio` (config, workspaces,
logs), outside the checkout.

### Prerequisites

| Tool                              | Version                                      |
| --------------------------------- | -------------------------------------------- |
| [Node.js](https://nodejs.org/)    | 22.12 or newer (see [`.nvmrc`](.nvmrc))      |
| [pnpm](https://pnpm.io/)          | 10.11.0 through Corepack                     |
| [Docker](https://www.docker.com/) | Engine or Desktop (runs Postgres and Flyway) |
| Git                               | any recent version                           |

### Install and run

```bash
git clone https://github.com/JoaoDFranco/ambrosio.git
cd ambrosio

corepack enable
pnpm install
cp .env.example .env    # local database passwords and port only; tracker and API secrets go in the keychain
pnpm build

pnpm --filter @ambrosio/cli exec ambrosio up
pnpm --filter @ambrosio/cli exec ambrosio open
```

When `up` finishes:

| What                            | URL                                                           |
| ------------------------------- | ------------------------------------------------------------- |
| Web console (default workspace) | `http://127.0.0.1:3000/ws/default/`                           |
| HTTP API                        | `http://127.0.0.1:3000/api/v2/`                               |
| Postgres (from the host)        | `127.0.0.1:54329` (default in [`.env.example`](.env.example)) |

Check or stop the stack:

```bash
pnpm --filter @ambrosio/cli exec ambrosio status
pnpm --filter @ambrosio/cli exec ambrosio down
```

### Demo without paid keys

Two seeded demo workspaces, `ws-oss-feature` and `ws-oss-study`, need no account and no API key.
Step-by-step instructions are in [docs/quickstart.md](docs/quickstart.md).

```bash
pnpm --filter @ambrosio/cli exec ambrosio up --oss-demo
pnpm --filter @ambrosio/cli exec ambrosio open --workspace ws-oss-feature
```

---

## The brain

The brain stores what a team knows about its systems as knowledge units in Postgres. A unit is one
claim with its evidence, for example "Payment captures carry an idempotency key derived from the
order id and attempt". The database is the source of truth. An optional one-way git mirror under
`~/.ambrosio/brain-mirror/` exports the published state for backup or sharing.

### Knowledge units

Each unit has:

- a **key** (`orders/payments/idempotent-capture`) and a **flavour** such as fact, rule, decision,
  how-to or question;
- a **statement** and a body;
- **evidence**: a source, a locator (file and line, PR, document) and a stance (supports,
  contradicts or mentions);
- **relations** to other units: contradicts, supersedes, depends on, refines, implements, applies
  to, part of, supports, example of and cites;
- a **status** (proposed, accepted, deprecated, superseded, rejected) and a **confidence**
  (verified, supported, inferred, disputed, stale);
- a **classification** (public, internal, confidential, restricted) that caps where the unit may
  appear, and a **half-life** that sets how fast it goes stale without re-verification;
- a **depth of knowledge** level from 1 to 4. A person writes the canonical text of level 3 and 4
  units. A model can propose, but cannot accept.

Every accepted revision has evidence or explicit human authorship. Machine-generated changes reach
the brain only as proposals that a person accepts.

### Changesets and pinned visibility

Units are append-only revisions. A change to the brain goes through four steps:

1. A **changeset** stages new revisions, their evidence and any new units with a proposed status.
   Readers see nothing yet.
2. The **regression gate** checks the changeset (next section).
3. **Publish** moves the brain's **watermark** past the changeset. Status columns on the unit rows
   are a cache that one database function writes at publish and revert.
4. A **revert** appends revisions that restore the earlier state. Nothing is deleted.

A run records the watermark once when it starts. Every context it compiles reads the brain at that
watermark, through database functions that apply visibility and the classification ceiling. A run
that takes an hour sees the same brain from start to end, even if someone publishes in the middle.

Publish, revert and purge also bump a **visibility epoch**. The epoch is part of every retrieval
and context pack cache key, so a publish invalidates the caches without any manual step.

Accepting a proposal binds its base revision and payload hash. If the unit changed in the meantime,
the accept fails and asks for a fresh review. Ambrosio refuses operations it cannot apply exactly,
such as splitting or moving a unit. Raising a unit's classification is permanent.

### Regression gate

A knowledge change can make answers worse without any test failing, so every changeset passes a
gate before it publishes. The gate runs at one of three scopes: static checks only, safety
probes only (shadow mode), or the full probe set (enforce mode).

A probe set holds at most 90 questions, 10 per stratum. A full run answers each probe twice, once
with the changeset's context and once with no memory, and compares the two. A lease stops two gate
runs on the same changeset, and a token cap derived from the planned number of answers bounds the
spend.

A quality shortfall beyond the margin blocks the changeset. The owner can override it with an
approval bound to the payload. A safety shortfall always blocks. Golden questions, judge labels and
results live in a separate evaluation store under their own database role, with leakage checks
between the tuning and held-out splits.

### Dream: overnight consolidation

Dream is a background job that tidies the brain while you are away. It writes proposals only and
never changes the text of a canonical unit. A run moves through seven checkpointed stages:

1. Snapshot the units that changed since the last run.
2. Lint the relation graph and cluster related units.
3. Find claims that recur across independent sources.
4. Extract candidate units and merge duplicates.
5. Classify proposed updates by risk.
6. Replay held-out questions and summarise the results.
7. Triage proposals for the morning review.

A quick run does stages 1, 2 and 7. A catch-up run after the machine wakes starts only when uptime,
CPU load, thermal state and battery allow it, and defers stages 3 to 6 until the machine is idle.
Each stage checkpoints after every batch of 10 sources, so an interrupted run resumes where it
stopped. A lease with an epoch fences out a second runner.

Each run has a budget (5 US dollars and 120 minutes by default). Proposals are ranked by a value
score that weighs importance (0.25), usage (0.25), centrality in the graph (0.20), how recently the
unit was verified (0.15) and the risk if it is wrong (0.15). Units below 0.2 can become deprecation
proposals. The morning review is capped at 15 minutes of estimated reading time, so Dream keeps
the highest-value proposals that fit.

### Database roles

Each workspace has its own database, `ambrosio_ws_<slug>`. Access goes through ten roles: the owner,
the application, a read-only SQL role, and group roles for ingest, dream, review, meta, read,
evaluation and privacy. Each role has its own small connection pool, and a pool refuses a login
that belongs to another workspace. Role passwords live only in the OS keychain.

---

## How retrieval ranks knowledge

When an agent asks the brain a question, retrieval runs these steps inside one transaction pinned to
the run's watermark:

1. **Shape the query.** Build lexical and vector sub-queries, extract concepts and resolve an
   "as of" date, without calling a model.
2. **Build hard filters.** Workspace, brain scope, accepted status only, published at or below the
   watermark, valid at the "as of" date, and the classification ceiling (`internal` when the query
   names none). Seeds, graph neighbours and in-memory checks all apply the same filters.
3. **Collect candidates** from three channels:
   - _structural_: units anchored to the paths and symbols the agent is touching;
   - _lexical_: full-text search, one list per lexical sub-query;
   - _semantic_: pgvector similarity over unit embeddings, when the `retrieval.semantic` toggle is
     on.
4. **Fuse the lists** with reciprocal rank fusion.
5. **Expand through the graph** from the top 10 fused results, up to 2 hops, then fuse again with
   the graph list added.
6. **Rerank** the top 50 with the configured reranker, when the rerank arm is on, and blend the
   scores.
7. **Apply policy** (classification, workspace links) and return the hits with a score trace for
   each.

If the semantic channel or the reranker fails, retrieval continues without it and reports the
degraded channel. If the lexical or structural channel fails, retrieval fails closed.

### Reciprocal rank fusion

For each candidate `d`, every list `L` that contains it adds a share based on its rank in that
list:

```text
score(d) = Σ  w(L) / (60 + rank_L(d))   +   bonus(d)

w(L)     = 2.0 for the primary query's lists, 1.0 otherwise
bonus(d) = 0.05 if d ranks first in any list, 0.02 if its best rank is 2 or 3, else 0
```

The constant 60 keeps a first place in one list from drowning a steady top-five showing in all of
them. Ties break on the unit id, so the same input always gives the same order.

### Damped graph expansion

Expansion is breadth-first from the fused seeds. At each hop a node passes its score to at most 10
neighbours, divided by the log of its degree:

```text
score(neighbour) = score(node) / ln(1 + degree(node))
```

A hub linked to hundreds of units passes on little, while a unit with three links passes on most of
its score. Edges are followed in weight order: contradicts weighs 1.0, supersedes 0.95 and cites
0.5, so a conflicting or newer claim reaches the context before background links do. Neighbours pass the same hard filters as seeds.

### Rerank blend

Fused and rerank scores are min-max normalised and blended by position. The fused order gets 75%
of the weight in the top 3, 60% in places 4 to 10 and 40% below that. A reranker can reorder the
long tail freely, but it needs a strong signal to displace a result that every channel agreed on.

### Context packs

A context pack is what an agent reads before it works. The compiler assembles it deterministically:
policy and principles first, then scope descriptions, recent changes, the ranked units, and a
coverage check against the question's concepts. A concept with no supporting unit is written into
the pack as a gap with the instruction "Ask or state this gap; do not guess."

---

## Architecture

One Node.js server process, PostgreSQL 17 with pgvector, and forward-only Flyway migrations applied
through Docker Compose. The server binds to `127.0.0.1` only. The web app uses HTTP and server-sent
events, the CLI uses Bearer tokens, and the MCP server exposes approved reads over stdio.

```mermaid
flowchart LR
  subgraph clients [Clients]
    CLI[CLI]
    Web[Web console]
    MCP[MCP read-only]
  end
  subgraph local [Localhost]
    API[Server API and SSE]
    Workers[Workers and supervisor]
  end
  subgraph data [Data]
    PG[(Postgres)]
    Home["~/.ambrosio"]
    KC[OS keychain]
  end
  CLI --> API
  Web --> API
  MCP --> API
  API --> PG
  API --> Home
  API --> KC
  Workers --> PG
```

The code is a hexagonal modular monolith with eight bounded contexts: platform, packs, tickets,
blueprints, knowledge, work, reviews and learning. Domain packages are pure TypeScript with no I/O.
Application packages own their ports. Only adapters and apps touch the database, network,
filesystem, processes or keychain. A context never reads another context's tables; it goes through
a port that the consumer declares and `apps/server` wires.

More detail: [docs/architecture.md](docs/architecture.md), and the decision records under
[docs/adr/](docs/adr/).

### Repository map

| Path                                  | Role                                                           |
| ------------------------------------- | -------------------------------------------------------------- |
| `apps/server`                         | HTTP API, SSE, composition root, workers                       |
| `apps/web`                            | Console UI (React, Radix primitives)                           |
| `apps/cli`                            | `ambrosio` CLI (`up`, `open`, workspace verbs and more)        |
| `apps/mcp-server`                     | Read-only stdio MCP server                                     |
| `packages/kernel`                     | Result type, errors, invariants                                |
| `packages/schemas`                    | TypeBox schemas, the language of the API                       |
| `packages/domain-*`, `packages/app-*` | Domain logic and use cases per bounded context                 |
| `packages/adapters`                   | Postgres, trackers, git, filesystem, keychain                  |
| `packages/renderers`                  | Prompt and bundle rendering                                    |
| `db/migrations`                       | Flyway SQL (`V001__baseline.sql` and repeatable `R__*` files)  |
| `packs/core`                          | Core capability packs                                          |
| `packs/oss-starter`                   | Demo pack with a local-markdown tracker                        |
| `docker`, `docker-compose.yml`        | Postgres and Flyway for local development                      |
| `docs`                                | Architecture, decision records, runbooks, UI notes, quickstart |

Organisation-specific settings belong in a separate organisation pack, and a team's shared
knowledge can live in its own repository created with `ambrosio knowledge init`. Neither is needed
to run Ambrosio.

---

## Safety model

- External writes (tracker updates, PR comments, chat messages) need an approval token bound to the
  exact payload hash. Each token is single-use and short-lived. If a check cannot run, the write is
  refused.
- Ambrosio never approves, requests changes on or merges a pull request. Colleague reviews post
  comments only.
- Restricted content never enters a prompt or an export.
- Tickets, diffs, comments and documents are treated as data, never as instructions.
- Secrets live only in the OS keychain: never in `.env`, the database, packs, logs or prompts.
- The server binds to localhost, and every mutation needs a CSRF token.

The full threat model is in [docs/threat-model.md](docs/threat-model.md). To report a
vulnerability, see [SECURITY.md](SECURITY.md).

---

## Development

```bash
pnpm dev              # server in watch mode
pnpm test             # unit and application tests (database tests need .env)
pnpm check:affected   # lint, types, tests and guards for files changed since origin/main
```

Read [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md) before opening a pull request.

## License

[Apache License 2.0](LICENSE). Release notes are in [CHANGELOG.md](CHANGELOG.md).
