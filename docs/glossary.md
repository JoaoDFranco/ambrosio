# Glossary

Terms used across Ambrosio's code, console, and docs. Service and type names match the code.

| Term             | Meaning                                                                                                                                                   |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent Gateway    | Service that runs every console chat and language-only step as a Cursor agent turn; the interactive path never uses LLM API keys (`AgentGatewayService`). |
| Blueprint        | A versioned definition of an agent role: instructions, skills, rubrics, model class, lane, tools, I/O contracts, and evaluations.                         |
| Brain            | Ambrosio's knowledge base: sources, knowledge units, revisions, evidence, relations, and proposals.                                                       |
| Colleague review | Review of a pull request the operator did not author: isolated checkout, comment-only posting, no loading of the PR's agent configuration.                |
| Context pack     | Files and text given to an agent step; its manifest lists every item and why it was included (`ContextCompilerService`).                                  |
| DOK              | Depth of knowledge: DOK1 facts, DOK2 summaries, DOK3 insights, DOK4 spiky points of view.                                                                 |
| Dream Cycle      | Overnight consolidation job that proposes metadata and learning signals without changing canonical unit prose.                                            |
| Flavour          | Configuration package defining a type of ticket, document, or knowledge unit.                                                                             |
| Gate             | A human approval point agents cannot pass alone (intake confirm, plan approve, open PR, post review, and similar).                                        |
| Half-life        | How quickly a unit is expected to go stale, driving re-verification scheduling.                                                                           |
| Intake dossier   | Structured output of mandatory intake: confirmed or reconstructed spec, sourced facts, conflicts, gaps, and assumptions.                                  |
| Knowledge bag    | Per-agent, layered references (public, team, personal) retrieved into runs; learning loops may update bag metadata under governance.                      |
| Knowledge unit   | An atomic, typed, sourced, versioned piece of knowledge.                                                                                                  |
| Lens             | A reviewer focused on one review dimension from the rubric set.                                                                                           |
| Orchestrator     | First agent of every implementation workflow: runs intake research, asks blocking questions, then proposes an orchestration plan.                         |
| Overlay          | Layer that customizes a core blueprint or flavour for org, team, repository, or person.                                                                   |
| Pack             | Versioned bundle of configuration: flavours, blueprints, rubrics, workflows, policies, and profiles.                                                      |
| Policy bundle    | Compiled, versioned rules from BrainLifts and pack policies; writer and reviewer steps share one bundle hash.                                             |
| Profile          | Team or work profile from layered packs: repositories, flavours, policies, and placement defaults.                                                        |
| Proposal         | Machine- or human-suggested change awaiting human decision.                                                                                               |
| PR graph         | Derived graph of pull requests, branches, and dependency edges used for queue and review context.                                                         |
| Round cap        | Maximum review fixer rounds before reconsidering the approach (`review.roundCap` setting).                                                                |
| Roster card      | Discovery card summarizing an installed agent for the Orchestrator: capabilities, cost hints, evaluations, bag summary.                                   |
| Trial agent      | Imported agent that runs only when explicitly named or in shadow mode until trusted.                                                                      |
| Verifier         | Agent that checks a candidate finding against the code before a human sees it.                                                                            |
