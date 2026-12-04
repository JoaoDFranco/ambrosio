#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
set -euo pipefail

: "${POSTGRES_USER:?POSTGRES_USER must be set by the PostgreSQL image}"
: "${POSTGRES_DB:?POSTGRES_DB must be set by the PostgreSQL image}"

# Superuser bootstrap so Flyway (ambrosio_owner) can use CREATE EXTENSION IF NOT EXISTS.
psql --no-psqlrc --set=ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" \
  --dbname "$POSTGRES_DB" <<'SQL'
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS vector;
SQL
