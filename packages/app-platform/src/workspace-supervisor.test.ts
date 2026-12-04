// SPDX-License-Identifier: Apache-2.0
import { StaticToggles, newRecordingLogger } from '@ambrosio/app-kit/testing';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import type { WorkspaceRegistry, WorkspaceSlug } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import {
  WorkspaceSupervisor,
  type VersionedWorkspaceRegistry,
  type WorkspacePoolHandle,
} from './workspace-supervisor';

class MutableClock {
  private ms = Date.parse('2026-01-01T00:00:00.000Z');
  now(): Date {
    return new Date(this.ms);
  }
  advanceMinutes(minutes: number): void {
    this.ms += minutes * 60_000;
  }
}

class MemoryRegistry {
  registry: WorkspaceRegistry = { version: 1, defaultSlug: null, workspaces: [] };
  revision = 0;
  read(): Promise<Result<VersionedWorkspaceRegistry>> {
    return Promise.resolve(ok({ registry: this.registry, revision: this.revision }));
  }
  write(next: WorkspaceRegistry, expectedRevision: number): Promise<Result<void>> {
    if (expectedRevision !== this.revision) {
      return Promise.resolve(err(appError('stale', 'revision changed')));
    }
    this.registry = next;
    this.revision += 1;
    return Promise.resolve(ok(undefined));
  }
}

class FakePools {
  opens: string[] = [];
  closes: string[] = [];
  open(slug: WorkspaceSlug): Promise<Result<WorkspacePoolHandle>> {
    this.opens.push(slug);
    const handle: WorkspacePoolHandle = {
      slug,
      close: () => {
        this.closes.push(slug);
        return Promise.resolve(ok(undefined));
      },
    };
    return new Promise((resolve) => setTimeout(() => resolve(ok(handle)), 0));
  }
}

async function setup(
  options: { concurrent?: boolean; slugs?: readonly string[]; max?: number } = {},
) {
  const clock = new MutableClock();
  const registry = new MemoryRegistry();
  const pools = new FakePools();
  const provisioned: string[] = [];
  const supervisor = new WorkspaceSupervisor(
    {
      clock,
      ids: { next: () => 'id' },
      logger: newRecordingLogger(),
      toggles: new StaticToggles({
        'supervisor.concurrentWorkspaces': options.concurrent === false ? 'off' : 'on',
      }),
    },
    {
      registry,
      provisioner: {
        provision: (slug) => {
          provisioned.push(slug);
          return Promise.resolve(ok({ database: `db_${slug}`, root: `/r/${slug}` }));
        },
        migrate: () => Promise.resolve(ok(undefined)),
      },
      pools,
    },
    { home: '/home/amb', ...(options.max === undefined ? {} : { maxActivePools: options.max }) },
  );
  for (const slug of options.slugs ?? ['ws-oss', 'ws-client']) {
    const created = await supervisor.init({ slug, displayName: slug });
    if (!created.ok) throw new Error(`init failed for ${slug}`);
  }
  return { supervisor, clock, registry, pools, provisioned };
}

