# Configuration and incident rollback

## Purpose and when to use

Reverse bad configuration, failed migrations, or operational incidents using the supported rollback levers below—without bypassing safety gates or editing released migrations.

Use when evaluations regress, knowledge was wrong, Flyway failed, integrations misbehaved, or an agent run must be stopped.

## Prerequisites

- Running or stoppable Ambrosio stack (`ambrosio status` / `ambrosio down`).
- Access to `~/.ambrosio/config.yaml`, pack overlays, and `models.yaml`.
- Recent backups in `~/.ambrosio/backups/` for database rollback paths.
- Provider secrets available via SecretStore roles ([secrets.md](./secrets.md)).

## Steps

### Pin a previous blueprint or flavour version

1. Identify the last good blueprint or flavour version from run records or git history in your pack overlay.
2. Edit `~/.ambrosio/config.yaml` (or the overlay pack) to pin that version instead of floating `latest`.
3. Restart or reload packs:

```sh
ambrosio down
ambrosio up
ambrosio pack lint
```

### Restore a revision after bad knowledge

1. In the Brain UI, open the affected unit and restore the **previous revision**.
2. Mark the unit **disputed** so retrieval deprioritizes it until re-verified.
3. Use the **brain mirror** git history under `~/.ambrosio/brain-mirror/` to audit who accepted what and when.

### Failed Flyway migration

1. Stop the server:

```sh
ambrosio down
```

2. Restore the **automatic pre-migration backup** (newest dump timestamp before the failed migrate):

```sh
ambrosio restore ~/.ambrosio/backups/<pre-migration-dump>
ambrosio up
```

3. Fix **forward** only: add a new `V<nnn>__*.sql` migration; never edit a released versioned file in place.

### Turn off orchestrator-driven planning

1. Set `orchestrator.enabled` to `off` in `~/.ambrosio/config.yaml` (see the toggle defaults in your pack).
2. Restart. Runs fall back to **fixed workflow templates**, which still begin with intake.

```sh
ambrosio down
ambrosio up
```

### Turn off PR sync

1. Set `prsync.enabled` to `off` in `~/.ambrosio/config.yaml`.
2. Restart. GitHub remains the source of truth; Ambrosio stops polling for PR changes.

```sh
ambrosio down
ambrosio up
```

### Revert a model profile to Cursor

1. In the active pack `models.yaml`, switch the affected job profile back to provider **`cursor`** (interactive lane; interactive steps use Cursor agents only).
2. Lint packs and restart:

```sh
ambrosio pack lint
ambrosio down
ambrosio up
```

### Roll back application version to match the database

1. Check the schema version in the database via `ambrosio status` or `flyway info`.
2. Check out and build the Ambrosio git revision whose `EXPECTED_SCHEMA_VERSION` matches that version.
3. Redeploy:

```sh
pnpm install --frozen-lockfile
ambrosio up
```

---

### Incident scenarios

Each row lists **symptoms**, **supported recovery**, and **verification**. Secret labels come from the configured SecretStore adapter contract—never hard-code keychain service or account strings in runbooks (see [secrets.md](./secrets.md)).

### Runaway agent run

|                  |                                                                                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Symptoms**     | Budget exceeded, step timeout, or you need to stop tool use immediately; hooks may block destructive shell commands but work continues elsewhere. |
| **Recovery**     | Cancel the run from CLI or console: `ambrosio run cancel <run>`. Isolate or remove the run worktree next to the repository checkout if needed.                    |
| **Verification** | Run status shows cancelled; no new external writes after cancel; `/health` OK.                                                                    |

### Cursor SDK outage or breaking change

|                  |                                                                                                                                                                                                                               |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Symptoms**     | Runner errors referencing the SDK path; agents fail to start.                                                                                                                                                                 |
| **Recovery**     | Switch the runner to **cursor-cli** (`agent -p ... --output-format stream-json`) in pack or profile config, or pause automation and work **manually** until SDK is healthy. Restart affected runs after changing runner kind. |
| **Verification** | A small read-only agent step completes; logs under `~/.ambrosio/logs/` show CLI runner, not SDK errors.                                                                                                                       |

### Atlassian 401 (expired authorization)

|                  |                                                                                                                                                                                              |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Symptoms**     | Jira gateway returns HTTP 401; intake or publish steps fail authentication.                                                                                                                  |
| **Recovery**     | Rotate or re-store the **Jira token** SecretStore role ([secrets.md](./secrets.md)) using adapter APIs—never print the token. Revoke the old token at the provider after confirming success. |
| **Verification** | Repeat a read-only Jira lookup from intake or `ambrosio status` integration checks; no secrets in logs (redaction).                                                                          |

### Bad knowledge accepted

|                  |                                                                                                                              |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| **Symptoms**     | Contradiction scan flags a unit; reviewers dispute content.                                                                  |
| **Recovery**     | Restore previous revision, mark unit **disputed**, reconcile with `~/.ambrosio/brain-mirror/` git history (see steps above). |
| **Verification** | Unit confidence shows disputed; search no longer ranks bad facts first.                                                      |

### Mistaken Dream acceptance

|                  |                                                                                                                                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Symptoms**     | Overnight Dream proposals were accepted but should not have been applied.                                                                                                                         |
| **Recovery**     | Revert each mistaken **revision** (restores prior unit state). For **Class A** changes, use the console bulk revert action scoped to the **dream run** (audit log lists Class A entries per run). |
| **Verification** | Brain mirror and database revisions match pre-acceptance content; audit shows revert actions.                                                                                                     |

### Intake source misbehaviour or cost

|                  |                                                                                                                                                                                                                                                    |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Symptoms**     | An MCP server or tool on the intake allowlist misbehaves, or deep intakes exceed time budget.                                                                                                                                                      |
| **Recovery**     | Remove the source from the **intake allowlist** in pack policy, or lower **intake budget** keys in `intake.yaml` (baseline / standard / deep). Intake cannot be disabled (`intake.enabled` is locked on); it is read-only toward external systems. |
| **Verification** | Next intake on a work item uses the reduced tool set or finishes within budget; no unauthorized writes (intake stays read-only).                                                                                                                   |

## Expected output

- Toggles and pins take effect after restart; `ambrosio pack lint` passes.
- Database rollback leaves Flyway history consistent with restored dump.
- Cancelled runs stop scheduling new steps.

## Verification

- `/health`, `GET /api/v2/ws/<slug>/health`, and logs under `~/.ambrosio/logs/`.
- Re-run smoke checks relevant to the incident (pack lint, sample intake read, outbox idle).
- For migration rollback, `docker compose run --rm --no-deps flyway validate` succeeds on the restored database.

## Rollback / escape hatch

- If configuration rollback made things worse, restore `config.yaml` from git or backup and `ambrosio up`.
- If database restore was wrong, pick an older dump ([backup-restore.md](./backup-restore.md)).
- Ecosystem purge rollback uses [ecosystem-restore.md](./ecosystem-restore.md), not this file.

## Related

- ADRs: 0004 (Cursor runners), 0005 (approvals), 0014 (background models).
- Other runbooks: [backup-restore.md](./backup-restore.md), [schema-mismatch.md](./schema-mismatch.md), [external-write-incident.md](./external-write-incident.md), [ecosystem-restore.md](./ecosystem-restore.md), [secrets.md](./secrets.md).
