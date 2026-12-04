# Architecture overview

Ambrosio is a **local-first modular monolith**: one Node.js server, PostgreSQL in Docker, configuration packs, and Cursor agents in git worktrees. Cross-context integration uses **consumer-owned ports** wired in `apps/server/src/wiring/`—never direct access to another context's tables.

## Bounded contexts

Each context owns its tables and postgres repositories. Cross-context references are UUID/text columns without foreign keys.

### platform

**Tables:** `workspace`, `approval`, `event`, `job`, `job_schedule`, `setting`, `model_profile_run`, `model_registration`, `model_output_cache`, `slack_outbox`, `ecosystem_scan`, `ecosystem_item`, `sql_query`, `chat_session`, `export_record`, `mcp_call`.

**Services:** `ModelRegistrationService`, `ApprovalService` (implements `ApprovalGate`), `EventLogService`, `JobService`, `SchedulerService`, `ModelRouterService`, `AgentGatewayService`, `OutboxService`, `ExportService`, `ImportService`, `SqlService`, `EcosystemService`, `HealthService`.

### packs

**Tables:** `pack_install`, `team_profile`.

**Services:** `PacksService`, `ProfilesService`, `PolicyService`, `ToggleService` (implements `ToggleReader` and `SettingsReader`).

### tickets

**Tables:** `ticket_flavour`, `ticket_draft`, `jira_field_map`, `jira_operation`, `jira_external_operation`, `ticket_link`.

**Services:** `TicketStudioService`, `TicketDriftService`.

### blueprints

**Tables:** `blueprint`, `blueprint_overlay`, `eval_case`, `eval_run`, `agent_install`, `agent_catalogue`, `knowledge_reference`, `reference_signal`.

**Services:** `BlueprintService`, `AgentPackageService`, `CatalogueService`, `DiscoveryService`, `BagService`.

### knowledge

**Tables:** `source`, `knowledge_unit`, `ku_revision`, `ku_evidence`, `ku_relation`, `ku_embedding`, `proposal`, `code_anchor`, `claim_check`, `sweep_run`, `ingest_source`, `explainer`, `retrieval_cache`.

**Services:** `KnowledgeService`, `IngestService`, `RetrievalService`, `ContextCompilerService`, `ClaimService`, `BookService`, `ExplainerService`.

### work

**Tables:** `work_item`, `workflow_def`, `run`, `run_step`, `gate`, `context_manifest`, `note`, `branch_lock`, `orchestration_plan`, `jira_snapshot`, `intake_run`, `intake_source`, `intake_question`, `intake_tool`, `agent_request`.

**Services:** `WorkItemService`, `IntakeService`, `IntakeToolService`, `OrchestratorService`, `RunService`, `WorktreeService`.

### reviews

**Tables:** `pr`, `pr_event`, `pr_check`, `pr_review`, `pr_thread`, `pr_dependency`, `review`, `finding`, `review_instruction`, `external_review`, `review_note`, `review_comment_draft`.

**Services:** `PrSyncService`, `PrGraphService`, `ReviewService`, `ColleagueReviewService`.

### learning

**Tables:** `retrospective`, `learning_topic`, `study_item`, `dream_run`, `digest`, `learning_card`.

**Services:** `RetrospectiveService`, `StudyService`, `ImproverService`, `MetricsService`, `DreamService`, `DigestService`, `LearningCardService`.

### Cross-context ports (examples)

Consumer packages declare ports in `ports.ts`; server wiring bridges to providers:

| Consumer     | Example ports                                                                                                                                          |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| app-work     | `KnowledgeLookup`, `BlueprintLookup`, `BagLookup`, `JiraReader`, `CodeSearch`, `PrLookup`, `AgentRunner`, `AgentTurns`, `WorktreePort`, `OutboxDrafts` |
| app-reviews  | `GitHubPort`, `ReviewAgents`, `BagSignals`                                                                                                             |
| app-learning | `ProposalSink`, `ModelJobs`                                                                                                                            |

The runner port is `AgentRunner` (with `RunHandle`, `RunStepSpec`, …); the Jira port is `JiraGateway`.

## Package layers and import rules

