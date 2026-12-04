# Title

Use this pattern unless the repository template overrides it:

`[{{ticketKey}}] {{briefDescription}}`

## Agent Summary

Answer these in prose sized to the change risk:

- What changed and why.
- How it was validated.
- Why the author is confident.
- Risks and limitations.

{{agentSummary}}

## Dependency markers

When the orchestration graph requires edges, include one line per edge:

{{dependencyMarkers}}

Example shapes (replace with real repository coordinates):

- `Depends-On: <owner>/<repo>#<number>`
- `Deploy-After: <owner>/<repo>#<number>`
