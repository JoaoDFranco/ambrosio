# Screen map

Maps every console route to purpose, data, actions, streams, chat skills (each chat is backed by a Cursor skill), approval-gated writes, UI states, and Playwright `data-testid` prefixes. The shell follows the Odysseus-inspired layout: navigation, a main work area, and a context and chat panel.

## Global shell

| Piece            | Role                                                                            |
| ---------------- | ------------------------------------------------------------------------------- |
| `AppShell`       | Root layout: rail, sidebar, pane, status, chat slot                             |
| `IconRail`       | Primary area icons (Today, Tickets, Queue, PRs, Brain, Settings, …)             |
| `Sidebar`        | Context nav and filters for the active area                                     |
| `Pane`           | Scrollable main content                                                         |
| `StatusBar`      | Workspace, connectivity, **review-capacity** meter (`runs.reviewCapacityLimit`) |
| `ChatPanel`      | Global Cursor skill chat (skill per route)                                      |
| `FloatingWindow` | Optional detached diff/graph/notes                                              |
| Command palette  | **cmdk** surface: every static route (no `:params`) + page-registered actions   |

**Streams (shell):** optional subscription to `GET /api/v2/ws/{workspace}/events` (SSE) for cross-cutting toasts and capacity updates; feature routes add their own SSE endpoints below.

**Cross-cutting UI rules**

- Agent-produced HTML (free-form explainers) renders only inside `SandboxedFrame`, never in the main document.
- Every AI artifact shows `ReferenceChips` (units, sources, code pointers).
- Live streams use `aria-live="polite"` (or `assertive` for errors) regions.
- **Never approve or merge:** no screen offers GitHub **approve**, **request-changes**, or **merge** on a PR.

## Default shortcuts (rebindable via `lib/shortcuts.ts`)

| Chord      | Action                                                                          |
| ---------- | ------------------------------------------------------------------------------- |
| Ctrl/Cmd+K | Open command palette                                                            |
| Esc        | Cancel in-flight chat turn, or close topmost dialog / palette / floating window |
| Ctrl/Cmd+, | Navigate to `/settings`                                                         |

Conflict detection runs before bindings are saved.

## Approval-gated writes

Every `ApprovalAction` in the approval action vocabulary that has a UI entry point goes through **`ConfirmWriteDialog`**: human-readable **destination** (and **headSha** when bound), **exact payload** (canonical pretty JSON), **payloadHash**, then `POST /api/v2/ws/{workspace}/approvals` and the write route with `approvalId`. The token binds the exact payload hash, plus the destination for Slack posts and the head SHA for colleague reviews. No blind retry after `approval_used` or `stale`.

| ApprovalAction            | UI entry (route / control)                                                         |
| ------------------------- | ---------------------------------------------------------------------------------- |
| `ticket.issue.create`     | `/tickets` — Publish (with create payload)                                         |
| `ticket.issue.update`     | `/tickets` — Publish (board/sprint placement); Propose description write-back      |
| `ticket.comment.create`   | `/intake/:id` — send intake question to issue                                      |
| `github.pr.create`        | `/runs/:id` — `pr_open` gate decision                                              |
| `github.review.own`       | `/prs/:id/review` — Post to GitHub (own agent PR review)                           |
| `github.review.colleague` | `/colleague-reviews/:id` — Post review or follow-up reply (**COMMENT** event only) |
| `github.comment.blockers` | `/pr-graph` — Post blocker comment on blocked node                                 |
| `slack.post`              | `/outbox` — Approve draft; `/intake/:id` — external question via outbox path       |
| `catalogue.propose`       | `/agents` — Propose to team catalogue                                              |
| `files.write_outside`     | `/ecosystem` — Restore from archive                                                |
| `ecosystem.apply`         | `/ecosystem` — Apply purge                                                         |
| `export.confidential`     | `/exports` — Export with confidential flag                                         |
| `sql.execute`             | `/sql` — Execute validated query                                                   |
| `intake.confirm`          | `/intake/:id` — Confirm spec                                                       |
| `plan.approve`            | `/plans/:id` — Approve orchestration plan                                          |
| `agent.trust`             | `/agents` — Trust agent version; `/settings` — Trust pack scripts (same action)    |