| Path                    | Package                  | Layer                        | May import (internal)                                         |
| ----------------------- | ------------------------ | ---------------------------- | ------------------------------------------------------------- |
| `packages/kernel`       | `@ambrosio/kernel`       | shared kernel, pure          | none                                                          |
| `packages/schemas`      | `@ambrosio/schemas`      | published language (TypeBox) | kernel                                                        |
| `packages/domain-<ctx>` | `@ambrosio/domain-<ctx>` | pure domain                  | kernel, schemas                                               |
| `packages/app-kit`      | `@ambrosio/app-kit`      | shared app ports             | kernel, schemas                                               |
| `packages/app-<ctx>`    | `@ambrosio/app-<ctx>`    | use cases + ports            | kernel, schemas, app-kit, domain-<ctx>                        |
| `packages/renderers`    | `@ambrosio/renderers`    | pure renderers               | kernel, schemas                                               |
| `packages/adapters`     | `@ambrosio/adapters`     | I/O                          | kernel, schemas, app-kit, renderers, `import type` from app-* |
| `packages/testing`      | `@ambrosio/testing`      | test helpers                 | kernel, schemas, app-kit                                      |
| `apps/server`           | `@ambrosio/server`       | composition root             | all packages                                                  |
| `apps/web`              | `@ambrosio/web`          | React console                | kernel, schemas (browser-safe)                                |
| `apps/cli`              | `@ambrosio/cli`          | CLI                          | kernel, schemas                                               |
| `apps/mcp-server`       | `@ambrosio/mcp-server`   | read-only MCP                | kernel, schemas                                               |

Contexts `<ctx>`: `platform`, `packs`, `tickets`, `blueprints`, `knowledge`, `work`, `reviews`, `learning`.

**Rules:** domain packages perform no I/O. `@ambrosio/app-*` does not import adapters or server. `@ambrosio/schemas` imports only kernel. Adapters implement ports; **server wiring is the sole composition bridge**.

## Runtime topology

```
+---------------------------- localhost only (127.0.0.1) -----------------------------+
|                                                                                      |
|  Console (React)  <--HTTP/SSE-->  Core server (Node.js, TypeScript)                |
|  CLI  ----------------HTTP Bearer----------------^                                  |
|                                   modules: all bounded contexts                      |
|                                   in-process workers + scheduler (PostgreSQL queue)  |
|                                              |                                       |
|                         PostgreSQL (pgvector/pgvector:pg17)  <--- Flyway (one-shot)  |
|                                                                                      |
|  ~/.ambrosio/  config, session-token, packs, runs, sources, notes, brain-mirror, …   |
|  Git worktrees + Cursor agents (CLI first) + hooks + tool-policy.json               |
+--------------------------------------------------------------------------------------+
        |                  |                    |                      |
   Jira REST          GitHub via gh         Cursor agents          Slack via Outbox
```

- **One server process** with in-process workers and scheduler over the PostgreSQL `job` queue; workers may split to another entrypoint later with the same code.
- **Bind address:** loopback only; browser session cookie; CLI uses Bearer token on HTTP.
- **Read-only stdio MCP server** (`apps/mcp-server`) when `mcp.server` toggle allows.
- **Docker:** PostgreSQL 17 + pgvector; Flyway runs once before the server starts.
- **Home layout (`~/.ambrosio/`):** `config.yaml`, `session-token`, `packs/`, `runs/<run-id>/`, `sources/`, `notes/`, `brain-mirror/`, `exports/`, `backups/`, `archive/`, `scratch/`, `catalogues/`, `agents/`, `logs/`.
- **Worktrees:** sibling directories of the repository checkout (`<repo>-<run>/`) with `.ambrosio/context/`, `tool-policy.json`, and Ambrosio-written `.cursor/hooks.json` excluded from git via `.git/info/exclude`.
- **External integrations:** Jira REST gateway, GitHub through `gh`, Cursor runner adapters, document import adapters; Slack posts only through `OutboxService`.

## End-to-end data flow

Human **gates** are marked `[gate]`. Steps with **approval-token-bound external writes** are marked `[approval]`.

