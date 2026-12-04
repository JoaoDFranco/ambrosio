#!/usr/bin/env bash
# Bring up the local database for a Cloud Agent VM: a localhost-only PostgreSQL cluster with the
# ambrosio and ambrosio_test databases, roles and extensions from docker/postgres/initdb, and
# Flyway migrations applied to both. Idempotent; a warm start only checks state.
#
# AMBROSIO_DB_BACKEND=native (default) uses the PostgreSQL packages installed by
# cloud-agent-install.sh; AMBROSIO_DB_BACKEND=docker uses docker-compose.yml instead.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

PG_MAJOR="${AMBROSIO_PG_MAJOR:-17}"
PG_CLUSTER="ambrosio"
STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/ambrosio-dev"
INITDB_DIR="${repo_root}/docker/postgres/initdb"
export REDGATE_DISABLE_TELEMETRY=true

case ":${PATH}:" in *":${HOME}/.local/bin:"*) ;; *) PATH="${HOME}/.local/bin:${PATH}" ;; esac
export PATH

log() { printf '[cloud-agent-start] %s\n' "$*"; }

as_root() {
  if [[ "$(id -u)" -eq 0 ]]; then
    "$@"
  else
    sudo "$@"
  fi
}

# Runs a command as the postgres OS user, keeping only the listed environment variables.
as_postgres() {
  local keep="$1"
  shift
  if [[ "$(id -un)" == "postgres" ]]; then
    "$@"
  elif [[ "$(id -u)" -eq 0 ]]; then
    runuser -u postgres -- env "$@"
  else
    sudo --preserve-env="$keep" -u postgres -- "$@"
  fi
}

random_secret() {
  tr -dc 'a-f0-9' </dev/urandom | head -c 32
}

env_value() {
  sed -n "s/^$1=//p" .env | tail -1
}

ensure_env_file() {
  if [[ ! -f .env ]]; then
    log "writing .env with generated local database passwords"
    local line key
    while IFS= read -r line || [[ -n "$line" ]]; do
      key="${line%%=*}"
      case "$key" in
        AMBROSIO_HOME) printf 'AMBROSIO_HOME=%s/.ambrosio\n' "$HOME" ;;
        AMBROSIO_BOOTSTRAP_PASSWORD | AMBROSIO_OWNER_PASSWORD | AMBROSIO_APP_PASSWORD | AMBROSIO_SQL_RO_PASSWORD)
          printf '%s=%s\n' "$key" "$(random_secret)" ;;
        *) printf '%s\n' "$line" ;;
      esac
    done <.env.example >.env
  fi
  chmod 600 .env

  if [[ -z "$(env_value AMBROSIO_TEST_DB_NAME)" ]]; then
    printf 'AMBROSIO_TEST_DB_NAME=ambrosio_test\n' >>.env
  fi
  if [[ -z "$(env_value AMBROSIO_TEST_DATABASE_URL)" ]]; then
    printf 'AMBROSIO_TEST_DATABASE_URL=postgres://ambrosio_app:%s@127.0.0.1:%s/%s\n' \
      "$(env_value AMBROSIO_APP_PASSWORD)" "$(env_value AMBROSIO_DB_PORT)" \
      "$(env_value AMBROSIO_TEST_DB_NAME)" >>.env
  fi
}

load_env() {
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
  : "${AMBROSIO_DB_PORT:?AMBROSIO_DB_PORT must be set in .env}"
  : "${AMBROSIO_DB_NAME:?AMBROSIO_DB_NAME must be set in .env}"
  : "${AMBROSIO_TEST_DB_NAME:?AMBROSIO_TEST_DB_NAME must be set in .env}"
  : "${AMBROSIO_OWNER_PASSWORD:?AMBROSIO_OWNER_PASSWORD must be set in .env}"
  : "${AMBROSIO_APP_PASSWORD:?AMBROSIO_APP_PASSWORD must be set in .env}"
  : "${AMBROSIO_SQL_RO_PASSWORD:?AMBROSIO_SQL_RO_PASSWORD must be set in .env}"
  AMBROSIO_HOME="${AMBROSIO_HOME/#\~/$HOME}"
}