Gate types `external_write` on `/runs/:id` use the gate’s stored action (often `github.pr.create` or another write) with the same dialog.

---

## Routes (31)

### `/` — Today

| Field                   | Detail                                                                                                      |
| ----------------------- | ----------------------------------------------------------------------------------------------------------- |
| Purpose                 | Operational dashboard: active runs, gates, review load, proposals, digest                                   |
| Data                    | Runs, PRs awaiting review, proposals, settings (`runs.reviewCapacityLimit`), overnight digest               |
| Primary actions         | Open run, gate, PR, proposal, or digest item (navigation only)                                              |
| Streams                 | —                                                                                                           |
| Chat skill              | —                                                                                                           |
| Approvals               | —                                                                                                           |
| Loading / empty / error | Skeleton; `EmptyState` per section; section-scoped `role=alert` + Retry                                     |
| `data-testid`           | `today-page`, `today-runs`, `today-gates`, `today-prs`, `today-proposals`, `today-capacity`, `today-digest` |

### `/tickets` — Ticket Studio

| Field                   | Detail                                                                                                                     |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Purpose                 | Drafts, interview, validation, preview, publish and placement                                                              |
| Data                    | `GET/POST /api/v2/ws/{workspace}/ticket-drafts`, flavours, interview SSE, validate, preview, Jira boards/sprints           |
| Primary actions         | New draft, interview answers, validate, publish, export Markdown/ADF when writes off                                       |
| Streams                 | `POST /api/v2/ws/{workspace}/ticket-drafts/{id}/interview` (SSE)                                                           |
| Chat skill              | `ticket-writer`                                                                                                            |
| Approvals               | `ticket.issue.create`, `ticket.issue.update` via `ConfirmWriteDialog`                                                      |
| Loading / empty / error | `tickets-empty`, `tickets-error`; row skeletons                                                                            |
| `data-testid`           | `tickets-page`, `draft-list`, `draft-row-<id>`, `flavour-picker`, `interview-panel`, `validation-report`, `publish-button` |

### `/import` — Work import

| Field                   | Detail                                                                     |
| ----------------------- | -------------------------------------------------------------------------- |
| Purpose                 | Import existing tracker tickets by key, URL, JQL, or epic                  |
| Data                    | Import modes, readiness, origin badges                                     |
| Primary actions         | Submit import (`POST /api/v2/ws/{workspace}/work-items/import`)            |
| Streams                 | —                                                                          |
| Chat skill              | —                                                                          |
| Approvals               | — (creates local work items only)                                          |
| Loading / empty / error | `import-page` states                                                       |
| `data-testid`           | `import-page`, `import-mode-<mode>`, `import-input`, `import-result-<key>` |

### `/queue` — Work queue

| Field                   | Detail                                                    |
| ----------------------- | --------------------------------------------------------- |
| Purpose                 | Kanban of work items by lifecycle state                   |
| Data                    | `GET /api/v2/ws/{workspace}/work-items` grouped by column |
| Primary actions         | Open item, start implement (navigate to intake/plan/run)  |
| Streams                 | —                                                         |
| Chat skill              | —                                                         |
| Approvals               | —                                                         |
| Loading / empty / error | Per-column empty; page error alert                        |
| `data-testid`           | `queue-page`, `queue-column-<state>`, `work-card-<id>`    |

### `/intake/:id` — Intake

| Field                   | Detail                                                                           |
| ----------------------- | -------------------------------------------------------------------------------- |
| Purpose                 | Dossier, sources, questions, spec confirmation                                   |
| Data                    | `GET /api/v2/ws/{workspace}/intake/{id}`, dossier facts/conflicts/gaps           |
| Primary actions         | Answer questions, add source, send external question, confirm spec               |
| Streams                 | `GET /api/v2/ws/{workspace}/intake/{id}/events` (SSE)                            |
| Chat skill              | `orchestrator` (intake mode)                                                     |
| Approvals               | `intake.confirm`; `ticket.comment.create` or `slack.post` for external questions |
| Loading / empty / error | Gathering empty; stale banner; stream reconnect                                  |
| `data-testid`           | `intake-page`, `dossier-view`, `questions-panel`, `confirm-spec-button`          |