```
 Intent (idea, notes, PRD)
   |
   v
 Ticket Studio — flavour, interview, validate, preview
   |                              [gate] confirm spec
   v                              [approval] publish / place (Jira) when writes enabled
 Jira ticket (or export-only copy)
   |
   +--- existing tickets ---> Work Console import (key, URL, JQL, epic)
   |
   v
 Queue -> IntakeService: snapshot, brain, code, PRs, allowlisted read tools
   |                              [gate] confirm dossier (intake.confirm) [approval]
   v
 OrchestratorService -> orchestration-plan.json
   |                              [gate] plan.approve [approval]
   v
 RunService: worktrees, AgentRunner steps, gates (open PR, etc.)
   |                              [approval] github.pr.create when enabled
   v
 Review Cockpit — checks, lenses, verifier, explainer
   |                              [gate] human verdicts; [approval] github.review.own to post
   v
 Human merge in GitHub (Ambrosio never approves or merges)
   |
   v
 Learning Loop — retrospective, proposals, digests, bag updates (governed)
   |
   v
 Versioned brain + blueprints -> better next ticket/run
```

Colleague PR review (optional): triage -> `[approval]` `github.review.colleague` with head SHA -> COMMENT-only post. Slack drafts: Outbox -> `[approval]` `slack.post` bound to payload and destination.

## Safety properties

Enforcement spans the domain, app, adapter, server, and web layers. The [threat model](threat-model.md) maps each property to the threats it mitigates.

| Property                          | Guarantee                                                                                                                          | Owner                                                  | Enforcement                                                                                                 |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| Approval binding                  | Every external write needs an approval token bound to the exact action and payload hash, consumed once                             | platform — `ApprovalService`, gateways, `ApprovalGate` | Route handlers consume the approval before I/O; `packages/app-platform`, adapters, web `ConfirmWriteDialog` |
| Idempotent external operations    | Retrying an external operation never duplicates its effect                                                                         | tickets/work adapters — idempotency keys               | `jira_operation` states, recovery search; domain and adapter tests                                          |
| Evidence-backed revisions         | An accepted knowledge revision has evidence or human authorship                                                                    | knowledge — `KnowledgeService`                         | Proposal and decision pipeline                                                                              |
| Human decision on machine changes | A machine-originated knowledge change needs a human decision                                                                       | knowledge                                              | Proposal queue                                                                                              |
| Human-written deep knowledge      | Canonical DOK3 and DOK4 text is written by a human                                                                                 | knowledge                                              | Unit flavour rules and proposals                                                                            |
| Grounded claims                   | Agent claims reference the context manifest or logged tool calls                                                                   | work/reviews render path                               | Output contracts, context manifests                                                                         |
| Findings bound to head            | Review findings are bound to the head commit and policy version                                                                    | reviews — `ReviewService`                              | Findings go stale on a new commit                                                                           |
| Pinned blueprints                 | Blueprint versions used by a run are pinned by content hash                                                                        | work — `RunService` / manifests                        | Run records                                                                                                 |
| Locked policy precedence          | A lower pack layer cannot override a locked policy key                                                                             | packs — `PolicyService`, `PacksService`                | Merge and lint; property tests                                                                              |
| Restricted content containment    | Restricted content never enters a prompt or an export                                                                              | knowledge/platform — classification scanners           | Ingest, retrieval, and export paths                                                                         |
| Workspace isolation               | No retrieval across workspaces without an explicit allow link                                                                      | knowledge — `RetrievalService`                         | Scope filters                                                                                               |
| No approve or merge               | Ambrosio never approves or merges a pull request                                                                                   | reviews gateways                                       | No APPROVE or MERGE actions exist                                                                           |
| Plan-bounded side effects         | Steps with side effects run only inside an approved plan                                                                           | work — `OrchestratorService`, `RunService`             | Plan gate before runs; intake-only template before a plan exists                                            |
| Shared policy snapshot            | Writer and reviewer steps share one policy bundle hash and brain watermark                                                         | work/reviews — manifests                               | `PolicyService` compile hash                                                                                |
| Keyless interactive lane          | Interactive and language-only steps never read an LLM API key                                                                      | platform — `AgentGatewayService`                       | Environment scan, Cursor-only gateway                                                                       |
| Slack destination binding         | Slack post approval binds both payload and destination                                                                             | platform — `OutboxService`                             | Outbox approve-then-send sequence                                                                           |
| Proposal-only background jobs     | Background jobs never change canonical unit prose                                                                                  | learning — `DreamService`                              | Dream cycle emits proposals only; toggles                                                                   |
| Claims verified at SHA            | Claims about code behaviour are verified at a recorded commit SHA                                                                  | knowledge — `ClaimService`                             | Claim checks                                                                                                |
| Sandboxed agent HTML              | Agent-authored HTML renders only in a sandboxed frame                                                                              | knowledge/web — explainers                             | `SandboxedFrame`; free-form HTML toggle off by default                                                      |
| Read-only SQL                     | SQL runs only on allowlisted targets through a read-only role                                                                      | platform — `SqlService`, `ambrosio_sql_ro`             | Validator and role grants                                                                                   |
| Current dossier before plan       | A plan is approved only against the current dossier with no open blocking questions                                                | work — `OrchestratorService`, plan validator           | Plan goes stale when the ticket or dossier changes                                                          |
| Read-only intake                  | Intake uses only allowlisted read tools, and every fact cites its source                                                           | work — `IntakeService`, hooks                          | Tool allowlist, dossier schema                                                                              |
| Immutable agent packages          | No automated process writes into agent package directories                                                                         | blueprints — `AgentPackageService`, bags               | Filesystem guards; versioned publish                                                                        |
| Capped imported agents            | Imported agent permissions are capped by local policy, and their scripts stay off until the version is trusted                     | blueprints — trust and trial toggles                   | Permission diff on import                                                                                   |
| Required agents considered        | Every required agent appears in the plan or has a recorded waiver                                                                  | work — plan validator / discovery                      | `consideredAgents` / `waivers`                                                                              |
| Comment-only colleague review     | Colleague PR reviews post COMMENT events only, need an approval bound to the head SHA, and never load the PR's agent configuration | reviews — `ColleagueReviewService`                     | Isolated checkout                                                                                           |
| No colleague profiling            | Learning from colleague code uses merged PRs only and never scores or profiles authors                                             | learning/reviews — bag learning toggles                | Schema without author scoring                                                                               |

