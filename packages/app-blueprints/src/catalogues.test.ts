// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { describe, expect, it } from 'vitest';

import { CatalogueService } from './catalogues.js';
import {
  InMemoryAgentInstallRepository,
  InMemoryCatalogueRepository,
  ScriptedCatalogueReader,
} from './testing/agents-fakes.js';

const gitSha = 'c'.repeat(40);

const ctx: UseCaseContext = {
  actor: 'human:test.user',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

function buildDeps(toggles: Partial<Record<string, string>> = {}): AppDeps {
  let counter = 0;
  return {
    clock: { now: () => new Date('2026-01-02T12:00:00.000Z') },
    ids: {
      next: () => {
        counter += 1;
        return `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
      },
    },
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    toggles: new StaticToggles(toggles),
    settings: new StaticSettings(),
    logger: newRecordingLogger(),
  };
}

describe('CatalogueService', () => {
  it('sync reads only the pinned ref and lists available agents without installing them', async () => {
    const catalogues = new InMemoryCatalogueRepository();
    const reader = new ScriptedCatalogueReader([
      { agentKey: 'importable-reviewer', version: '1.0.0', status: 'available' },
    ]);
    catalogues.seed({
      id: 'cat-1',
      name: 'team',
      kind: 'team',
      url: 'https://example.com/catalogue.git',
      pinnedRef: 'abc123',
      lastSyncedAt: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const installs = new InMemoryAgentInstallRepository();
    const service = new CatalogueService(buildDeps(), {
      catalogues,
      catalogueReader: reader,
      installs,
    });
    const synced = await service.sync(ctx, 'cat-1');
    expect(synced.ok).toBe(true);
    if (synced.ok) {
      expect(synced.value.entries).toBe(1);
      expect(synced.value.available).toEqual([
        { agentKey: 'importable-reviewer', version: '1.0.0', status: 'available' },
      ]);
    }
    expect(installs.all()).toHaveLength(0);
    expect(reader.calls).toEqual([
      { url: 'https://example.com/catalogue.git', pinnedRef: 'abc123' },
    ]);
  });

  it('registering a team catalogue with agents.catalogue.team off returns toggle_off', async () => {
    const service = new CatalogueService(buildDeps(), {
      catalogues: new InMemoryCatalogueRepository(),
      catalogueReader: new ScriptedCatalogueReader(),
      installs: new InMemoryAgentInstallRepository(),
    });
    const registered = await service.register(ctx, {
      name: 'team catalogue',
      kind: 'team',
      url: 'https://example.com/catalogue.git',
      pinnedRef: gitSha,
    });
    expect(registered.ok).toBe(false);
    if (!registered.ok) {
      expect(registered.error.code).toBe('toggle_off');
    }
  });

  it('rejects a branch name as the pinned ref whatever the catalogue url looks like', async () => {
    const service = new CatalogueService(buildDeps({ 'agents.catalogue.team': 'on' }), {
      catalogues: new InMemoryCatalogueRepository(),
      catalogueReader: new ScriptedCatalogueReader(),
      installs: new InMemoryAgentInstallRepository(),
    });
    for (const url of ['https://example.com/catalogue', 'https://example.com/catalogue.git']) {
      const registered = await service.register(ctx, {
        name: 'team',
        kind: 'team',
        url,
        pinnedRef: 'main',
      });
      expect(registered.ok).toBe(false);
      if (!registered.ok) {
        expect(registered.error.code).toBe('validation_failed');
      }
    }
    const listed = await service.list(ctx);
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect(listed.value.items).toHaveLength(0);
    }
  });

  it('registers a pinned git catalogue and syncs after registration', async () => {
    const catalogues = new InMemoryCatalogueRepository();
    const reader = new ScriptedCatalogueReader([
      { agentKey: 'importable-reviewer', version: '2.0.0', status: 'available' },
    ]);
    const service = new CatalogueService(buildDeps({ 'agents.catalogue.team': 'on' }), {
      catalogues,
      catalogueReader: reader,
      installs: new InMemoryAgentInstallRepository(),
    });
    const registered = await service.register(ctx, {
      name: 'team',
      kind: 'team',
      url: 'https://example.com/catalogue.git',
      pinnedRef: gitSha,
    });
    expect(registered.ok).toBe(true);
    if (!registered.ok) {
      return;
    }
    expect(registered.value.pinnedRef).toBe(gitSha);
    const synced = await service.sync(ctx, registered.value.id);
    expect(synced.ok).toBe(true);
    if (synced.ok) {
      expect(synced.value.available).toEqual([
        { agentKey: 'importable-reviewer', version: '2.0.0', status: 'available' },
      ]);
    }
  });
});