### `/plans/:id` — Plan review

| Field                   | Detail                                                         |
| ----------------------- | -------------------------------------------------------------- |
| Purpose                 | Orchestration graph, costs, PR chain, approve or amend         |
| Data                    | `GET /api/v2/ws/{workspace}/plans/{id}`, agent requests, graph |
| Primary actions         | Amend (`PATCH`), approve, reject (local status)                |
| Streams                 | —                                                              |
| Chat skill              | `orchestrator` (re-plan)                                       |
| Approvals               | `plan.approve`                                                 |
| Loading / empty / error | Stale plan banner; blocking-question disable                   |
| `data-testid`           | `plan-page`, `plan-graph`, `plan-approve`, `plan-stale-banner` |

### `/runs/:id` — Work console

| Field                   | Detail                                                                        |
| ----------------------- | ----------------------------------------------------------------------------- |
| Purpose                 | Live run timeline, gates, artifacts, notes                                    |
| Data                    | `GET /api/v2/ws/{workspace}/runs/{id}`, steps, gates, costs                   |
| Primary actions         | Gate decision, add note, cancel run                                           |
| Streams                 | `GET /api/v2/ws/{workspace}/runs/{id}/events` (SSE)                           |
| Chat skill              | Run queued instruction (worktree)                                             |
| Approvals               | `github.pr.create` and gate `external_write` actions via `ConfirmWriteDialog` |
| Loading / empty / error | `stream-reconnecting` aria-live                                               |
| `data-testid`           | `run-page`, `run-timeline`, `gate-card-<id>`, `run-cancel`                    |

### `/prs` — PR inbox

| Field                   | Detail                                                                                |
| ----------------------- | ------------------------------------------------------------------------------------- |
| Purpose                 | Cross-repo PR lists and colleague-review entry                                        |
| Data                    | `GET /api/v2/ws/{workspace}/prs` (tabbed views)                                       |
| Primary actions         | Open cockpit, start colleague review (`POST /api/v2/ws/{workspace}/external-reviews`) |
| Streams                 | —                                                                                     |
| Chat skill              | —                                                                                     |
| Approvals               | —                                                                                     |
| Loading / empty / error | Tab empty states                                                                      |
| `data-testid`           | `prs-page` (inbox tabs)                                                               |

### `/prs/:id/review` — Review cockpit

| Field                   | Detail                                                                   |
| ----------------------- | ------------------------------------------------------------------------ |
| Purpose                 | Diff, findings, acceptance-criteria matrix, walkthrough, post own review |
| Data                    | PR, review, findings, walkthrough markdown                               |
| Primary actions         | Verdicts, instructions, post review                                      |
| Streams                 | —                                                                        |
| Chat skill              | `review-explain`                                                         |
| Approvals               | `github.review.own` — **no** approve/request-changes/merge               |
| Loading / empty / error | Stale findings when head moves                                           |
| `data-testid`           | `review-cockpit`, findings list, acceptance-criteria matrix test ids     |

### `/pr-graph` — PR graph

| Field                   | Detail                                                     |
| ----------------------- | ---------------------------------------------------------- |
| Purpose                 | Chain view, blocking reasons, CI/review state              |
| Data                    | `GET /api/v2/ws/{workspace}/pr-graph`, dependencies        |
| Primary actions         | Add/remove dependency edges, post blocker comment          |
| Streams                 | —                                                          |
| Chat skill              | —                                                          |
| Approvals               | `github.comment.blockers`                                  |
| Loading / empty / error | Cycle validation message                                   |
| `data-testid`           | `pr-graph-page`, `pr-node-<repo>-<number>`, `link-pr-form` |

### `/colleague-reviews/:id` — Colleague review