wait_for_owner_login() {
  local db="$1" deadline=$((SECONDS + 120))
  until PGPASSWORD="${AMBROSIO_OWNER_PASSWORD}" psql -X -h 127.0.0.1 -p "${AMBROSIO_DB_PORT}" \
    -U ambrosio_owner -d "$db" -Atqc 'SELECT 1' >/dev/null 2>&1; do
    if ((SECONDS >= deadline)); then
      log "ambrosio_owner could not log in to ${db} in time" >&2
      return 1
    fi
    sleep 1
  done
}

owner_psql() {
  local db="$1"
  shift
  PGPASSWORD="${AMBROSIO_OWNER_PASSWORD}" psql -X -h 127.0.0.1 -p "${AMBROSIO_DB_PORT}" \
    -U ambrosio_owner -d "$db" "$@"
}

migrations_fingerprint() {
  {
    printf '%s\n' "$1"
    cat db/flyway.toml
    for f in db/migrations/*.sql; do
      printf '%s\n' "$f"
      cat "$f"
    done
  } | sha256sum | cut -d' ' -f1
}

has_schema_history() {
  [[ "$(owner_psql "$1" -Atqc "SELECT to_regclass('public.flyway_schema_history') IS NOT NULL" 2>/dev/null)" == "t" ]]
}

# True when the history holds a version other than the baseline, or Flyway validation (checksums
# included) rejects it. Such a database predates the baseline and is disposable.
needs_baseline_reset() {
  local db="$1" runner="$2" other
  has_schema_history "$db" || return 1
  other="$(owner_psql "$db" -Atqc "SELECT count(*) FROM flyway_schema_history WHERE version IS NOT NULL AND version <> '1' AND version <> '001'" 2>/dev/null || echo 1)"
  if [[ "$other" != "0" ]]; then
    return 0
  fi
  "$runner" "$db" validate >/dev/null 2>&1 || return 0
  return 1
}

drop_database() {
  local db="$1" backend="${AMBROSIO_DB_BACKEND:-native}"
  if [[ "$backend" == "docker" ]]; then
    docker compose exec -T -e DROP_DB="$db" postgres bash -ec \
      'psql -X -q --username "$POSTGRES_USER" --dbname postgres --set=ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS \"${DROP_DB}\" WITH (FORCE)"'
  else
    as_postgres "PGPORT" psql -X -q -p "$AMBROSIO_DB_PORT" -d postgres --set=ON_ERROR_STOP=1 \
      -c "DROP DATABASE IF EXISTS \"${db}\" WITH (FORCE)"
  fi
}

reset_database() {
  local db="$1" backend="${AMBROSIO_DB_BACKEND:-native}"
  log "${db}: schema history predates the baseline; dropping and recreating the dev database"
  drop_database "$db"
  rm -f "${STATE_DIR}/flyway-${db}.sha256"
  if [[ "$backend" == "docker" ]]; then
    bootstrap_docker_database "$db"
  else
    bootstrap_native_database "$db"
  fi
  wait_for_owner_login "$db"
}

backup_before_migrate() {
  local db="$1" stamp target
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  target="${AMBROSIO_HOME}/backups/${db}-${stamp}.dump"
  mkdir -p "${AMBROSIO_HOME}/backups"
  chmod 700 "${AMBROSIO_HOME}/backups" 2>/dev/null || true
  log "backing up ${db} to ${target} before migrating"
  PGPASSWORD="${AMBROSIO_OWNER_PASSWORD}" pg_dump -h 127.0.0.1 -p "${AMBROSIO_DB_PORT}" \
    -U ambrosio_owner --format=custom --no-owner --file="$target" "$db"
}

# Applies migrations to one database. The application database is backed up first whenever it
# already has schema history, and a failed backup blocks the migration.
migrate_database() {
  local db="$1" backup="$2" runner="$3" fingerprint stamp_file
  if needs_baseline_reset "$db" "$runner"; then
    reset_database "$db"
  fi
  fingerprint="$(migrations_fingerprint "$db")"
  stamp_file="${STATE_DIR}/flyway-${db}.sha256"
  if [[ -f "$stamp_file" && "$(cat "$stamp_file")" == "$fingerprint" ]] && has_schema_history "$db"; then
    log "${db}: migrations already applied"
    return 0
  fi
  if [[ "$backup" == "backup" ]] && has_schema_history "$db"; then
    backup_before_migrate "$db"
  fi
  log "${db}: running flyway migrate"
  local logfile="/tmp/ambrosio-flyway-${db}.log"
  if ! "$runner" "$db" migrate >"$logfile" 2>&1; then
    log "${db}: flyway migrate failed; see ${logfile}" >&2
    tail -40 "$logfile" >&2
    return 1
  fi
  mkdir -p "$STATE_DIR"
  printf '%s\n' "$fingerprint" >"$stamp_file"
}

native_flyway() {
  local db="$1" command="$2"
  FLYWAY_URL="jdbc:postgresql://127.0.0.1:${AMBROSIO_DB_PORT}/${db}" \
    FLYWAY_USER=ambrosio_owner \
    FLYWAY_PASSWORD="${AMBROSIO_OWNER_PASSWORD}" \
    flyway -configFiles="${repo_root}/db/flyway.toml" \
    -locations="filesystem:${repo_root}/db/migrations" "$command"
}

docker_flyway() {
  local db="$1" command="$2"
  FLYWAY_URL="jdbc:postgresql://127.0.0.1:${AMBROSIO_DB_PORT}/${db}" \
    FLYWAY_USER=ambrosio_owner \
    FLYWAY_PASSWORD="${AMBROSIO_OWNER_PASSWORD}" \
    docker run --rm --network host \
    -v "${repo_root}/db/flyway.toml:/flyway/conf/flyway.toml:ro" \
    -v "${repo_root}/db/migrations:/flyway/sql:ro" \
    -e FLYWAY_CONFIG_FILES=/flyway/conf/flyway.toml \
    -e FLYWAY_URL -e FLYWAY_USER -e FLYWAY_PASSWORD -e REDGATE_DISABLE_TELEMETRY \
    flyway/flyway:11-alpine "$command"
}

ensure_native_cluster() {
  if ! command -v pg_lsclusters >/dev/null 2>&1 || [[ ! -x "/usr/lib/postgresql/${PG_MAJOR}/bin/postgres" ]]; then
    log "PostgreSQL ${PG_MAJOR} is not installed; run .cursor/cloud-agent-install.sh first" >&2
    return 1
  fi
  as_root install -d -o postgres -g postgres -m 2775 /var/run/postgresql

  if ! pg_lsclusters --no-header 2>/dev/null | awk '{print $1"/"$2}' | grep -qx "${PG_MAJOR}/${PG_CLUSTER}"; then
    log "creating PostgreSQL ${PG_MAJOR} cluster ${PG_CLUSTER} on 127.0.0.1:${AMBROSIO_DB_PORT}"
    as_root pg_createcluster "$PG_MAJOR" "$PG_CLUSTER" --port "$AMBROSIO_DB_PORT" \
      --start-conf manual \
      -- --auth-local=peer --auth-host=scram-sha-256 --encoding=UTF8 >/dev/null
  fi
  local dropin="/etc/postgresql/${PG_MAJOR}/${PG_CLUSTER}/conf.d/ambrosio-localhost.conf"
  local wanted="listen_addresses = '127.0.0.1'"
  if [[ "$(cat "$dropin" 2>/dev/null)" != "$wanted" ]]; then
    printf '%s\n' "$wanted" | as_root tee "$dropin" >/dev/null
    as_root pg_ctlcluster "$PG_MAJOR" "$PG_CLUSTER" stop >/dev/null 2>&1 || true
  fi

  local port
  port="$(pg_lsclusters --no-header | awk -v v="$PG_MAJOR" -v c="$PG_CLUSTER" '$1==v && $2==c {print $3}')"
  if [[ "$port" != "$AMBROSIO_DB_PORT" ]]; then
    log "moving cluster ${PG_CLUSTER} from port ${port} to ${AMBROSIO_DB_PORT}"
    as_root pg_conftool "$PG_MAJOR" "$PG_CLUSTER" set port "$AMBROSIO_DB_PORT"
    as_root pg_ctlcluster "$PG_MAJOR" "$PG_CLUSTER" stop >/dev/null 2>&1 || true
  fi

  if ! pg_lsclusters --no-header | awk -v v="$PG_MAJOR" -v c="$PG_CLUSTER" '$1==v && $2==c {print $4}' | grep -qx online; then
    log "starting PostgreSQL ${PG_MAJOR}/${PG_CLUSTER}"
    as_root pg_ctlcluster "$PG_MAJOR" "$PG_CLUSTER" start
  fi

  local deadline=$((SECONDS + 60))
  until pg_isready -q -h 127.0.0.1 -p "$AMBROSIO_DB_PORT"; do
    if ((SECONDS >= deadline)); then
      log "PostgreSQL did not become ready in time" >&2
      return 1
    fi
    sleep 1
  done
}

# Creates the database if needed, then applies the same role and extension bootstrap that the
# PostgreSQL container runs on first start.
bootstrap_native_database() {
  local db="$1"
  local keep="PGPORT,PGOPTIONS,POSTGRES_USER,POSTGRES_DB,AMBROSIO_OWNER_PASSWORD,AMBROSIO_APP_PASSWORD,AMBROSIO_SQL_RO_PASSWORD"
  as_postgres "$keep" psql -X -q -p "$AMBROSIO_DB_PORT" -d postgres --set=ON_ERROR_STOP=1 \
    --set=db_name="$db" <<'SQL'
SELECT format('CREATE DATABASE %I ENCODING ''UTF8'' TEMPLATE template0', :'db_name')
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'db_name')
\gexec
SQL
  local script
  for script in "${INITDB_DIR}/01-roles.sh" "${INITDB_DIR}/02-extensions.sh"; do
    PGPORT="$AMBROSIO_DB_PORT" PGOPTIONS="-c client_min_messages=warning" \
      POSTGRES_USER=postgres POSTGRES_DB="$db" \
      as_postgres "$keep" bash "$script" >/dev/null
  done
}

ensure_docker() {
  if docker info >/dev/null 2>&1; then
    return 0
  fi
  if command -v sudo >/dev/null 2>&1; then
    if ! pgrep -x dockerd >/dev/null 2>&1; then
      sudo mkdir -p /etc/docker
      if [[ ! -f /etc/docker/daemon.json ]]; then
        printf '%s\n' '{"storage-driver":"fuse-overlayfs"}' | sudo tee /etc/docker/daemon.json >/dev/null
      fi
      sudo dockerd >/tmp/dockerd.log 2>&1 &
      for _ in $(seq 1 60); do
        if sudo docker info >/dev/null 2>&1; then
          break
        fi
        sleep 1
      done
    fi
    if [[ -S /var/run/docker.sock ]]; then
      sudo chmod 666 /var/run/docker.sock 2>/dev/null || true
    fi
  fi
  docker info >/dev/null 2>&1
}

bootstrap_docker_database() {
  docker compose exec -T -e POSTGRES_DB="$1" postgres bash -ec '
    psql -X -q --username "$POSTGRES_USER" --dbname postgres --set=ON_ERROR_STOP=1 \
      --set=db_name="$POSTGRES_DB" <<'"'"'SQL'"'"'
SELECT format('"'"'CREATE DATABASE %I'"'"', :'"'"'db_name'"'"')
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'"'"'db_name'"'"')
\gexec
SQL
    bash /docker-entrypoint-initdb.d/01-roles.sh >/dev/null
    bash /docker-entrypoint-initdb.d/02-extensions.sh >/dev/null
  '
}

ensure_env_file
load_env

backend="${AMBROSIO_DB_BACKEND:-native}"
case "$backend" in
  native)
    ensure_native_cluster
    bootstrap_native_database "$AMBROSIO_DB_NAME"
    bootstrap_native_database "$AMBROSIO_TEST_DB_NAME"
    wait_for_owner_login "$AMBROSIO_DB_NAME"
    migrate_database "$AMBROSIO_DB_NAME" backup native_flyway
    migrate_database "$AMBROSIO_TEST_DB_NAME" no-backup native_flyway
    ;;
  docker)
    ensure_docker
    docker compose up -d postgres
    wait_for_owner_login "$AMBROSIO_DB_NAME"
    bootstrap_docker_database "$AMBROSIO_TEST_DB_NAME"
    migrate_database "$AMBROSIO_DB_NAME" backup docker_flyway
    migrate_database "$AMBROSIO_TEST_DB_NAME" no-backup docker_flyway
    ;;
  *)
    log "unknown AMBROSIO_DB_BACKEND '${backend}' (expected native or docker)" >&2
    exit 1
    ;;
esac

log "PostgreSQL ready on 127.0.0.1:${AMBROSIO_DB_PORT} (${AMBROSIO_DB_NAME}, ${AMBROSIO_TEST_DB_NAME})"
