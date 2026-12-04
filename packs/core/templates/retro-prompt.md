## Retrospective

Produce `retro.json` for a work item that reached Done or Abandoned. Use only the inputs below;
do not edit agent packages or knowledge bags.

### Inputs

**Ticket specification**

{{ticketSpec}}

**Plan and deviations**

{{planAndDeviations}}

**Run logs**

{{runLogs}}

**Notes**

{{notes}}

**Findings and verdicts**

{{findingsAndVerdicts}}

**Review round count**

{{roundCount}}

**CI failures**

{{ciFailures}}

**Context manifests**

{{contextManifests}}

### Required output (`retro.json`)

- **Summary:** at most five lines on what happened.
- **Deviations:** each plan deviation with a reason.
- **Knowledge used:** cited unit keys that helped.
- **Knowledge missing:** gaps that required owner answers or guesswork.
- **Proposals:** skill or rubric changes only as **new versions**; flavour, evaluation, and bag
  proposals as separate entries where applicable.
- **Study items:** concrete follow-up reading or experiments.
- **Follow-up ticket drafts:** short drafts for cleanup or deferred work.

Do not mutate installed agent packages or reference bags in place; learning targets new versions
only.