| Field                   | Detail                                                                 |
| ----------------------- | ---------------------------------------------------------------------- |
| Purpose                 | Triage findings, preview COMMENT review, post or copy                  |
| Data                    | `GET /api/v2/ws/{workspace}/external-reviews/{id}`, drafts, follow-ups |
| Primary actions         | Triage, draft, post, copy                                              |
| Streams                 | —                                                                      |
| Chat skill              | —                                                                      |
| Approvals               | `github.review.colleague` (**COMMENT** only, headSha-bound)            |
| Loading / empty / error | Head-moved notice; budget exceeded                                     |
| `data-testid`           | `colleague-review-page`, `post-colleague-review`, `comment-preview`    |

### `/brain` — Brain search

| Field                   | Detail                                            |
| ----------------------- | ------------------------------------------------- |
| Purpose                 | Search and filter knowledge units                 |
| Data                    | `GET /api/v2/ws/{workspace}/units`                |
| Primary actions         | Open unit, filters in URL                         |
| Streams                 | —                                                 |
| Chat skill              | `brain-ask`                                       |
| Approvals               | —                                                 |
| Loading / empty / error | No results empty                                  |
| `data-testid`           | `brain-page`, `brain-search`, `unit-result-<key>` |

### `/brain/units/:key` — Unit detail

| Field                   | Detail                                         |
| ----------------------- | ---------------------------------------------- |
| Purpose                 | Canonical statement, evidence, history, claims |
| Data                    | Unit, history, claims                          |
| Primary actions         | Navigate relations, open evidence              |
| Streams                 | —                                              |
| Chat skill              | `brain-ask`                                    |
| Approvals               | —                                              |
| Loading / empty / error | Missing evidence badge                         |
| `data-testid`           | `unit-page`, `unit-evidence`, `unit-history`   |

### `/brain/proposals` — Proposals inbox

| Field                   | Detail                                                                                                      |
| ----------------------- | ----------------------------------------------------------------------------------------------------------- |
| Purpose                 | Review machine/human proposals with diffs                                                                   |
| Data                    | `GET /api/v2/ws/{workspace}/proposals`                                                                      |
| Primary actions         | Accept/reject (`POST /api/v2/ws/{workspace}/proposals/{id}/decision`) — internal DB, not an approval action |
| Streams                 | —                                                                                                           |
| Chat skill              | —                                                                                                           |
| Approvals               | —                                                                                                           |
| Loading / empty / error | Empty inbox                                                                                                 |
| `data-testid`           | `proposals-page`, `proposal-<id>`, `proposal-diff-<id>`                                                     |

### `/ingest` — Ingest

| Field                   | Detail                                                   |
| ----------------------- | -------------------------------------------------------- |
| Purpose                 | Form, upload, paste → proposals                          |
| Data                    | Multipart ingest, proposal list                          |
| Primary actions         | Submit ingest, review proposals                          |
| Streams                 | —                                                        |
| Chat skill              | —                                                        |
| Approvals               | —                                                        |
| Loading / empty / error | Tab empties                                              |
| `data-testid`           | `ingest-page`, `ingest-tab-form`, `ingest-proposal-<id>` |

### `/book` — Book

| Field                   | Detail                                    |
| ----------------------- | ----------------------------------------- |
| Purpose                 | Shelves, outline, reading pages           |
| Data                    | Shelves, pages, outline PUT               |
| Primary actions         | Navigate TOC, edit outline (human actor)  |
| Streams                 | —                                         |
| Chat skill              | `brain-ask`                               |
| Approvals               | —                                         |
| Loading / empty / error | Empty shelf                               |
| `data-testid`           | `book-page`, `book-toc`, `book-page-body` |

### `/explainers/:id` — Explainer

| Field                   | Detail                                                                  |
| ----------------------- | ----------------------------------------------------------------------- |
| Purpose                 | Typed explainer blocks, optional free-form HTML export                  |
| Data                    | `GET /api/v2/ws/{workspace}/explainers/{id}`                            |
| Primary actions         | Reveal checks, export HTML, promote (internal proposal)                 |
| Streams                 | —                                                                       |
| Chat skill              | —                                                                       |
| Approvals               | —                                                                       |
| Loading / empty / error | Free-form in `SandboxedFrame` only                                      |
| `data-testid`           | `explainer-page`, `explainer-block-<index>`, `explainer-freeform-frame` |

