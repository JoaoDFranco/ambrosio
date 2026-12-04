# Threat model

Ambrosio runs on a developer machine with sensitive engineering data. This document applies **STRIDE** per asset and surface. Each entry lists the mitigation, the safety properties it relies on (defined in [Safety properties](#safety-properties)), and the **residual risk**. Controls that depend on Cursor hook or SDK behaviour not yet verified against the real CLI and SDK are marked **unverified** and are not claimed as fully mitigated.

## Assets and trust boundaries

| Asset                        | Boundary                                                  |
| ---------------------------- | --------------------------------------------------------- |
| Local HTTP API (`127.0.0.1`) | Browser console, CLI, MCP client                          |
| Approval tokens              | Platform DB + operator UI                                 |
| Untrusted text               | Jira, tickets, docs, PRs, comments, imported packs/agents |
| Colleague PR checkout        | Isolated from operator worktrees                          |
| Exports / prompts            | Outbound to models and files                              |
| Secrets                      | OS keychain only                                          |

## Safety properties

The full set, with owners and enforcement points, is in [architecture.md](architecture.md#safety-properties). The properties this model relies on:

| Property                       | Guarantee                                                                                                                               |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| Approval binding               | Every external write needs an approval token bound to the exact action and payload hash, consumed once.                                 |
| Findings bound to head         | Review findings are bound to the head commit and policy version; a new commit makes them stale.                                         |
| Restricted content containment | Content classified restricted never enters a prompt or an export.                                                                       |
| Plan-bounded side effects      | Steps with side effects run only inside a plan the operator approved.                                                                   |
| Keyless interactive lane       | Interactive and language-only steps, and the agent gateway environment, never hold an LLM API key.                                      |
| Slack destination binding      | A Slack post approval binds both the payload and the destination channel.                                                               |
| Read-only SQL                  | Generated SQL runs only on allowlisted targets through the read-only `ambrosio_sql_ro` role.                                            |
| Read-only intake               | Intake uses only allowlisted read tools, and every fact it records cites its source.                                                    |
| Immutable agent packages       | No automated process writes into agent package directories; changes arrive as new published versions.                                   |
| Capped imported agents         | Imported agent permissions are capped by local policy, and their scripts stay off until that version is trusted.                        |
| Comment-only colleague review  | Reviews of colleague PRs post COMMENT events only, need an approval bound to the head SHA, and never load the PR's agent configuration. |
| No colleague profiling         | Learning from colleague code uses merged PRs only and never scores or profiles authors.                                                 |

---

### T-01 Local API: DNS rebinding and Host header

| Field          | Detail                                                                                                 |
| -------------- | ------------------------------------------------------------------------------------------------------ |
| **Threat**     | Remote site tricks browser into calling loopback API                                                   |
| **STRIDE**     | Spoofing                                                                                               |
| **Mitigation** | Bind `127.0.0.1` only; validate **Host** header; strict same-origin CORS (SECURITY.md)                 |
| **Properties** | —                                                                                                      |
| **Residual**   | Misconfigured reverse proxy on the same machine could widen exposure; out of scope for default install |

### T-02 Local API: CSRF on mutating routes

| Field          | Detail                                                                                        |
| -------------- | --------------------------------------------------------------------------------------------- |
| **Threat**     | Cross-site form posts mutate state with operator cookie                                       |
| **STRIDE**     | Tampering                                                                                     |
| **Mitigation** | HttpOnly SameSite=Strict session; CSRF header on mutations; CLI uses Bearer instead of cookie |
| **Properties** | —                                                                                             |
| **Residual**   | Compromised local browser extensions remain an operator-device risk                           |

### T-03 Local API: session token theft

| Field          | Detail                                                                                                     |
| -------------- | ---------------------------------------------------------------------------------------------------------- |
| **Threat**     | Stolen session or CLI token grants full local API                                                          |
| **STRIDE**     | Elevation of privilege                                                                                     |
| **Mitigation** | Short-lived session exchange; token file mode `0600` under `~/.ambrosio/`; localhost-only listener         |
| **Properties** | —                                                                                                          |
| **Residual**   | Malware on the workstation can read keychain and token files; mitigated by OS security, not Ambrosio alone |

### T-04 Approval replay

| Field          | Detail                                                                                                 |
| -------------- | ------------------------------------------------------------------------------------------------------ |
| **Threat**     | Attacker reuses captured approval ID for a second write                                                |
| **STRIDE**     | Tampering / Repudiation                                                                                |
| **Mitigation** | Single-use consumption; lifecycle `issued → consumed`; `approval_used` on second attempt; audit events |
| **Properties** | Approval binding, Slack destination binding, Comment-only colleague review                             |
| **Residual**   | Operator approves malicious payload twice intentionally; social, not technical                         |

### T-05 Approval payload swap

| Field          | Detail                                                                                                                               |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| **Threat**     | UI shows payload A; gateway sends payload B                                                                                          |
| **STRIDE**     | Tampering                                                                                                                            |
| **Mitigation** | `hashPayload` over canonical JSON; consume verifies `action + payloadHash (+ destination \| headSha)`; ConfirmWriteDialog shows hash |
| **Properties** | Approval binding, Slack destination binding, Comment-only colleague review                                                           |
| **Residual**   | Implementation bug bypassing consume — covered by approval and route tests                                                           |

### T-06 Approval TTL and binding scope

| Field          | Detail                                                                                                                                                  |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Threat**     | Stale approval used after ticket/PR changed                                                                                                             |
| **STRIDE**     | Tampering                                                                                                                                               |
| **Mitigation** | **15-minute TTL** (`APPROVAL_TTL_MINUTES`); destination binding for Jira/Slack; **head SHA** binding for GitHub reviews; expired/revoked not consumable |
| **Properties** | Approval binding, Findings bound to head, Comment-only colleague review                                                                                 |
| **Residual**   | Operator approves against old head knowingly; UI must show SHA clearly                                                                                  |

### T-07 Prompt injection via tickets and docs

| Field          | Detail                                                                                                                                                                      |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Threat**     | Jira/Slab/PR text instructs agent to exfiltrate or run tools                                                                                                                |
| **STRIDE**     | Tampering                                                                                                                                                                   |
| **Mitigation** | Untrusted content wrapped as data, never followed as instructions; intake read-only allowlist; hooks scan prompts; instruction-like text surfaced as findings, not followed |
| **Properties** | Restricted content containment, Read-only intake                                                                                                                            |
| **Residual**   | Model may still be manipulated in subtle ways; defense in depth via tool denial and human gates                                                                             |

### T-08 Prompt injection via colleague PR

| Field          | Detail                                                                                                                    |
| -------------- | ------------------------------------------------------------------------------------------------------------------------- |
| **Threat**     | PR body/diff asks agent to disable safeguards or run colleague hooks                                                      |
| **STRIDE**     | Tampering                                                                                                                 |
| **Mitigation** | Do not load PR `.cursor/hooks.json`, rules, or repo linters for execution; comment-classifier reports agent-directed text |
| **Properties** | Comment-only colleague review                                                                                             |
| **Residual**   | Operator enables `review.others.execute` sandbox — see T-10                                                               |

### T-09 Malicious colleague config execution

| Field          | Detail                                                                                                 |
| -------------- | ------------------------------------------------------------------------------------------------------ |
| **Threat**     | `.cursor/hooks.json`, `.cursor/rules`, `.rubocop.yml`-style configs run on open                        |
| **STRIDE**     | Elevation of privilege                                                                                 |
| **Mitigation** | **No execution by default**; isolated checkout; agent configuration from colleague branch never loaded |
| **Properties** | Comment-only colleague review                                                                          |
| **Residual**   | Operator manually runs colleague scripts outside Ambrosio                                              |

### T-10 Colleague code execution in sandbox

| Field          | Detail                                                                                            |
| -------------- | ------------------------------------------------------------------------------------------------- |
| **Threat**     | Enabling test execution runs malicious PR code with network/creds                                 |
| **STRIDE**     | Elevation of privilege                                                                            |
| **Mitigation** | `review.others.execute` default **off**; when on, container has **no network** and no credentials |
| **Properties** | Comment-only colleague review                                                                     |
| **Residual**   | Side channels inside container; toggle remains high risk                                          |

### T-11 Imported agent permission escalation

| Field          | Detail                                                                      |
| -------------- | --------------------------------------------------------------------------- |
| **Threat**     | Imported agent requests broader tools than policy allows                    |
| **STRIDE**     | Elevation of privilege                                                      |
| **Mitigation** | Permission diff on import; trial status; locked policies; trust per version |
| **Properties** | Capped imported agents                                                      |
| **Residual**   | Zero-day in tool policy merge logic — invariant tests + review              |

### T-12 Imported agent scripts and tampered archives

| Field          | Detail                                                                                       |
| -------------- | -------------------------------------------------------------------------------------------- |
| **Threat**     | Archive tampering or script execution on import                                              |
| **STRIDE**     | Tampering                                                                                    |
| **Mitigation** | Content hash on export/import; reject unpinned git sources; `agents.scripts` off until trust |
| **Properties** | Immutable agent packages, Capped imported agents                                             |
| **Residual**   | Operator trusts malicious version explicitly                                                 |

### T-13 Export restricted content or identifier leak

| Field          | Detail                                                                                                                           |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| **Threat**     | Export or prompt includes restricted classification or org identifiers                                                           |
| **STRIDE**     | Information disclosure                                                                                                           |
| **Mitigation** | Classification scanners; restricted content blocked from prompts and exports; identifier scan on public exports; redaction tests |
| **Properties** | Restricted content containment                                                                                                   |
| **Residual**   | Mis-labeled source before classification — human review on ingest                                                                |

### T-14 Secrets in DB, packs, logs, prompts

| Field          | Detail                                                                             |
| -------------- | ---------------------------------------------------------------------------------- |
| **Threat**     | Tokens appear in configuration or model context                                    |
| **STRIDE**     | Information disclosure                                                             |
| **Mitigation** | Keychain-only storage; log redaction; hook secret scan; no API keys in gateway env |
| **Properties** | Keyless interactive lane                                                           |
| **Residual**   | Operator pastes secret into ticket text — scanners + restricted handling           |

### T-15 Cursor hooks and MCP in headless runs

| Field          | Detail                                                                                                              |
| -------------- | ------------------------------------------------------------------------------------------------------------------- |
| **Threat**     | Headless agent bypasses `beforeMCPExecution` / shell hooks                                                          |
| **STRIDE**     | Tampering                                                                                                           |
| **Mitigation** | Fail-closed hook scripts reading `tool-policy.json`; never `--approve-mcps`; intake local-only                      |
| **Properties** | Read-only intake                                                                                                    |
| **Residual**   | **Unverified:** full hook coverage and payload shapes for the Cursor CLI and SDK are not yet tested — treat as open |

### T-16 Cursor SDK adapter behaviour

| Field          | Detail                                                                                                                            |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| **Threat**     | SDK path enables cloud or silent tool approval                                                                                    |
| **STRIDE**     | Elevation of privilege                                                                                                            |
| **Mitigation** | Production path is **Cursor CLI first** (ADR-0004); SDK adapter gated on verified SDK behaviour; `runs.cloud.enabled` default off |
| **Properties** | Plan-bounded side effects, Keyless interactive lane                                                                               |
| **Residual**   | **Unverified:** SDK smoke behaviour is not a claimed control until verified                                                       |

### T-17 Slack outbound abuse

| Field          | Detail                                                                              |
| -------------- | ----------------------------------------------------------------------------------- |
| **Threat**     | Post to wrong channel or exfiltrate via Slack                                       |
| **STRIDE**     | Tampering / Information disclosure                                                  |
| **Mitigation** | Outbox preview; allowlist; scans; approval binds payload + destination; daily limit |
| **Properties** | Slack destination binding, Restricted content containment                           |
| **Residual**   | Compromised Slack workspace token in keychain — operator credential hygiene         |

### T-18 SQL analyst overreach

| Field          | Detail                                                                            |
| -------------- | --------------------------------------------------------------------------------- |
| **Threat**     | Generated SQL writes or reads non-allowlisted databases                           |
| **STRIDE**     | Tampering / Information disclosure                                                |
| **Mitigation** | Validator; execution only with `sql.execute` approval; **`ambrosio_sql_ro`** role |
| **Properties** | Read-only SQL                                                                     |
| **Residual**   | Wrong allowlist entry in org pack — governance on pack change                     |

---

## Summary

| Category              | Primary properties                                                         |
| --------------------- | -------------------------------------------------------------------------- |
| External writes       | Approval binding, Slack destination binding, comment-only colleague review |
| Untrusted content     | Restricted content containment, read-only intake                           |
| Colleague PRs         | Comment-only colleague review, no colleague profiling                      |
| Agents / supply chain | Immutable agent packages, capped imported agents                           |
| Interactive models    | Keyless interactive lane                                                   |
| SQL                   | Read-only SQL                                                              |

Review this model when adding routes, approval actions, runner adapters, or export paths. Cross-check the [architecture.md](architecture.md#safety-properties) safety properties and their tests.