## Architecture decisions

Each record under `docs/adr/` states the problem, the options considered and the consequences.

| ADR                                                                   | Decision                                           |
| --------------------------------------------------------------------- | -------------------------------------------------- |
| [0001](adr/0001-typescript-modular-monolith.md)                       | TypeScript modular monolith                        |
| [0002](adr/0002-postgresql-and-flyway.md)                             | PostgreSQL and Flyway                              |
| [0003](adr/0003-db-canonical-knowledge-with-git-mirror.md)            | Database-canonical knowledge with git mirror       |
| [0004](adr/0004-cursor-cli-first-runner.md)                           | Cursor CLI-first runner                            |
| [0005](adr/0005-approval-tokens-bound-to-payload-hash.md)             | Approval tokens bound to payload hash              |
| [0006](adr/0006-layered-packs-with-locked-keys.md)                    | Layered packs with locked keys                     |
| [0007](adr/0007-ui-radix-primitives-with-original-css.md)             | Radix primitives with original CSS                 |
| [0008](adr/0008-typebox-published-language.md)                        | TypeBox as the published language                  |
| [0009](adr/0009-postgres-job-queue.md)                                | PostgreSQL job queue                               |
| [0010](adr/0010-interactive-cursor-only-background-model-profiles.md) | Interactive Cursor-only; background model profiles |
| [0011](adr/0011-agent-packages-and-knowledge-bags.md)                 | Agent packages and knowledge bags                  |
| [0012](adr/0012-colleague-reviews-comment-only.md)                    | Colleague reviews comment-only                     |
| [0013](adr/0013-three-repository-split.md)                            | Three-repository split                             |
| [0014](adr/0014-background-model-profiles.md)                         | Background model profiles                          |
| [0015](adr/0015-workspace-databases-and-database-roles.md)            | Workspace databases and database roles             |
| [0016](adr/0016-changesets-and-pinned-visibility.md)                  | Changesets and pinned visibility                   |
| [0017](adr/0017-regression-gate-and-evaluation-store.md)              | Regression gate and evaluation store               |
| [0018](adr/0018-run-cage-and-harness-credentials.md)                  | Run cage and harness credentials                   |
| [0019](adr/0019-routing-envelopes-and-federation.md)                  | Routing envelopes and federation                   |
| [0020](adr/0020-bag-learning-and-bag-accept.md)                       | Bag learning and bag accept                        |
| [0021](adr/0021-workspace-scoped-api-v2.md)                           | Workspace-scoped API v2                            |

## Related documents

- [Threat model](threat-model.md) — STRIDE mitigations
- [Glossary](glossary.md) — terms used across the system
- [SECURITY.md](../SECURITY.md) — operator-facing summary
