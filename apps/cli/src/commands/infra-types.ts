// SPDX-License-Identifier: Apache-2.0
/** Shared types for local infrastructure CLI commands (Compose, restore, health probes). */

import type { AppError } from '@ambrosio/kernel';
import type { HealthResponse } from '@ambrosio/schemas';

export type ComposeContext = {
  readonly composeFile: string;
  readonly composeDir: string;
  /** Ambrosio checkout root; required only when starting the server. */
  readonly repoRoot?: string;
};

export type SafetyBackupResult = {
  readonly path: string;
  readonly remoteCleanupWarning?: string;
};

export type PublicHealthProbe =
  | { readonly kind: 'ok'; readonly value: HealthResponse }
  | { readonly kind: 'unreachable' }
  | { readonly kind: 'configuration_error'; readonly error: AppError }
  | { readonly kind: 'reachable'; readonly httpStatus?: number; readonly error: AppError };
