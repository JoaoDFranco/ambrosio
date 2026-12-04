# Schema version mismatch at startup

## Purpose and when to use

Diagnose and fix startup refusal when the latest applied Flyway version in `flyway_schema_history` does not match the application constant `EXPECTED_SCHEMA_VERSION = '001'`, or when Flyway validation fails checksums.

The application **never** runs migrations itself; only Flyway via `ambrosio up` / Compose may change schema.

## Prerequisites

- Docker Compose project from the Ambrosio repo.
- `.env` with database credentials.
- A recent backup under `~/.ambrosio/backups/` before attempting upgrades (see [backup-restore.md](./backup-restore.md)).

## Steps

1. Read the startup error from `ambrosio up` or server logs under `~/.ambrosio/logs/`. Note **expected** versus **actual** schema version.

2. Start PostgreSQL only if it is not already running.

```sh
docker compose up -d postgres
```

3. Inspect migration state through Flyway in Compose (service name `flyway`, no deps on backup for read-only commands).

```sh
docker compose run --rm --no-deps flyway info
docker compose run --rm --no-deps flyway validate
```

4. Choose a resolution path:

   **A — Database behind application (migrations not applied).**

   - Take a manual backup:

   ```sh
   ambrosio backup
   ```

   - Apply migrations via the normal up path (pre-migration backup runs automatically):

   ```sh
   ambrosio up
   ```

   **B — Database ahead of application, or validate reports checksum failure on a released migration.**

   - Do **not** edit released `V*.sql` files or rows in `flyway_schema_history`.
   - Either deploy an application build whose `EXPECTED_SCHEMA_VERSION` matches the database, **or** restore a pre-change backup:

   ```sh
   ambrosio down
   ambrosio restore ~/.ambrosio/backups/<pre-change-dump>
   ambrosio up
   ```

   - Fix forward with a **new** versioned migration file if the database must be changed after a failed release (see [rollback.md](./rollback.md)).

5. Confirm the server starts and passes the schema check.

```sh
ambrosio status
```

## Expected output

- `flyway info` lists applied versions ending at `001` when fully migrated.
- `flyway validate` exits zero when migration files match applied checksums.
- After resolution, `ambrosio up` starts the server without `schema_mismatch` errors.

## Verification

- `ambrosio status` reports schema version **001**.
- `/health` and `GET /api/v2/ws/<slug>/health` are green.
- Re-run validate after any migration change:

```sh
docker compose run --rm --no-deps flyway validate
```

## Rollback / escape hatch

- Restore the newest pre-migration dump if an upgrade went wrong (`ambrosio restore` then `ambrosio up`).
- Pin or roll back the application binary to a build matching the database version (see [rollback.md](./rollback.md)).
- **Forbidden:** deleting or updating `flyway_schema_history`, disabling the startup check, or editing shipped `V*.sql` files in place.

## Related

- `EXPECTED_SCHEMA_VERSION` must equal the latest shipped migration version in `db/migrations/`.
- ADR 0002 (Flyway, forward-only).
- Other runbooks: [backup-restore.md](./backup-restore.md), [rollback.md](./rollback.md), [bootstrap.md](./bootstrap.md).
- Repo: `db/README.md`, `db/migrations/`.
