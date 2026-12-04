// SPDX-License-Identifier: Apache-2.0
// Agent catalogue registration and read-only sync.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  clampLimit,
  appError,
  isPayloadHash,
  type AppError,
  type Page,
  type Result,
  err,
  ok,
} from '@ambrosio/kernel';

import type {
  AgentListQuery,
  AgentPorts,
  CatalogueRow,
  CatalogueSyncEntry,
  RegisterCatalogueInput,
} from './ports/agents.js';

const GIT_SHA_PATTERN = /^[0-9a-f]{40}$/;

export type CatalogueSyncResult = {
  readonly id: string;
  readonly syncedAt: string;
  readonly entries: number;
  readonly available: readonly CatalogueSyncEntry[];
};

export class CatalogueService {
  private readonly deps: AppDeps;
  private readonly ports: Pick<AgentPorts, 'catalogues' | 'catalogueReader' | 'installs'>;

  constructor(
    deps: AppDeps,
    ports: Pick<AgentPorts, 'catalogues' | 'catalogueReader' | 'installs'>,
  ) {
    this.deps = deps;
    this.ports = ports;
  }

  async list(
    ctx: UseCaseContext,
    page: AgentListQuery = {},
  ): Promise<Result<Page<CatalogueRow>, AppError>> {
    void ctx;
    return this.deps.uow.read((tx) =>
      this.ports.catalogues.list(tx, { ...page, limit: clampLimit(page.limit) }),
    );
  }

  async register(
    ctx: UseCaseContext,
    input: RegisterCatalogueInput,
  ): Promise<Result<CatalogueRow, AppError>> {
    if (input.kind === 'team' && !this.deps.toggles.isOn('agents.catalogue.team')) {
      return err(appError('toggle_off', 'team catalogue registration is disabled'));
    }

    const pinnedRef = input.pinnedRef ?? null;
    if (pinnedRef !== null && !GIT_SHA_PATTERN.test(pinnedRef) && !isPayloadHash(pinnedRef)) {
      return err(
        appError(
          'validation_failed',
          'catalogue pinned ref must be a 40-character commit or a content hash',
        ),
      );
    }

    const id = this.deps.ids.next();
    const now = this.deps.clock.now().toISOString();
    const row: CatalogueRow = Object.freeze({
      id,
      name: input.name,
      kind: input.kind,
      url: input.url,
      pinnedRef,
      lastSyncedAt: null,
      updatedAt: now,
    });

    return this.deps.uow.run(async (tx) => {
      const inserted = await this.ports.catalogues.insert(tx, row);
      if (!inserted.ok) {
        return inserted;
      }
      return ok(row);
    });
  }

  async sync(ctx: UseCaseContext, id: string): Promise<Result<CatalogueSyncResult, AppError>> {
    const loaded = await this.deps.uow.read((tx) => this.ports.catalogues.get(tx, id));
    if (!loaded.ok) {
      return loaded;
    }
    if (loaded.value === null) {
      return err(appError('not_found', 'catalogue not found'));
    }
    if (loaded.value.pinnedRef === null || loaded.value.pinnedRef.length === 0) {
      return err(appError('precondition_failed', 'catalogue has no pinned ref'));
    }

    const entries = await this.ports.catalogueReader.readAtRef(
      ctx,
      loaded.value.url,
      loaded.value.pinnedRef,
    );
    if (!entries.ok) {
      return entries;
    }

    const syncedAt = this.deps.clock.now().toISOString();
    const updated = await this.deps.uow.run((tx) =>
      this.ports.catalogues.updateSync(tx, id, { lastSyncedAt: syncedAt }),
    );
    if (!updated.ok) {
      return updated;
    }

    const available: CatalogueSyncEntry[] = [];
    for (const entry of entries.value) {
      const installed = await this.deps.uow.read((tx) =>
        this.ports.installs.get(tx, entry.agentKey, entry.version),
      );
      if (!installed.ok) {
        return installed;
      }
      if (installed.value === null) {
        available.push(entry);
      }
    }

    return ok(
      Object.freeze({
        id,
        syncedAt,
        entries: available.length,
        available: Object.freeze(available),
      }),
    );
  }
}
