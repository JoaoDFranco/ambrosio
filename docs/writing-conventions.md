# Writing conventions

Ambrosio is an open-source, configurable tool. Packs, agents and configuration are exported,
imported and shared between installations. Every tracked file must make sense to a reader who
has only this repository, or only the pack they imported.

## The rule

Comments, docs, test titles, YAML and JSON config, and skills never cite:

- ticket or work-item ids;
- planning documents, specifications or their section numbers (for example a section sign, or
  a parenthesized list of section numbers);
- invariant, rule or acceptance-criterion codes;
- appendix names or contract numbering.

State the constraint itself in plain words. Delete text that only recorded where something came
from. Traceability belongs in commit messages, pull request descriptions and review records,
not in the code.

`pnpm check:references` enforces this on every tracked file.

## Comments

- Write a comment only for a constraint the code cannot show: a safety property, a protocol
  requirement, a non-obvious default, or a reason something must not change.
- Describe the constraint, not its origin. Prefer
  `// Approval tokens bind to the exact payload hash and are consumed once.` over a list of
  rule codes.
- Module header comments state the module's purpose in one to three lines.
- Do not narrate the next line, the history of a change, or which pull request added it.

## Defaults

When a value has no external mandate, mark it so readers know it is a choice they may tune:

```ts
// Default chosen: 50 rows keeps list responses under one screen.
export const DEFAULT_PAGE_SIZE = 50;
```

```yaml
maxTurns: 40 # Default chosen: enough for a full review round within the timeout
```

If there is no rationale worth stating, omit the marker rather than writing an empty one.

## Tests

- Test titles describe the behaviour: `every external-write toggle defaults to off`, not a code
  followed by a paraphrase.
- Test-local constants are named for what they hold (`TOGGLE_DEFAULTS`), not for the document
  section they were copied from.

## Docs

- Architecture docs, ADRs, runbooks and the threat model explain decisions in their own words.
  When a decision depends on a requirement, state the requirement inline as rationale.
- Name parts of the system by role or artifact (the verifier, `findings.json`, the approval
  gate), never by the plan item that introduced them.
- Avoid time-sensitive statements ("will be added later"). Describe current behaviour; track
  open work in the issue tracker.

## Organisation-specific content

Core code, packs and docs contain no organisation-specific identifiers such as hostnames,
project keys, people or channel names. Those belong in organisation packs.
`pnpm check:identifiers` enforces this.

## Skills

Skills follow these conventions plus [skill-authoring.md](skill-authoring.md).
