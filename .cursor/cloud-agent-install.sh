#!/usr/bin/env bash
# Provision a Cloud Agent VM (Ubuntu) natively: PostgreSQL 17 + pgvector, Flyway 11 and pnpm
# dependencies. Docker is not required. Every step is idempotent and skips quickly when the
# snapshot already contains its result.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

PG_MAJOR="${AMBROSIO_PG_MAJOR:-17}"
FLYWAY_VERSION="11.20.3"
FLYWAY_SHA256="483db06ec3a09f63e8a1a6b70b7f95622fd87835c0d11504828399bafc5d30eb"
FLYWAY_URL="https://download.red-gate.com/maven/release/com/redgate/flyway/flyway-commandline/${FLYWAY_VERSION}/flyway-commandline-${FLYWAY_VERSION}.tar.gz"
LOCAL_BIN="${HOME}/.local/bin"
FLYWAY_HOME="${HOME}/.local/share/flyway/flyway-${FLYWAY_VERSION}"

log() { printf '[cloud-agent-install] %s\n' "$*"; }

as_root() {
  if [[ "$(id -u)" -eq 0 ]]; then
    "$@"
  elif command -v sudo >/dev/null 2>&1; then
    sudo "$@"
  else
    log "root access is required for: $*" >&2
    return 1
  fi
}

ensure_path_profile() {
  mkdir -p "$LOCAL_BIN"
  local marker='# ambrosio-cloud-agent-path'
  local block
  block="$(cat <<EOF
${marker}
case ":\${PATH}:" in *":${LOCAL_BIN}:"*) ;; *) PATH="${LOCAL_BIN}:\${PATH}" ;; esac
export PATH
EOF
)"
  local rc
  for rc in "${HOME}/.profile" "${HOME}/.bashrc" "${HOME}/.zshrc"; do
    [[ -f "$rc" || "$rc" == "${HOME}/.profile" ]] || continue
    if ! grep -qF "$marker" "$rc" 2>/dev/null; then
      printf '\n%s\n' "$block" >>"$rc"
    fi
  done
  case ":${PATH}:" in *":${LOCAL_BIN}:"*) ;; *) export PATH="${LOCAL_BIN}:${PATH}" ;; esac
}

postgres_ready() {
  [[ -x "/usr/lib/postgresql/${PG_MAJOR}/bin/postgres" ]] &&
    [[ -f "/usr/share/postgresql/${PG_MAJOR}/extension/vector.control" ]] &&
    command -v pg_createcluster >/dev/null 2>&1
}

install_postgres() {
  if postgres_ready; then
    log "PostgreSQL ${PG_MAJOR} with pgvector already installed"
    return 0
  fi
  if ! command -v apt-get >/dev/null 2>&1; then
    log "apt-get is unavailable; install PostgreSQL ${PG_MAJOR} with pgvector manually or set AMBROSIO_DB_BACKEND=docker" >&2
    return 1
  fi
  log "installing PostgreSQL ${PG_MAJOR} and pgvector from the PostgreSQL apt repository"
  # Ambrosio creates its own localhost-only cluster; skip the distribution default cluster.
  as_root mkdir -p /etc/postgresql-common/createcluster.d
  printf 'create_main_cluster = false\n' |
    as_root tee /etc/postgresql-common/createcluster.d/ambrosio.conf >/dev/null

  local codename
  codename="$(. /etc/os-release && printf '%s' "${VERSION_CODENAME}")"
  if [[ ! -f /etc/apt/sources.list.d/pgdg.list ]]; then
    as_root install -d /usr/share/postgresql-common/pgdg
    as_root curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
      https://www.postgresql.org/media/keys/ACCC4CF8.asc
    printf 'deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt %s-pgdg main\n' "$codename" |
      as_root tee /etc/apt/sources.list.d/pgdg.list >/dev/null
  fi
  as_root env DEBIAN_FRONTEND=noninteractive apt-get update -qq
  as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
    "postgresql-${PG_MAJOR}" "postgresql-${PG_MAJOR}-pgvector" "postgresql-client-${PG_MAJOR}"
  postgres_ready
}

install_flyway() {
  if [[ -x "${FLYWAY_HOME}/flyway" ]]; then
    log "Flyway ${FLYWAY_VERSION} already installed"
  else
    if ! command -v java >/dev/null 2>&1; then
      as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends openjdk-21-jre-headless
    fi
    log "installing Flyway ${FLYWAY_VERSION}"
    local tmp
    tmp="$(mktemp -d)"
    curl -fsSL -o "${tmp}/flyway.tar.gz" "$FLYWAY_URL"
    printf '%s  %s\n' "$FLYWAY_SHA256" "${tmp}/flyway.tar.gz" | sha256sum --check --quiet
    mkdir -p "$(dirname "$FLYWAY_HOME")"
    tar -xzf "${tmp}/flyway.tar.gz" -C "$(dirname "$FLYWAY_HOME")"
    rm -rf "$tmp"
    # The tarball bundles a JRE only in platform builds; this build uses the system Java.
    rm -rf "${FLYWAY_HOME}/jre"
  fi
  ln -sfn "${FLYWAY_HOME}/flyway" "${LOCAL_BIN}/flyway"
}

install_node_dependencies() {
  if ! command -v pnpm >/dev/null 2>&1 || [[ "$(pnpm --version 2>/dev/null)" != "10.11.0" ]]; then
    corepack enable
    corepack prepare pnpm@10.11.0 --activate
  else
    corepack enable 2>/dev/null || true
  fi
  pnpm install --frozen-lockfile

  local esbuild_install
  esbuild_install="$(find "$repo_root/node_modules/.pnpm" -path '*/node_modules/esbuild/install.js' 2>/dev/null | head -1)"
  if [[ -n "${esbuild_install}" ]]; then
    node "$esbuild_install"
  fi
}

ensure_path_profile
mkdir -p "${HOME}/.ambrosio/backups" "${HOME}/.ambrosio/logs"
chmod 700 "${HOME}/.ambrosio" "${HOME}/.ambrosio/backups" 2>/dev/null || true

if [[ "${AMBROSIO_DB_BACKEND:-native}" == "docker" ]]; then
  if ! command -v docker >/dev/null 2>&1; then
    log "AMBROSIO_DB_BACKEND=docker but the Docker CLI is not installed" >&2
    exit 1
  fi
  log "AMBROSIO_DB_BACKEND=docker: skipping native PostgreSQL and Flyway"
  if ! command -v psql >/dev/null 2>&1; then
    as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq postgresql-client
  fi
else
  install_postgres
  install_flyway
fi

install_node_dependencies
log "done"
