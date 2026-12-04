#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Guard shim installed under the name of a guarded command. It holds no policy: it hands the
# command name and arguments to shim-check.mjs, which applies the shared tool policy. The two
# assignments below are replaced with absolute paths when the cage copies this file.
set -eu
AMBROSIO_SHIM_NODE='__AMBROSIO_SHIM_NODE__'
AMBROSIO_SHIM_RUN_DIR='__AMBROSIO_SHIM_RUN_DIR__'
exec "$AMBROSIO_SHIM_NODE" "$AMBROSIO_SHIM_RUN_DIR/shims/shim-check.mjs" "$(basename "$0")" "$@"
