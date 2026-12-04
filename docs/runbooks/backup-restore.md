# Backup and restore

## Purpose and when to use

Create encrypted PostgreSQL backups, restore them safely, and recover from machine loss using backups plus git-held packs and the brain mirror.

Use before risky operations, after corruption, when rolling back a failed migration, or when rebuilding a lost machine.

## Prerequisites

- Ambrosio repository checkout with working Docker Compose (`postgres`, `backup`, `flyway` services).
- `AMBROSIO_HOME` set (default `~/.ambrosio/`).
- For full disaster recovery: access to git remotes holding pack overlays and the private knowledge mirror repository.

## Steps

### Manual backup

1. Stop the server so the dump is consistent (recommended; automatic pre-migration backups run while Flyway is the only writer).

```sh
ambrosio down
```

2. Run a manual backup (wraps `pg_dump` into `~/.ambrosio/backups/` with encryption per adapter design).

```sh
ambrosio backup
```

3. Confirm permissions on the home tree (backup **files** `0600`, directories `0700`).

```sh
chmod 700 ~/.ambrosio ~/.ambrosio/backups
find ~/.ambrosio/backups -type f -exec chmod 600 {} \;
find ~/.ambrosio/backups -type d -exec chmod 700 {} \;
```

### Restore from a backup file

1. Stop the server and application process.

```sh
ambrosio down
```

2. Restore the chosen archive (verifies encryption and integrity before `pg_restore`).

```sh
ambrosio restore ~/.ambrosio/backups/ambrosio-YYYYMMDDTHHMMSSZ.dump
```

Replace the filename with the backup you intend to use.

3. Start again; the server runs the schema-version check against `EXPECTED_SCHEMA_VERSION = '001'`.

```sh
ambrosio up
```

### Automatic pre-migration backup

Every `ambrosio up` (and Compose `flyway migrate`) runs the one-shot `backup` service after `postgres` is healthy and **before** Flyway applies new migrations. If backup fails, migration does not run. Preserve the newest dump under `~/.ambrosio/backups/` before manual migration work.

### Full machine-loss recovery

1. Reinstall the stack using [bootstrap.md](./bootstrap.md) through Docker and `.env` (local DB passwords only).
2. Restore the latest verified encrypted backup with `ambrosio restore <file>`.
3. Clone or copy **packs in git** into `~/.ambrosio/packs/` or your configured pack paths.
4. Clone the **brain mirror** git repository into `~/.ambrosio/brain-mirror/` from your off-machine remote.
5. Re-store provider secrets via [secrets.md](./secrets.md).
6. Start and verify:

```sh
ambrosio up
ambrosio status
ambrosio open
```

## Expected output

- `ambrosio backup` prints the path to a new timestamped file under `~/.ambrosio/backups/`.
- `ambrosio restore` completes without validation errors; tampered archives fail closed with no database change.
- After `ambrosio up`, Flyway reports nothing pending if the restored database matches shipped migrations.
- On schema mismatch at startup, the server refuses to listen and directs you to run Flyway via `ambrosio up` or to align app version (see [schema-mismatch.md](./schema-mismatch.md)).

## Verification

- **Health**: open `/health` or call `GET /api/v2/ws/<slug>/health` locally.
- **Row sanity**: use read-only SQL or the console SQL feature (when enabled) to spot-check critical table counts versus expectations after a major restore.
- **Pack lint**:

```sh
ambrosio pack lint
```

- Compare brain mirror `git log` to expected HEAD after disaster recovery.

## Rollback / escape hatch

- If restore was wrong, stop the server (`ambrosio down`) and restore an older file from `~/.ambrosio/backups/`.
- Never edit `flyway_schema_history` by hand; use forward migrations or an earlier backup (see [schema-mismatch.md](./schema-mismatch.md) and [rollback.md](./rollback.md)).
- Pre-migration dumps from before a failed migration are the first rollback lever for Flyway failures.

## Related

- Other runbooks: [bootstrap.md](./bootstrap.md), [schema-mismatch.md](./schema-mismatch.md), [rollback.md](./rollback.md), [secrets.md](./secrets.md).
- Repo: `docker-compose.yml` (`backup` service), `db/README.md`.