### `/blueprints` — Blueprint registry

| Field                   | Detail                                       |
| ----------------------- | -------------------------------------------- |
| Purpose                 | Blueprint keys, versions, compile/eval entry |
| Data                    | `GET /api/v2/ws/{workspace}/blueprints`      |
| Primary actions         | Open effective view, run eval (when enabled) |
| Streams                 | —                                            |
| Chat skill              | —                                            |
| Approvals               | —                                            |
| Loading / empty / error | Empty registry                               |
| `data-testid`           | `blueprints-page`                            |

### `/agents` — Agents

| Field                   | Detail                                     |
| ----------------------- | ------------------------------------------ |
| Purpose                 | Installed agents, catalogues, roster cards |
| Data                    | Agents, catalogues, import                 |
| Primary actions         | Import, trust, propose, pin                |
| Streams                 | —                                          |
| Chat skill              | —                                          |
| Approvals               | `agent.trust`, `catalogue.propose`         |
| Loading / empty / error | Trial badges                               |
| `data-testid`           | `agents-page`, `agent-detail`              |

### `/agents/:key/bag` — Knowledge bag

| Field                   | Detail                                        |
| ----------------------- | --------------------------------------------- |
| Purpose                 | References per layer/status                   |
| Data                    | `GET /api/v2/ws/{workspace}/agents/{key}/bag` |
| Primary actions         | Add reference, decision on reference          |
| Streams                 | —                                             |
| Chat skill              | —                                             |
| Approvals               | — (bag writes are internal)                   |
| Loading / empty / error | Stale markers                                 |
| `data-testid`           | `bag-page`                                    |

### `/learning` — Learning

| Field                   | Detail                                            |
| ----------------------- | ------------------------------------------------- |
| Purpose                 | Retrospectives, gaps, study plan, topics, metrics |
| Data                    | Retrospectives, study items, topics, metrics      |
| Primary actions         | Retrospective decisions, card review navigation   |
| Streams                 | —                                                 |
| Chat skill              | —                                                 |
| Approvals               | —                                                 |
| Loading / empty / error | Tab empties                                       |
| `data-testid`           | `learning-page`                                   |

### `/digests` — Digests

| Field                   | Detail                                     |
| ----------------------- | ------------------------------------------ |
| Purpose                 | Overnight, daily, weekly digests           |
| Data                    | `GET /api/v2/ws/{workspace}/digests?kind=` |
| Primary actions         | Switch kind (URL mirrored)                 |
| Streams                 | —                                          |
| Chat skill              | —                                          |
| Approvals               | —                                          |
| Loading / empty / error | ReferenceChips on every statement          |
| `data-testid`           | `digests-page`                             |

### `/dream` — Dream cycle

| Field                   | Detail                                                             |
| ----------------------- | ------------------------------------------------------------------ |
| Purpose                 | Nightly integration runs and phase status                          |
| Data                    | `GET/POST /api/v2/ws/{workspace}/dream-runs`                       |
| Primary actions         | Run now (background job)                                           |
| Streams                 | —                                                                  |
| Chat skill              | —                                                                  |
| Approvals               | — (proposals only; background jobs never change canonical content) |
| Loading / empty / error | In-progress disable                                                |
| `data-testid`           | `dream-page`                                                       |

### `/models` — Model profiles

| Field                   | Detail                                                |
| ----------------------- | ----------------------------------------------------- |
| Purpose                 | Background model profiles and bake-offs               |
| Data                    | `GET /api/v2/ws/{workspace}/models`, bake-off reports |
| Primary actions         | Run bake-off                                          |
| Streams                 | —                                                     |
| Chat skill              | —                                                     |
| Approvals               | —                                                     |
| Loading / empty / error | Cursor-only interactive lane callout                  |
| `data-testid`           | `models-page`, `model-job-<job>`                      |

