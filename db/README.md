# Database migrations

Flyway owns schema evolution. The migration directory is `db/migrations/`, mounted read-only at `/flyway/sql` in Compose. `V001__baseline.sql` creates the extensions, schemas, tables, functions, triggers, indexes and constraints. Roles, grants, row-level-security policies, views and seed rows live in repeatable migrations: `R__brain_visibility.sql`, `R__brain_visibility_search.sql`, `R__collab_rls_policies.sql`, `R__metrics_views.sql` and `R__roles_and_grants.sql`. Flyway runs them in that order after every versioned migration.

## Schemas

- `public`: the platform, ticket, work-run, review and learning tables.
- `work`: the day store. Sources, proposals, source events and captures, contests, ledgers, Dream state and sessions, plus the provider-neutral ticket mirror, the extraction cache, the project changelog, study tasks, activity events, pack use, the signal bus, the ingest lanes with their dead-letter tables, the admission audit and the team outbox.
- `brain`: the reviewed durable store. Workspaces, units, revisions, evidence, relations, code anchors, bag references, changesets, the visibility epoch and the watermark, plus projects and their repositories, the library, package manifests, compiled sensors, local model profiles, decision edges, entity aliases and their merge ledger, repository affinity, signal workflow rules, the embedding index registry, federated brain mounts, project brain bindings and transfer bundles.
- `eval`: the evaluation store, readable only by the evaluation role.
- `collab`: the collaboration store (`project_member`, `acl_rule`, `intent_lease` and `audit_ledger`). Row-level security is enabled and forced on every table, and the deny-first policies live in `R__collab_rls_policies.sql`. The acting user is the transaction-local setting `ambrosio.collab_user`; without it every table returns no row. `ambrosio_app` is the only role with rights on the schema and it must stay `NOBYPASSRLS`; the grants file refuses to run otherwise.

`db/flyway.toml` keeps `schemas = ["public"]` so Flyway does not pre-create the other schemas before the baseline runs. Every statement in a migration or test names its schema explicitly.

## Roles

Flyway connects as `ambrosio_owner`, which owns every object. Ten roles share the grant matrix in `R__roles_and_grants.sql`:

| Role               | Kind             | Purpose                                                                                                                 |
| ------------------ | ---------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `ambrosio_owner`   | login            | Migrations and ownership; non-superuser.                                                                                |
| `ambrosio_app`     | login            | The application: DML on the `public` tables, narrow reads of the `work` and `brain` stores through the allowlist views. |
| `ambrosio_sql_ro`  | login            | Text-to-SQL: `SELECT` on the twelve allowlist views only.                                                               |
| `ambrosio_ingest`  | group, `NOLOGIN` | Captures sources and stages proposals.                                                                                  |
| `ambrosio_dream`   | group, `NOLOGIN` | Consolidation: reads the day store and updates its two bookkeeping columns on sources.                                  |
| `ambrosio_review`  | group, `NOLOGIN` | The only writer of durable `brain` content: changesets, revisions, evidence and unit state.                             |
| `ambrosio_meta`    | group, `NOLOGIN` | Class A unit columns and the learning columns of bag references.                                                        |
| `ambrosio_read`    | group, `NOLOGIN` | Retrieval: reads revisions only through the visibility functions and views.                                             |
| `ambrosio_eval`    | group, `NOLOGIN` | Evaluation: owns `eval` and reads the brain through the gate-only functions.                                            |
| `ambrosio_privacy` | group, `NOLOGIN` | The second step of a purge: `SELECT` and `DELETE` on `work.source`.                                                     |

Group roles are created by `docker/postgres/initdb/01-roles.sh` as `NOLOGIN NOINHERIT`. In the development database only, `ambrosio_owner` holds `SET`-only membership of each group role so migration suites can use `SET LOCAL ROLE`; production workspaces grant membership to per-workspace login roles instead. Readers never select revisions or evidence directly: they call `brain.visible_*` functions or read the `brain.visible_*` views, which show only published, unreverted changesets at a watermark. Versioned files follow `V<nnn>__<description>.sql` with a three-digit zero-padded version (`001`, `002`, …); repeatables follow `R__<description>.sql`.

Migrations are forward-only. Never edit a released versioned migration; correct it with a new versioned migration. Repeatable migrations may be updated and are reapplied when their checksum changes. `clean` is disabled. `validateOnMigrate` is enabled and out-of-order migrations are disabled.

The PostgreSQL image's `ambrosio_bootstrap` superuser is used only for first-time database initialization. It is distinct from `ambrosio_owner`; Flyway and backup authenticate only as `ambrosio_owner`, which is a non-superuser that owns the application database and schema.

`docker compose up` waits for PostgreSQL health, runs the one-shot `backup` service, and only then runs Flyway `migrate`. The backup service writes a timestamped custom-format dump under `${AMBROSIO_HOME}/backups`; a failed backup blocks migration. Preserve a verified backup before any manual migration operation as well.

The application never migrates the schema. At startup it compares the database version with `EXPECTED_SCHEMA_VERSION = '001'` and refuses to start on a mismatch; schema changes are performed by the Flyway service before the server starts.

To inspect or validate a running local database, first start PostgreSQL with `docker compose up -d postgres`, then run:

```sh
docker compose run --rm --no-deps flyway info
docker compose run --rm --no-deps flyway validate
```
