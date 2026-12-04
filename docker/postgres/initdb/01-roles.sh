#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
set -euo pipefail

: "${POSTGRES_USER:?POSTGRES_USER must be set by the PostgreSQL image}"
: "${POSTGRES_DB:?POSTGRES_DB must be set by the PostgreSQL image}"
: "${AMBROSIO_OWNER_PASSWORD:?AMBROSIO_OWNER_PASSWORD must be set}"
: "${AMBROSIO_APP_PASSWORD:?AMBROSIO_APP_PASSWORD must be set}"
: "${AMBROSIO_SQL_RO_PASSWORD:?AMBROSIO_SQL_RO_PASSWORD must be set}"

psql --no-psqlrc --set=ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" \
  --dbname "$POSTGRES_DB" \
  --set=owner_password="$AMBROSIO_OWNER_PASSWORD" \
  --set=app_password="$AMBROSIO_APP_PASSWORD" \
  --set=sql_ro_password="$AMBROSIO_SQL_RO_PASSWORD" \
  --set=db_name="$POSTGRES_DB" <<'SQL'
SELECT format(
  'CREATE ROLE ambrosio_owner WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD %L',
  :'owner_password'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ambrosio_owner')
\gexec
ALTER ROLE ambrosio_owner WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'owner_password';

SELECT format(
  'CREATE ROLE ambrosio_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD %L',
  :'app_password'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ambrosio_app')
\gexec
ALTER ROLE ambrosio_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'app_password';

SELECT format(
  'CREATE ROLE ambrosio_sql_ro WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD %L',
  :'sql_ro_password'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ambrosio_sql_ro')
\gexec
ALTER ROLE ambrosio_sql_ro WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'sql_ro_password';
ALTER ROLE ambrosio_sql_ro SET default_transaction_read_only = on;

-- The seven group roles carry the per-purpose rights; they never log in and inherit nothing.
-- Per-workspace login roles are granted membership of them by the workspace provisioner.
DO $$
DECLARE
  group_role text;
BEGIN
  FOREACH group_role IN ARRAY ARRAY[
    'ambrosio_ingest', 'ambrosio_dream', 'ambrosio_review', 'ambrosio_meta',
    'ambrosio_read', 'ambrosio_eval', 'ambrosio_privacy'
  ]
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = group_role) THEN
      EXECUTE format(
        'CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT',
        group_role
      );
    END IF;
    EXECUTE format(
      'ALTER ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT',
      group_role
    );
  END LOOP;
END
$$;

-- Development database only: the owner may switch to each group role (SET) without inheriting its
-- rights, so migration and role-matrix suites can use SET LOCAL ROLE without a superuser. The
-- membership options need PostgreSQL 16 or later; the compose file pins PostgreSQL 17.
GRANT ambrosio_ingest TO ambrosio_owner WITH INHERIT FALSE, SET TRUE;
GRANT ambrosio_dream TO ambrosio_owner WITH INHERIT FALSE, SET TRUE;
GRANT ambrosio_review TO ambrosio_owner WITH INHERIT FALSE, SET TRUE;
GRANT ambrosio_meta TO ambrosio_owner WITH INHERIT FALSE, SET TRUE;
GRANT ambrosio_read TO ambrosio_owner WITH INHERIT FALSE, SET TRUE;
GRANT ambrosio_eval TO ambrosio_owner WITH INHERIT FALSE, SET TRUE;
GRANT ambrosio_privacy TO ambrosio_owner WITH INHERIT FALSE, SET TRUE;

ALTER DATABASE :"db_name" OWNER TO ambrosio_owner;
ALTER SCHEMA public OWNER TO ambrosio_owner;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

-- Only the roles that need the development database may connect to it.
REVOKE CONNECT ON DATABASE :"db_name" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"db_name" TO ambrosio_owner, ambrosio_app, ambrosio_sql_ro;
SQL