### `/sql` — Analytics SQL

| Field                   | Detail                                                       |
| ----------------------- | ------------------------------------------------------------ |
| Purpose                 | Natural language → validated SQL                             |
| Data                    | `POST /api/v2/ws/{workspace}/sql/questions`, execute results |
| Primary actions         | Ask, execute when allowed                                    |
| Streams                 | —                                                            |
| Chat skill              | `sql-analyst`                                                |
| Approvals               | `sql.execute`                                                |
| Loading / empty / error | Validation failures listed                                   |
| `data-testid`           | `sql-page`, `sql-execute`, `sql-results`                     |

### `/outbox` — Slack outbox

| Field                   | Detail                                         |
| ----------------------- | ---------------------------------------------- |
| Purpose                 | Draft, scan, approve, send messages            |
| Data                    | `GET/POST /api/v2/ws/{workspace}/outbox`       |
| Primary actions         | Draft, approve, send                           |
| Streams                 | —                                              |
| Chat skill              | `slack-writer`                                 |
| Approvals               | `slack.post` (destination-bound)               |
| Loading / empty / error | Scan blocks approve                            |
| `data-testid`           | `outbox-page`, `outbox-approve`, `outbox-send` |

### `/ecosystem` — Ecosystem scan

| Field                   | Detail                                       |
| ----------------------- | -------------------------------------------- |
| Purpose                 | Step 0 manifest, decisions, purge, restore   |
| Data                    | Scans, decisions, drift                      |
| Primary actions         | Scan, decide, apply purge, restore           |
| Streams                 | —                                            |
| Chat skill              | —                                            |
| Approvals               | `ecosystem.apply`                            |
| Loading / empty / error | Never show secret values                     |
| `data-testid`           | `ecosystem-page`, `eco-apply`, `eco-restore` |

### `/profiles` — Team profiles

| Field                   | Detail                                         |
| ----------------------- | ---------------------------------------------- |
| Purpose                 | Profiles and layered explain                   |
| Data                    | `GET /api/v2/ws/{workspace}/profiles`, explain |
| Primary actions         | Explain configuration                          |
| Streams                 | —                                              |
| Chat skill              | —                                              |
| Approvals               | —                                              |
| Loading / empty / error | Lock badges                                    |
| `data-testid`           | `profiles-page`, `profile-explain-<key>`       |

### `/exports` — Imports / exports / backups

| Field                   | Detail                                  |
| ----------------------- | --------------------------------------- |
| Purpose                 | Classified export, import, backup       |
| Data                    | Exports, imports, backups lists         |
| Primary actions         | Export, import, backup                  |
| Streams                 | —                                       |
| Chat skill              | —                                       |
| Approvals               | `export.confidential` when flag enabled |
| Loading / empty / error | Redaction gate messaging                |
| `data-testid`           | `exports-page`, `export-form`           |

### `/settings` — Settings

| Field                   | Detail                                                         |
| ----------------------- | -------------------------------------------------------------- |
| Purpose                 | Workspaces, packs, connectors, toggles, settings               |
| Data                    | Workspaces, packs, toggles, settings                           |
| Primary actions         | Import pack, trust scripts, change non-locked toggles/settings |
| Streams                 | —                                                              |
| Chat skill              | —                                                              |
| Approvals               | `agent.trust` for pack script trust                            |
| Loading / empty / error | Locked toggles aria-disabled                                   |
| `data-testid`           | `settings-page`, `toggle-<key>`, `setting-<key>`               |

### `/health` — Health

| Field                   | Detail                              |
| ----------------------- | ----------------------------------- |
| Purpose                 | Local server and dependency checks  |
| Data                    | `GET /api/v2/ws/{workspace}/health` |
| Primary actions         | Refresh                             |
| Streams                 | —                                   |
| Chat skill              | —                                   |
| Approvals               | —                                   |
| Loading / empty / error | Degraded/down banner                |
| `data-testid`           | `health-page`, `health-*`           |
