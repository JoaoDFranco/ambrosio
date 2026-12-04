// SPDX-License-Identifier: Apache-2.0
// Bearer and browser-exchange credentials of a workspace: minting, persisting and registering them
// with the in-memory session manager.

import { checkSchemaVersion } from '@ambrosio/adapters/postgres';
import { err, ok, type Result } from '@ambrosio/kernel';
import { BROWSER_EXCHANGE_TOKEN_FILE, HOME_FILE_MODE, WORKSPACES_DIR } from '@ambrosio/schemas';
import path from 'node:path';

import type { SessionManager } from '../http/security.js';
import { SESSION_TOKEN_BYTES } from '../startup.js';

import type { AdapterSlots } from './slots.js';
import type { WorkspacePools } from './pools.js';

export type SessionSupportInput = {
  readonly home: string;
  readonly slots: Pick<AdapterSlots, 'files' | 'randomBytes'>;
  readonly sessionManager: SessionManager;
  readonly services: (slug: string) => Promise<Result<{ readonly pools: WorkspacePools }>>;
};

export type SessionSupport = {
  /** Writes a fresh bearer token file for the workspace and registers it; returns the token. */
  provisionSessionToken(slug: string): Promise<Result<string>>;
  /** Writes a single-use browser exchange token to the protected home file. */
  writeExchangeFile(slug: string): Promise<Result<void>>;
  /** The schema version recorded in the workspace database. */
  schemaVersionOf(slug: string): Promise<Result<string>>;
  realpath(target: string): Promise<Result<string>>;
};

export function createSessionSupport(input: SessionSupportInput): SessionSupport {
  return {
    async provisionSessionToken(slug) {
      const token = Buffer.from(input.slots.randomBytes(SESSION_TOKEN_BYTES)).toString('base64url');
      const written = await input.slots.files.writeAtomic(
        path.join(input.home, WORKSPACES_DIR, slug, 'session-token'),
        `${token}\n`,
        HOME_FILE_MODE,
      );
      if (!written.ok) {
        return written;
      }
      input.sessionManager.registerWorkspace(slug, token);
      return ok(token);
    },
    async writeExchangeFile(slug) {
      const minted = input.sessionManager.mintExchangeToken(slug);
      return input.slots.files.writeAtomic(
        path.join(input.home, BROWSER_EXCHANGE_TOKEN_FILE),
        `${minted.token}\n`,
        HOME_FILE_MODE,
      );
    },
    async schemaVersionOf(slug) {
      const services = await input.services(slug);
      if (!services.ok) {
        return services;
      }
      const status = await checkSchemaVersion(services.value.pools.databases.app);
      return status.ok ? ok(status.value.version) : err(status.error);
    },
    realpath: (target) => input.slots.files.realpath(target),
  };
}
