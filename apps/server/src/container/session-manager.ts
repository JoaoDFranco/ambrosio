// SPDX-License-Identifier: Apache-2.0
import type { Clock, IdGenerator } from '@ambrosio/kernel';

import { createSessionManager, type SessionManager } from '../http/security.js';

export type HttpSessionManagerInput = {
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly randomBytes: (size: number) => Uint8Array;
};

/** The in-memory credential store; workspace bearer tokens are registered as startup creates them. */
export function createHttpSessionManager(input: HttpSessionManagerInput): SessionManager {
  return createSessionManager({ ...input, workspaceTokens: {} });
}
