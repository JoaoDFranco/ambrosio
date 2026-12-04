// SPDX-License-Identifier: Apache-2.0
// In-memory fakes for pack and settings ports.

import type { AppError } from '@ambrosio/kernel';
import { appError, canonicalJson, ok, sha256Hex, type Result } from '@ambrosio/kernel';
import type { UseCaseContext } from '@ambrosio/app-kit';

import { validatePackManifest } from '@ambrosio/domain-packs';

import type {
  PackInstallInsert,
  PackInstallRepository,
  PackInstallRow,
  PackSource,
  SettingRepository,
  SettingRow,
  WorkspacePackLoad,
} from '../ports/packs';

/** Installs each valid pack at its content hash and marks it trusted (for tests that need hook trust). */
export async function seedTrustedPackInstallsForWorkspace(
  workspaceId: string,
  repo: InMemoryPackInstallRepository,
  loads: readonly WorkspacePackLoad[],
): Promise<void> {
  for (const load of loads) {
    const manifestResult = validatePackManifest(load.manifestRaw);
    if (!manifestResult.ok) {
      continue;
    }
    const manifest = manifestResult.value;
    const computed = `sha256:${sha256Hex(canonicalJson({ manifest: load.manifestRaw, files: load.files }))}`;
    const inserted = await repo.insert(workspaceId, {
      packId: manifest.metadata.id,
      version: manifest.metadata.version,
      source: load.source,
      declaredHash: computed,
      computedHash: computed,
    });
    if (!inserted.ok) {
      throw new Error(inserted.error.message);
    }
    const trusted = await repo.setTrusted(
      workspaceId,
      manifest.metadata.id,
      manifest.metadata.version,
      computed,
      'seed:trusted-install',
      new Date(0),
    );
    if (!trusted.ok) {
      throw new Error(trusted.error.message);
    }
  }
}

export class InMemoryPackSource implements PackSource {
  public loads: WorkspacePackLoad[] = [];

  constructor(loads: readonly WorkspacePackLoad[] = []) {
    this.loads = [...loads];
  }

  loadWorkspacePacks(ctx: UseCaseContext): Promise<Result<readonly WorkspacePackLoad[], AppError>> {
    void ctx;
    return Promise.resolve(ok(Object.freeze([...this.loads])));
  }
}

type InstallKey = `${string}@${string}`;

export class InMemoryPackInstallRepository implements PackInstallRepository {
  private readonly rows = new Map<string, Map<InstallKey, PackInstallRow>>();

  private key(packId: string, version: string): InstallKey {
    return `${packId}@${version}`;
  }

  findByPackAndVersion(
    workspaceId: string,
    packId: string,
    version: string,
  ): Promise<Result<PackInstallRow | null, AppError>> {
    const row = this.rows.get(workspaceId)?.get(this.key(packId, version));
    return Promise.resolve(ok(row ?? null));
  }

  insert(workspaceId: string, row: PackInstallInsert): Promise<Result<void, AppError>> {
    let map = this.rows.get(workspaceId);
    if (map === undefined) {
      map = new Map();
      this.rows.set(workspaceId, map);
    }
    const k = this.key(row.packId, row.version);
    const existing = map.get(k);
    if (existing !== undefined) {
      if (existing.contentHash === row.computedHash) {
        return Promise.resolve(ok(undefined));
      }
      return Promise.resolve({
        ok: false,
        error: appError('conflict', 'Pack version already installed with a different hash'),
      });
    }
    map.set(k, {
      packId: row.packId,
      version: row.version,
      source: row.source,
      contentHash: row.computedHash,
      trusted: false,
      installedAt: new Date(0),
      trustedAt: null,
      trustedBy: null,
    });
    return Promise.resolve(ok(undefined));
  }

  setTrusted(
    workspaceId: string,
    packId: string,
    version: string,
    contentHash: string,
    trustedBy: string,
    trustedAt: Date,
  ): Promise<Result<void, AppError>> {
    const map = this.rows.get(workspaceId);
    const row = map?.get(this.key(packId, version));
    if (row === undefined || map === undefined) {
      return Promise.resolve({ ok: false, error: appError('not_found', 'Pack install not found') });
    }
    if (row.contentHash !== contentHash) {
      return Promise.resolve({
        ok: false,
        error: appError('validation_failed', 'Hash does not match installed pack'),
      });
    }
    map.set(this.key(packId, version), {
      ...row,
      trusted: true,
      trustedAt,
      trustedBy,
    });
    return Promise.resolve(ok(undefined));
  }
}

export class InMemorySettingRepository implements SettingRepository {
  private readonly rows = new Map<string, SettingRow[]>();

  /** Replaces all rows for a workspace (test harness and fakes only). */
  replaceWorkspaceRows(workspaceId: string, rows: readonly SettingRow[]): void {
    this.rows.set(workspaceId, [...rows]);
  }

  listForWorkspace(workspaceId: string): Promise<Result<readonly SettingRow[], AppError>> {
    const list = this.rows.get(workspaceId) ?? [];
    return Promise.resolve(ok(Object.freeze([...list])));
  }

  upsertPersonal(
    workspaceId: string,
    key: string,
    value: unknown,
  ): Promise<Result<void, AppError>> {
    const list = [...(this.rows.get(workspaceId) ?? [])];
    const next = list.filter((row) => row.key !== key);
    next.push({ key, value, setByLayer: 'personal' });
    this.rows.set(workspaceId, next);
    return Promise.resolve(ok(undefined));
  }
}
