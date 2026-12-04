// SPDX-License-Identifier: Apache-2.0
// The supervisor registry file: every workspace, its state and the default slug. Reads validate
// the file against the registry schema; writes are atomic and refused when another writer changed
// the file since the revision the caller read.

import type { VersionedWorkspaceRegistry, WorkspaceRegistryStore } from '@ambrosio/app-platform';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import {
  HOME_FILE_MODE,
  SUPERVISOR_REGISTRY_RELATIVE_PATH,
  WorkspaceRegistrySchema,
  type WorkspaceRegistry,
} from '@ambrosio/schemas';
import { Value } from '@sinclair/typebox/value';
import path from 'node:path';

import type { WorkspaceRegistrySnapshot } from '../startup.js';

import type { RegistryFiles } from './slots.js';

const EMPTY_REGISTRY: WorkspaceRegistry = { version: 1, defaultSlug: null, workspaces: [] };

/** One revision per distinct modification time; a missing file is revision 0. */
function revisionOf(modifiedMs: number | null): number {
  return modifiedMs === null ? 0 : Math.trunc(modifiedMs * 1000);
}

export class FileWorkspaceRegistryStore implements WorkspaceRegistryStore {
  readonly #target: string;
  readonly #files: RegistryFiles;

  constructor(home: string, files: RegistryFiles) {
    this.#target = path.join(home, SUPERVISOR_REGISTRY_RELATIVE_PATH);
    this.#files = files;
  }

  async read(): Promise<Result<VersionedWorkspaceRegistry>> {
    const text = await this.#files.readText(this.#target);
    if (!text.ok) {
      return text;
    }
    if (text.value === null) {
      return ok({ registry: EMPTY_REGISTRY, revision: 0 });
    }
    const modified = await this.#files.modifiedMs(this.#target);
    if (!modified.ok) {
      return modified;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text.value);
    } catch (cause) {
      return err(
        appError('invariant_violated', 'The workspace registry file is not valid JSON', {}, cause),
      );
    }
    if (!Value.Check(WorkspaceRegistrySchema, parsed)) {
      return err(
        appError('invariant_violated', 'The workspace registry file does not match its schema'),
      );
    }
    return ok({ registry: parsed, revision: revisionOf(modified.value) });
  }

  async write(next: WorkspaceRegistry, expectedRevision: number): Promise<Result<void>> {
    if (!Value.Check(WorkspaceRegistrySchema, next)) {
      return err(appError('validation_failed', 'The workspace registry does not match its schema'));
    }
    const modified = await this.#files.modifiedMs(this.#target);
    if (!modified.ok) {
      return modified;
    }
    if (revisionOf(modified.value) !== expectedRevision) {
      return err(
        appError('conflict', 'The workspace registry changed since it was read', {
          expectedRevision,
        }),
      );
    }
    return this.#files.writeAtomic(
      this.#target,
      `${JSON.stringify(next, null, 2)}\n`,
      HOME_FILE_MODE,
    );
  }
}

/** The slug listing startup checks need, read from the registry store. */
export async function listRegisteredWorkspaces(
  store: WorkspaceRegistryStore,
): Promise<Result<WorkspaceRegistrySnapshot>> {
  const snapshot = await store.read();
  if (!snapshot.ok) {
    return snapshot;
  }
  const { registry } = snapshot.value;
  return ok({
    defaultSlug: registry.defaultSlug,
    slugs: registry.workspaces
      .filter((entry) => entry.state !== 'archived')
      .map((entry) => entry.slug),
  });
}
