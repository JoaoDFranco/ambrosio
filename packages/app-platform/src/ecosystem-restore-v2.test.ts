// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, ApprovalGate, ApprovalReceipt, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { err, appError, type Result } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import { restoreEcosystemArchive } from './ecosystem-restore-v2';
import type { EcosystemPorts, RestoreOperation } from './ports/ecosystem';
import {
  FakeEcosystemBackup,
  FakeEcosystemMover,
  FakeEcosystemRepository,
} from './testing/ecosystem-fakes';

const ctx: UseCaseContext = {
  actor: 'test.actor',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

const DATE = '2026-06-01';
const ARCHIVE_A = '/home/user/.ambrosio/archive/2026-06-01/a.md';
const ARCHIVE_B = '/home/user/.ambrosio/archive/2026-06-01/b.md';

const OPS: readonly RestoreOperation[] = [
  { archivePath: ARCHIVE_A, originalPath: '/home/user/a.md', expectedSha256: 'ha' },
  { archivePath: ARCHIVE_B, originalPath: '/home/user/b.md', expectedSha256: 'hb' },
];

class FailingApprovalGate implements ApprovalGate {
  calls = 0;

  consume(tx: Tx, request: unknown): Promise<Result<ApprovalReceipt>> {
    void tx;
    void request;
    this.calls += 1;
    return Promise.resolve(err(appError('invariant_violated', 'approval gate must not be called')));
  }
}

class CountingBackup extends FakeEcosystemBackup {
  calls = 0;

  override verifyRestoredDigest(path: string, expectedSha256: string): Promise<Result<void>> {
    this.calls += 1;
    return super.verifyRestoredDigest(path, expectedSha256);
  }
}

function setup(operations: readonly RestoreOperation[] = OPS): {
  deps: Pick<AppDeps, 'uow' | 'events' | 'clock' | 'ids' | 'logger'>;
  ports: Pick<EcosystemPorts, 'backup' | 'mover' | 'ecosystem'>;
  events: RecordingEventSink;
  repo: FakeEcosystemRepository;
  backup: CountingBackup;
  mover: FakeEcosystemMover;
  uow: InMemoryUnitOfWork;
  gate: FailingApprovalGate;
} {
  const events = new RecordingEventSink();
  const uow = new InMemoryUnitOfWork();
  const repo = new FakeEcosystemRepository();
  const backup = new CountingBackup();
  const mover = new FakeEcosystemMover();
  repo.setArchivedItems(DATE, operations);
  backup.setDigest(ARCHIVE_A, 'ha');
  backup.setDigest(ARCHIVE_B, 'hb');
  backup.setDigest('/home/user/a.md', 'ha');
  backup.setDigest('/home/user/b.md', 'hb');
  let counter = 0;
  return {
    deps: {
      uow,
      events,
      clock: { now: () => new Date('2026-06-02T09:00:00.000Z') },
      ids: {
        next: () => {
          counter += 1;
          return `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
        },
      },
      logger: newRecordingLogger(),
    },
    ports: { backup, mover, ecosystem: repo },
    events,
    repo,
    backup,
    mover,
    uow,
    gate: new FailingApprovalGate(),
  };
}

describe('restoreEcosystemArchive', () => {
  it('restores without calling any approval gate and records one event with the item list', async () => {
    const s = setup();
    const result = await restoreEcosystemArchive(s.deps, s.ports, ctx, DATE);
    expect(result.ok).toBe(true);
    expect(s.gate.calls).toBe(0);
    const restored = s.events.events.filter((event) => event.type === 'ecosystem.restored');
    expect(restored).toHaveLength(1);
    expect(restored[0]?.payload).toMatchObject({
      date: DATE,
      archivePath: '/home/user/.ambrosio/archive/2026-06-01',
      items: ['/home/user/a.md', '/home/user/b.md'],
      outcome: 'restored',
      actor: 'test.actor',
    });
    expect(s.repo.restoredPaths).toEqual(['/home/user/a.md', '/home/user/b.md']);
  });

  it('rejects traversal and impossible dates before any port call', async () => {
    const s = setup();
    for (const date of ['../2026-01-01', '2026-02-30', '2026/06/01']) {
      const result = await restoreEcosystemArchive(s.deps, s.ports, ctx, date);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('validation_failed');
      }
    }
    expect(s.backup.calls).toBe(0);
    expect(s.mover.restores).toHaveLength(0);
    expect(s.uow.commits).toBe(0);
  });

  it('reads the plan from the repository and returns not_found for a date with no recorded item', async () => {
    const s = setup([]);
    const result = await restoreEcosystemArchive(s.deps, s.ports, ctx, DATE);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('not_found');
    }
    expect(s.mover.restores).toHaveLength(0);
    expect(s.events.events).toHaveLength(0);
  });

  it('rejects a plan path outside archive/<date>/ and moves nothing', async () => {
    const outside: RestoreOperation[] = [
      {
        archivePath: '/home/user/elsewhere/a.md',
        originalPath: '/home/user/a.md',
        expectedSha256: 'ha',
      },
    ];
    const s = setup(outside);
    const result = await restoreEcosystemArchive(s.deps, s.ports, ctx, DATE);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
      expect(result.error.details?.reason).toBe('restore_path_outside_archive');
    }
    expect(s.mover.restores).toHaveLength(0);
  });

  it('rejects a relative original path and a parent segment in the archive path', async () => {
    for (const op of [
      { archivePath: ARCHIVE_A, originalPath: 'a.md', expectedSha256: 'ha' },
      {
        archivePath: '/home/user/.ambrosio/archive/2026-06-01/../../x.md',
        originalPath: '/home/user/a.md',
        expectedSha256: 'ha',
      },
    ]) {
      const s = setup([op]);
      const result = await restoreEcosystemArchive(s.deps, s.ports, ctx, DATE);
      expect(result.ok).toBe(false);
      expect(s.mover.restores).toHaveLength(0);
    }
  });

  it('skips an archived copy whose digest does not match and reports a partial outcome', async () => {
    const s = setup();
    s.backup.setDigest(ARCHIVE_A, 'tampered');
    const result = await restoreEcosystemArchive(s.deps, s.ports, ctx, DATE);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invariant_violated');
    }
    expect(s.mover.restores.map((move) => move.to)).toEqual(['/home/user/b.md']);
    const event = s.events.events.find((candidate) => candidate.type === 'ecosystem.restored');
    expect(event?.payload).toMatchObject({ outcome: 'partial', items: ['/home/user/b.md'] });
  });

  it('commits the event with outcome failed when a move fails', async () => {
    const s = setup();
    s.mover.restore = (from, to) => {
      s.mover.restores.push({ from, to });
      return Promise.resolve(
        to === '/home/user/b.md' ? { ok: false, errorMessage: 'blocked' } : { ok: true },
      );
    };
    const result = await restoreEcosystemArchive(s.deps, s.ports, ctx, DATE);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('external_failed');
      expect(result.error.details?.restoredPaths).toEqual(['/home/user/a.md']);
    }
    const event = s.events.events.find((candidate) => candidate.type === 'ecosystem.restored');
    expect(event?.payload).toMatchObject({ outcome: 'failed', items: ['/home/user/a.md'] });
  });

  it('reports invariant_violated with the mismatch list when a restored file differs', async () => {
    const s = setup();
    s.backup.setDigest('/home/user/b.md', 'changed');
    const result = await restoreEcosystemArchive(s.deps, s.ports, ctx, DATE);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invariant_violated');
      const mismatches = result.error.details?.mismatches as { path: string }[];
      expect(mismatches.map((entry) => entry.path)).toEqual(['/home/user/b.md']);
    }
    const event = s.events.events.find((candidate) => candidate.type === 'ecosystem.restored');
    expect(event?.payload).toMatchObject({ outcome: 'partial' });
  });
});
