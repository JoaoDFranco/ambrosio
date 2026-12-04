// SPDX-License-Identifier: Apache-2.0
// Shared fixtures for HTTP tests: fake clock, in-memory registry and a real supervisor over fake pools.
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { StaticToggles, newRecordingLogger } from '@ambrosio/app-kit/testing';
import { WorkspaceSupervisor, type WorkspacePoolHandle } from '@ambrosio/app-platform';
import type { Clock } from '@ambrosio/kernel';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import type { WorkspaceRegistry, WorkspaceSlug } from '@ambrosio/schemas';

export class TestClock implements Clock {
  private ms: number;

  constructor(ms = 1_700_000_000_000) {
    this.ms = ms;
  }

  now(): Date {
    return new Date(this.ms);
  }

  advanceMs(delta: number): void {
    this.ms += delta;
  }
}

export function sequentialRandomBytes(): (size: number) => Uint8Array {
  let counter = 0;
  return (size) => {
    counter += 1;
    return new Uint8Array(size).fill(counter % 256);
  };
}

export function sequentialIds(prefix = 'id'): { next: () => string } {
  let counter = 0;
  return {
    next: () => {
      counter += 1;
      return `${prefix}-${counter}`;
    },
  };
}

export async function prepareWebDist(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'ambrosio-web-test-'));
  await writeFile(path.join(dir, 'index.html'), '<!doctype html><html></html>', 'utf8');
  return dir;
}

class MemoryRegistry {
  registry: WorkspaceRegistry = { version: 1, defaultSlug: null, workspaces: [] };
  revision = 0;

  read(): Promise<Result<{ registry: WorkspaceRegistry; revision: number }>> {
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

export class FakePools {
  readonly opens: string[] = [];
  readonly closes: string[] = [];

  open(slug: WorkspaceSlug): Promise<Result<WorkspacePoolHandle>> {
    this.opens.push(slug);
    return Promise.resolve(
      ok({
        slug,
        close: () => {
          this.closes.push(slug);
          return Promise.resolve(ok(undefined));
        },
      }),
    );
  }
}

export type TestSupervisor = {
  readonly supervisor: WorkspaceSupervisor;
  readonly registry: MemoryRegistry;
  readonly pools: FakePools;
};

/** Builds a real supervisor over an in-memory registry; the first slug becomes the default. */
export async function createTestSupervisor(
  slugs: readonly string[] = ['ws-oss', 'ws-client'],
): Promise<TestSupervisor> {
  const registry = new MemoryRegistry();
  const pools = new FakePools();
  const supervisor = new WorkspaceSupervisor(
    {
      clock: new TestClock(),
      ids: { next: () => 'id' },
      logger: newRecordingLogger(),
      toggles: new StaticToggles({ 'supervisor.concurrentWorkspaces': 'on' }),
    },
    {
      registry,
      provisioner: {
        provision: (slug) => Promise.resolve(ok({ database: `db_${slug}`, root: `/r/${slug}` })),
        migrate: () => Promise.resolve(ok(undefined)),
      },
      pools,
    },
    { home: '/home/ambrosio-test' },
  );
  for (const slug of slugs) {
    const created = await supervisor.init({ slug, displayName: slug });
    if (!created.ok) {
      throw new Error(`workspace init failed for ${slug}`);
    }
  }
  return { supervisor, registry, pools };
}
