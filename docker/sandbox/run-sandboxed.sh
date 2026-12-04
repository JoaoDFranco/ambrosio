#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
set -euo pipefail

fail() {
  printf 'run-sandboxed: %s\n' "$*" >&2
  exit 1
}

if [[ $# -lt 2 ]]; then
  fail 'usage: run-sandboxed.sh ABSOLUTE_CHECKOUT_PATH COMMAND [ARG ...]'
fi
checkout_arg=$1
shift
[[ -n "$checkout_arg" ]] || fail 'checkout path is empty'
[[ "$checkout_arg" == /* ]] || fail 'checkout path must be absolute'
[[ -d "$checkout_arg" ]] || fail 'checkout path must be an existing directory'
[[ $# -gt 0 && -n "$1" ]] || fail 'command must not be empty'
command -v docker >/dev/null 2>&1 || fail 'docker is unavailable'
command -v realpath >/dev/null 2>&1 || fail 'realpath is unavailable'
command -v timeout >/dev/null 2>&1 || fail 'timeout is unavailable (install GNU coreutils)'

: "${AMBROSIO_HOME:?AMBROSIO_HOME must be set to the allowed checkout root}"
[[ "$AMBROSIO_HOME" == /* && -d "$AMBROSIO_HOME" ]] || fail 'AMBROSIO_HOME must be an existing absolute directory'
allowed_root=$(realpath -e -- "$AMBROSIO_HOME")
checkout=$(realpath -e -- "$checkout_arg")
case "$checkout" in
  "$allowed_root"|"$allowed_root"/*) ;;
  *) fail 'checkout path is outside AMBROSIO_HOME' ;;
esac

# Default chosen: locally built sandbox image tag.
SANDBOX_IMAGE=${AMBROSIO_SANDBOX_IMAGE:-ambrosio-sandbox:local}
# Default chosen: unprivileged uid matching the Dockerfile USER.
SANDBOX_UID=${AMBROSIO_SANDBOX_UID:-10001}
# Default chosen: unprivileged gid matching the Dockerfile USER.
SANDBOX_GID=${AMBROSIO_SANDBOX_GID:-10001}
# Default chosen: enough processes for a test run, low enough to stop fork bombs.
SANDBOX_PIDS_LIMIT=${AMBROSIO_SANDBOX_PIDS_LIMIT:-128}
# Default chosen: fits typical Node test suites.
SANDBOX_MEMORY=${AMBROSIO_SANDBOX_MEMORY:-1g}
# Default chosen: leaves host CPU for the rest of the stack.
SANDBOX_CPUS=${AMBROSIO_SANDBOX_CPUS:-2}
# Default chosen: small tmpfs for scratch files only.
SANDBOX_TMP_SIZE=${AMBROSIO_SANDBOX_TMP_SIZE:-64m}
# Default chosen: ten minutes bounds a full test run.
SANDBOX_TIMEOUT_SECONDS=${AMBROSIO_SANDBOX_TIMEOUT_SECONDS:-600}

[[ "$SANDBOX_PIDS_LIMIT" =~ ^[1-9][0-9]*$ ]] || fail 'pids limit must be a positive integer'
[[ "$SANDBOX_TIMEOUT_SECONDS" =~ ^[1-9][0-9]*$ ]] || fail 'timeout must be a positive integer number of seconds'
[[ "$SANDBOX_UID" =~ ^[0-9]+$ && "$SANDBOX_GID" =~ ^[0-9]+$ ]] || fail 'sandbox uid and gid must be numeric'

exec timeout --signal=TERM --kill-after=5s "${SANDBOX_TIMEOUT_SECONDS}s" \
  docker run --rm \
  --network none \
  --read-only \
  --cap-drop ALL \
  --security-opt no-new-privileges \
  --user "$SANDBOX_UID:$SANDBOX_GID" \
  --pids-limit "$SANDBOX_PIDS_LIMIT" \
  --memory "$SANDBOX_MEMORY" \
  --cpus "$SANDBOX_CPUS" \
  --tmpfs "/tmp:rw,noexec,nosuid,nodev,size=$SANDBOX_TMP_SIZE" \
  --mount "type=bind,src=$checkout,dst=/work,readonly" \
  "$SANDBOX_IMAGE" "$@"