describe('WorkspaceSupervisor', () => {
  it('returns each handle only for its own slug', async () => {
    const { supervisor } = await setup();
    const oss = await supervisor.acquire('ws-oss');
    const client = await supervisor.acquire('ws-client');
    expect(oss.ok && oss.value.slug).toBe('ws-oss');
    expect(client.ok && client.value.slug).toBe('ws-client');
  });

  it('records isolation names for a new workspace and makes the first one the default', async () => {
    const { supervisor, registry } = await setup();
    const entry = registry.registry.workspaces[0];
    expect(entry?.databaseName).toBe('ambrosio_ws_ws_oss');
    expect(entry?.root).toBe('/home/amb/workspaces/ws-oss');
    expect(entry?.keychainPrefix).toBe('com.ambrosio.ws.ws-oss');
    expect(registry.registry.defaultSlug).toBe('ws-oss');
    const slug = await supervisor.defaultSlug();
    expect(slug.ok && slug.value).toBe('ws-oss');
  });

  it('hibernates the least-recently-used idle pool when a fourth workspace is acquired', async () => {
    const { supervisor, clock, pools } = await setup({ slugs: ['ws-a', 'ws-b', 'ws-c', 'ws-d'] });
    for (const slug of ['ws-a', 'ws-b', 'ws-c']) {
      const handle = await supervisor.acquire(slug);
      clock.advanceMinutes(1);
      supervisor.release(slug);
      expect(handle.ok).toBe(true);
    }
    const fourth = await supervisor.acquire('ws-d');
    expect(fourth.ok).toBe(true);
    expect(pools.closes).toEqual(['ws-a']);
  });

  it('returns unavailable when every pool is in use at the cap', async () => {
    const { supervisor } = await setup({ slugs: ['ws-a', 'ws-b', 'ws-c', 'ws-d'] });
    for (const slug of ['ws-a', 'ws-b', 'ws-c']) {
      await supervisor.acquire(slug);
    }
    const fourth = await supervisor.acquire('ws-d');
    expect(fourth.ok).toBe(false);
    if (!fourth.ok) {
      expect(fourth.error.code).toBe('unavailable');
      expect(fourth.error.details).toEqual({ reason: 'max_active_pools', maxActivePools: 3 });
    }
  });

  it('opens a pool once for concurrent acquires of the same workspace', async () => {
    const { supervisor, pools } = await setup();
    const results = await Promise.all([
      supervisor.acquire('ws-oss'),
      supervisor.acquire('ws-oss'),
      supervisor.acquire('ws-oss'),
    ]);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(pools.opens).toEqual(['ws-oss']);
  });

  it('hibernates after 20 idle minutes, calls the hook and wakes on the next acquire', async () => {
    const { supervisor, clock, pools } = await setup();
    const before: string[] = [];
    const activated: string[] = [];
    supervisor.hooks({
      onBeforeHibernate: (handle) => {
        before.push(handle.slug);
        return Promise.resolve();
      },
      onActivated: (handle) => {
        activated.push(handle.slug);
        return Promise.resolve();
      },
    });
    await supervisor.acquire('ws-oss');
    supervisor.release('ws-oss');
    clock.advanceMinutes(19);
    expect((await supervisor.sweepIdle()).ok && (await supervisor.sweepIdle()).ok).toBe(true);
    expect(pools.closes).toEqual([]);
    clock.advanceMinutes(1);
    const swept = await supervisor.sweepIdle();
    expect(swept.ok && swept.value).toEqual(['ws-oss']);
    expect(before).toEqual(['ws-oss']);
    await supervisor.acquire('ws-oss');
    expect(pools.opens).toEqual(['ws-oss', 'ws-oss']);
    expect(activated).toEqual(['ws-oss', 'ws-oss']);
  });

  it('does not hibernate a pool that is still leased', async () => {
    const { supervisor, clock } = await setup();
    await supervisor.acquire('ws-oss');
    clock.advanceMinutes(60);
    const swept = await supervisor.sweepIdle();
    expect(swept.ok && swept.value).toEqual([]);
  });

  it('does not lease a pool that is closing and opens a fresh one for an acquire during onBeforeHibernate', async () => {
    const { supervisor, clock, pools } = await setup();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered: () => void = () => undefined;
    const hookEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    supervisor.hooks({
      onBeforeHibernate: async () => {
        entered();
        await gate;
      },
    });
    const first = await supervisor.acquire('ws-oss');
    supervisor.release('ws-oss');
    clock.advanceMinutes(30);
    const sweeping = supervisor.sweepIdle();
    await hookEntered;
    const racing = supervisor.acquire('ws-oss');
    release();
    const swept = await sweeping;
    const second = await racing;
    expect(swept.ok && swept.value).toEqual(['ws-oss']);
    expect(pools.closes).toEqual(['ws-oss']);
    expect(pools.opens).toEqual(['ws-oss', 'ws-oss']);
    expect(first.ok && second.ok && second.value !== first.value).toBe(true);
    const listed = await supervisor.list();
    expect(listed.ok && listed.value.find((row) => row.slug === 'ws-oss')?.state).toBe('active');
  });

  it('swaps the active workspace in single mode', async () => {
    const { supervisor, pools } = await setup({ concurrent: false });
    await supervisor.acquire('ws-oss');
    supervisor.release('ws-oss');
    await supervisor.acquire('ws-client');
    expect(pools.closes).toEqual(['ws-oss']);
    const listed = await supervisor.list();
    expect(listed.ok && listed.value.map((row) => [row.slug, row.state])).toEqual([
      ['ws-oss', 'hibernated'],
      ['ws-client', 'active'],
    ]);
  });

  it('refuses to swap out a leased pool in single mode', async () => {
    const { supervisor, pools } = await setup({ concurrent: false });
    await supervisor.acquire('ws-oss');
    const other = await supervisor.acquire('ws-client');
    expect(other.ok).toBe(false);
    if (!other.ok) expect(other.error.code).toBe('unavailable');
    expect(pools.closes).toEqual([]);
  });

  it('returns conflict when a repository realpath belongs to another workspace', async () => {
    const { supervisor } = await setup();
    expect((await supervisor.registerRepo({ slug: 'ws-oss', realpath: '/work/shared' })).ok).toBe(
      true,
    );
    const collision = await supervisor.registerRepo({
      slug: 'ws-client',
      realpath: '/work/shared/',
    });
    expect(collision.ok).toBe(false);
    if (!collision.ok) expect(collision.error.code).toBe('conflict');
  });

  it('returns conflict for a duplicate init', async () => {
    const { supervisor, provisioned } = await setup();
    const again = await supervisor.init({ slug: 'ws-oss', displayName: 'again' });
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.error.code).toBe('conflict');
    expect(provisioned).toEqual(['ws-oss', 'ws-client']);
  });

  it('returns validation_failed for a bad slug', async () => {
    const { supervisor } = await setup();
    const bad = await supervisor.init({ slug: 'Bad Slug', displayName: 'x' });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.code).toBe('validation_failed');
    const acquired = await supervisor.acquire('../x');
    expect(acquired.ok).toBe(false);
  });

  it('returns not_found when acquiring an unknown workspace', async () => {
    const { supervisor } = await setup();
    const result = await supervisor.acquire('ws-missing');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('not_found');
  });

  it('closes every open pool on close', async () => {
    const { supervisor, pools } = await setup();
    await supervisor.acquire('ws-oss');
    await supervisor.acquire('ws-client');
    expect((await supervisor.close()).ok).toBe(true);
    expect([...pools.closes].sort()).toEqual(['ws-client', 'ws-oss']);
  });

  it('setDefault wakes a hibernated workspace and moves the default marker', async () => {
    const { supervisor, registry, pools } = await setup();
    const before = await supervisor.list();
    expect(before.ok && before.value.find((entry) => entry.slug === 'ws-client')?.state).toBe(
      'hibernated',
    );
    const moved = await supervisor.setDefault('ws-client');
    expect(moved.ok).toBe(true);
    expect(registry.registry.defaultSlug).toBe('ws-client');
    expect(pools.opens).toContain('ws-client');
    const after = await supervisor.list();
    const summary = after.ok ? after.value.find((entry) => entry.slug === 'ws-client') : undefined;
    expect(summary).toMatchObject({ isDefault: true, state: 'active' });
  });

  it('setDefault rejects an unknown slug without changing the default', async () => {
    const { supervisor, registry } = await setup();
    const moved = await supervisor.setDefault('ws-missing');
    expect(moved.ok).toBe(false);
    expect(!moved.ok && moved.error.code).toBe('not_found');
    expect(registry.registry.defaultSlug).toBe('ws-oss');
  });

  it('update changes the display name and pinned git email', async () => {
    const { supervisor, registry } = await setup();
    const updated = await supervisor.update('ws-oss', {
      displayName: 'Open source',
      gitEmail: 'dev@example.com',
    });
    expect(updated.ok).toBe(true);
    expect(registry.registry.workspaces[0]).toMatchObject({
      displayName: 'Open source',
      gitIdentity: { email: 'dev@example.com' },
    });
  });

  it('hibernateWorkspace closes an idle pool', async () => {
    const { supervisor, pools } = await setup();
    const handle = await supervisor.acquire('ws-oss');
    expect(handle.ok).toBe(true);
    supervisor.release('ws-oss');
    const closed = await supervisor.hibernateWorkspace('ws-oss');
    expect(closed.ok).toBe(true);
    expect(pools.closes).toContain('ws-oss');
  });
});
