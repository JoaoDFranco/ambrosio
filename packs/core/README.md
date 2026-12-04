# Core configuration pack

The core pack ships generic, organization-neutral defaults: model classes, work kinds, workflows, and locked safety policies. Every workspace layers org, team profile, personal, and run overrides on top.

## Layer order and merge rules

Resolution order (lowest to highest precedence):

1. **Core** (this pack)
2. **Org** private overlay
3. **Team profile**
4. **Personal**
5. **Run-level** overrides

Merge rules:

- **Maps** deep-merge; higher layers override keys.
- **Lists** merge by stable `key` fields.
- **Scalars** override completely.

The explain-configuration view shows which layer set each effective value and which values it overrode.

## Locked keys

These keys are listed in `pack.yaml` `spec.locked` and cannot be weakened by lower layers:

| Key                                       | Why it is locked                                                         |
| ----------------------------------------- | ------------------------------------------------------------------------ |
| `policies.externalWrites.requireApproval` | External writes always need an approval token bound to the payload hash. |
| `policies.classification.blockRestricted` | Restricted content must never be stored, prompted, or exported.          |
| `policies.gates.preventRemoval`           | Mandatory workflow gates cannot be removed by plan or overlay.           |
| `intake.enabled`                          | Implementation work always runs intake first.                            |
| `admission.dualHorizonGate`               | Entries promoted into shared brains always pass the dual-horizon gate.   |
| `admission.ephemeralMode`                 | Rejected candidates never reach any brain.                               |
| `attention.ste100Contract`                | Attention messages keep the controlled-English contract.                 |
| `brain.allenAlgebra`                      | Temporal relations between units keep interval-algebra reasoning.        |
| `ingest.contextHeaders`                   | Every ingested chunk keeps its source context header.                    |
| `ingest.dlqReplay`                        | Failed ingestion items stay replayable in the dead-letter queue.         |
| `models.local.airgapSidecars`             | Local sidecars never gain network access in an air-gapped workspace.     |
| `projects.multiTeamRouting`               | Project knowledge stays personal until a team brain is bound.            |
| `security.skillSpectorGate`               | Skill packages always pass the safety scan before activation.            |

Settings can be locked the same way: an org pack lists a setting key such as `harness.allowed` or `gate.qualityMode` in `spec.locked`, and lower layers can no longer change it. `harness.allowed` replaces the former interactive-lane lock, so an organisation that wants interactive turns on one harness locks `harness.allowed` to that harness instead of relying on a core-wide switch.

## Extending the core

Org and team packs add flavours, rubrics, agents, hooks, templates, repository rules, and BrainLift-backed policy bundles. They reference core workflows and work kinds by key rather than copying them.

The `policies/bundles/` files here are **examples** only. Production deployments compile bundles from org-specific BrainLifts and conventions.

## Contents shipped in this manifest

The core manifest lists `models.yaml`, `work-kinds.yaml`, the `policies/` tree, and `workflows/`. Flavours, unit flavours, rubrics, agents, hooks, and templates are added by later pack tickets and appended to `pack.yaml` when they land.
