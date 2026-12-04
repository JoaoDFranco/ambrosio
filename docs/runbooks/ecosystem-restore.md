# Ecosystem purge restore

## Purpose and when to use

Reverse an ecosystem **apply** that moved tooling into `~/.ambrosio/archive/<date>/`, restoring files byte-for-byte and re-validating with smoke tasks.

Use when a purge archived the wrong rules, skills, or MCP configs, or verification after restore is required.

## Prerequisites

- The archive date directory exists: `~/.ambrosio/archive/<date>/` with scan manifest from `ambrosio ecosystem scan`.
- Optional second line of defence: encrypted full backup under `~/.ambrosio/backups/` ([backup-restore.md](./backup-restore.md)).
- Baseline smoke task results captured before the purge (report from scan/apply flow).

## Steps

1. Confirm what will be restored from the manifest written at scan time (content hashes per archived path).

2. Run restore (an ungated rollback, because it only moves archived items back; recorded in audit):

```sh
ambrosio ecosystem restore <date>
```

Replace `<date>` with the archive folder name (for example `2026-10-28`).

3. Verify **byte-for-byte** restoration by comparing file hashes to the scan manifest (restore command performs hash checks; re-run diff manually if needed):

```sh
# Example: compare manifest checksums to restored paths under $HOME
# (exact manifest path is printed in the ecosystem scan report under ~/.ambrosio/)
```

4. If hash verification fails, restore from the **encrypted pre-purge backup** instead ([backup-restore.md](./backup-restore.md)) and escalate.

5. Re-run the **five fixed smoke tasks** below and compare to the pre-purge baseline:

   1. Read-only code question (agent or CLI).
   2. Small edit in a **test repository** worktree.
   3. Jira lookup (read-only).
   4. Enterprise search lookup (read-only MCP or gateway).
   5. Skill invocation from an installed skill.

6. Confirm **repository-owned files** in your Ambrosio git checkout were **never edited** by the purge (only home-directory tooling paths move).

## Expected output

- `ambrosio ecosystem restore <date>` exits zero; archived files return to original locations.
- Hash verification matches the scan manifest for every archived item.
- Smoke tasks complete with results and timings comparable to baseline (allow normal network variance).

## Verification

- `/health` and `GET /api/v2/ws/<slug>/health` green.
- `ambrosio pack lint` passes after restore.
- Ecosystem report shows no missing essentials from your org pack list.

## Rollback / escape hatch

- If restore re-introduced bad tooling, re-run scan and apply to archive again, or restore from encrypted backup.
- Do not reuse the **ecosystem apply** approval for restore; restore is a separate rollback action.

## Related

- Other runbooks: [rollback.md](./rollback.md), [backup-restore.md](./backup-restore.md), [bootstrap.md](./bootstrap.md).
