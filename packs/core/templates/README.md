# Core prompt templates

Ambrosio renders these files with a logic-less placeholder syntax. The renderer substitutes
each `{{name}}` with a string value and inserts the result verbatim into agent prompts and
published text.

## Syntax

- **Placeholders** match `{{name}}` where `name` is `[a-zA-Z][a-zA-Z0-9_]*`.
- **Substitution only.** There are no sections, partials, conditionals, loops, or HTML escaping.
  Values are inserted exactly as provided.
- **Errors, not blanks.** If a placeholder appears in a template but has no value, or if the
  renderer is asked to fill an unknown placeholder, rendering fails. Empty strings are never
  substituted silently.

## Untrusted content

The `untrusted-content.md` wrapper is filled only through `wrapUntrusted`. Never paste raw
untrusted text into another template placeholder. The renderer supplies `nonce` as
`sha256Hex(content)` so the wrapped body cannot forge the closing delimiter.

## Review disclosure footer

`review-comment-footer.md` is appended to colleague review comments only when
`review.others.disclosure` is enabled for the profile.

## Pull request body fallback

`pr-body.md` is used only when the target repository has no pull request body template of its
own. The repository template always wins when present.

## Placeholder contract

| Template               | Placeholder           | Meaning                                                              | Source                                                 |
| ---------------------- | --------------------- | -------------------------------------------------------------------- | ------------------------------------------------------ |
| `run-step-prompt.md`   | `roleInstructions`    | Role text and permissions for this agent step                        | Step blueprint and agent package                       |
| `run-step-prompt.md`   | `stepId`              | Stable step identifier for the run                                   | Orchestration plan                                     |
| `run-step-prompt.md`   | `task`                | Confirmed spec, owner answers, and accepted assumptions for the step | Confirmed intake dossier and step binding              |
| `run-step-prompt.md`   | `dossier`             | Dossier facts and excerpts selected for this step                    | Context compiler from intake dossier                   |
| `run-step-prompt.md`   | `earlierArtifacts`    | Prior phase artifacts by path (for example `research.md`, `plan.md`) | Run workspace artifacts                                |
| `run-step-prompt.md`   | `knowledgeUnits`      | Selected brain units with revision pins                              | Context manifest                                       |
| `run-step-prompt.md`   | `policyBundle`        | Policy bundle text and rubrics for the step                          | Context compiler from pinned policy bundle             |
| `run-step-prompt.md`   | `skills`              | Compiled skill bodies for this step                                  | Context compiler from agent packages                   |
| `run-step-prompt.md`   | `codeExamples`        | Code examples included in the pack                                   | Context compiler                                       |
| `run-step-prompt.md`   | `references`          | Advisory bag references keyed for citation                           | Context manifest reference bag                         |
| `run-step-prompt.md`   | `untrusted`           | Delimited untrusted blocks for this step                             | `wrapUntrusted` over ticket, diff, and comment sources |
| `run-step-prompt.md`   | `outputContracts`     | Required output file names and schema ids for the step               | Step blueprint                                         |
| `intake-prompt.md`     | `depth`               | Computed intake depth (baseline, standard, or deep)                  | Intake depth rules from work item snapshot             |
| `intake-prompt.md`     | `budgetMinutes`       | Time budget for this intake run                                      | Intake settings for the depth                          |
| `intake-prompt.md`     | `intakeAllowlist`     | Human-readable list of the only callable intake tools                | Resolved intake allowlist for the profile              |
| `untrusted-content.md` | `kind`                | Untrusted block kind (for example ticket, diff, comment)             | Caller of `wrapUntrusted`                              |
| `untrusted-content.md` | `source`              | Stable source locator for the block                                  | Caller of `wrapUntrusted`                              |
| `untrusted-content.md` | `nonce`               | Closing-marker guard derived from content hash                       | Renderer (`sha256Hex(content)`)                        |
| `untrusted-content.md` | `content`             | Raw untrusted body                                                   | Caller of `wrapUntrusted`                              |
| `pr-body.md`           | `ticketKey`           | Work item key for the title                                          | Work item                                              |
| `pr-body.md`           | `briefDescription`    | Short title description                                              | Run artifacts and confirmed spec                       |
| `pr-body.md`           | `agentSummary`        | Agent Summary body text                                              | `changes.md` and `test-report.md`                      |
| `pr-body.md`           | `dependencyMarkers`   | `Depends-On` and `Deploy-After` lines for the pull request graph     | Orchestration pull request graph                       |
| `retro-prompt.md`      | `ticketSpec`          | Ticket specification as confirmed for the work item                  | Work item and intake confirmation                      |
| `retro-prompt.md`      | `planAndDeviations`   | Plan text and recorded deviations during the run                     | Run plan artifacts                                     |
| `retro-prompt.md`      | `runLogs`             | Step and tool log excerpts for the work item                         | Run telemetry                                          |
| `retro-prompt.md`      | `notes`               | Owner and agent notes captured during the run                        | Run notes store                                        |
| `retro-prompt.md`      | `findingsAndVerdicts` | Review findings and verdicts bound to head commits                   | Review bundles                                         |
| `retro-prompt.md`      | `roundCount`          | Review and fix round counts                                          | Run and review metadata                                |
| `retro-prompt.md`      | `ciFailures`          | Failing checks and log excerpts                                      | Pull request intelligence sync                         |
| `retro-prompt.md`      | `contextManifests`    | Context manifests for major steps                                    | Context compiler records                               |

`chat-scratch-AGENTS.md` and `review-comment-footer.md` define fixed text with no placeholders.
