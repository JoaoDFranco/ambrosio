# Bootstrap on a clean machine

## Purpose and when to use

Bring a new workstation from zero to a working Ambrosio console: local PostgreSQL and Flyway via Docker, the server listening on localhost, packs loaded, and first-run verification (pack lint, green health, dry-run approval).

Use this runbook for first-time setup, a replacement laptop, or after wiping `~/.ambrosio/` while keeping the git checkout.

## Prerequisites

- macOS or Linux with a user account that can run Docker Desktop or Docker Engine.
- Git clone of the `ambrosio` repository.
- Network access to pull container images and npm packages.
- Ability to store provider tokens in the OS keychain (see [secrets.md](./secrets.md)).

## Steps

1. Install Node.js **22.12 or newer** (the repo pins major version 22 in `.nvmrc`).

```sh
cd /path/to/ambrosio
nvm install
node -v   # expect v22.12.x or newer
```

2. Enable **pnpm 10.11.0** via Corepack and install dependencies.

```sh
corepack enable
corepack prepare pnpm@10.11.0 --activate
pnpm -v   # expect 10.11.0
pnpm install --frozen-lockfile
```

3. Install and start **Docker**. Confirm the daemon is running.

```sh
docker version
```

4. Create local Compose environment variables (database passwords and paths only—never provider secrets).

```sh
cp .env.example .env
# Edit .env: set AMBROSIO_* passwords and AMBROSIO_HOME (default ~/.ambrosio).
```

5. Store **Jira**, **GitHub**, and **Slack** credentials in the OS keychain using the SecretStore roles described in [secrets.md](./secrets.md).

6. Ensure home layout directories exist with safe permissions (directories `0700`, files `0600`).

```sh
mkdir -p ~/.ambrosio/backups ~/.ambrosio/logs
chmod 700 ~/.ambrosio ~/.ambrosio/backups ~/.ambrosio/logs
```

7. Start infrastructure and the application. `ambrosio up` waits for the `postgres` service to become healthy, runs the one-shot `backup` service, then runs Flyway `migrate` before starting the server.

```sh
ambrosio up
```

8. Confirm runtime status and open the console.

```sh
ambrosio status
ambrosio open
```

9. Run the **first-run checks**.

```sh
ambrosio pack lint
```

In the browser, open the **Health** page (`/health`) and confirm all checks are green. Complete one **dry-run approval** end to end in the console (approval binding and audit record, no external write).

## Expected output

- `ambrosio up` exits zero after `postgres` is healthy, `backup` completes, `flyway` migrates, and the server process starts.
- `ambrosio status` reports the database reachable and schema version **001** (matches `EXPECTED_SCHEMA_VERSION`).
- `ambrosio pack lint` exits zero with no pack errors.
- `/health` shows green status; `GET /api/v2/ws/<slug>/health` returns OK when queried locally.
- Dry-run approval finishes without sending Jira, GitHub, or Slack traffic.

## Verification

- Structured logs appear under `~/.ambrosio/logs/`.
- `docker compose ps` shows `postgres` running; `backup` and `flyway` are one-shot services that completed successfully during `up`.
- Re-run `ambrosio pack lint` after any pack edits.

## Rollback / escape hatch

- Stop everything: `ambrosio down`.
- If migration failed mid-flight, follow [schema-mismatch.md](./schema-mismatch.md) or restore from the automatic pre-migration dump in `~/.ambrosio/backups/` per [backup-restore.md](./backup-restore.md).
- If secrets were wrong, rotate using [secrets.md](./secrets.md) without putting tokens in `.env`.

## Related

- ADRs: 0002 (Flyway), 0005 (approvals).
- Other runbooks: [secrets.md](./secrets.md), [backup-restore.md](./backup-restore.md), [schema-mismatch.md](./schema-mismatch.md).
- Repo: `db/README.md`, `docker-compose.yml`, `.env.example`.
