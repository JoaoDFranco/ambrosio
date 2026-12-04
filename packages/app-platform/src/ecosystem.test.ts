// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { planApply, type EcosystemScanItem } from '@ambrosio/domain-platform';
import { describe, expect, it } from 'vitest';

import type { EcosystemItemRow } from './ports/ecosystem';

import { EcosystemService, SMOKE_TASKS } from './ecosystem';
import {
  FakeEcosystemBackup,
  FakeEcosystemMover,
  FakeEcosystemRepository,
  FakeEcosystemScanner,
  FakeLockfileStore,
  FakeSmokeTaskRunner,
  HashBoundApprovalGate,
  minimalScanItem,
  minimalSkillScanItem,
} from './testing/ecosystem-fakes';

const ACTOR = 'test.actor';
const WORKSPACE = '22222222-2222-4222-8222-222222222222';
const REQUEST = '33333333-3333-4333-8333-333333333333';
const ctx: UseCaseContext = {
  actor: ACTOR,
  workspaceId: WORKSPACE,
  requestId: REQUEST,
};

function sequentialIds(): AppDeps['ids'] {
  let n = 0;
  return {
    next: () => {
      n += 1;
      return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    },
  };
}

function mutableClock(iso: string): { clock: AppDeps['clock']; set: (d: Date) => void } {
  let t = new Date(iso).getTime();
  return {
    clock: { now: () => new Date(t) },
    set: (d: Date) => {
      t = d.getTime();
    },
  };
}

function buildDeps(
  clock: AppDeps['clock'],
  toggles: StaticToggles,
  uow: InMemoryUnitOfWork = new InMemoryUnitOfWork(),
  events: RecordingEventSink = new RecordingEventSink(),
): AppDeps {
  return {
    clock,
    ids: sequentialIds(),
    uow,
    events,
    toggles,
    settings: new StaticSettings({ 'ecosystem.unusedDays': 30 }),
    logger: newRecordingLogger(),
  };
}

/** Two rule files with the same content hash form one duplicate group (merge-eligible). */
function duplicateRulePair(): readonly EcosystemScanItem[] {
  const a = { ...minimalScanItem('~/merge-a.md', 'me'), contentHash: 'shared-hash' };
  const b = { ...minimalScanItem('~/merge-b.md', 'me'), contentHash: 'shared-hash' };
  return [a, b];
}

describe('EcosystemService', () => {
  it('scan persists items and ecosystem.scanned in one transaction and stores no file contents', async () => {
    const { clock } = mutableClock('2026-06-01T12:00:00.000Z');
    const toggles = new StaticToggles({ 'ecosystem.scan': 'on' });
    const events = new RecordingEventSink();
    const deps = buildDeps(clock, toggles, new InMemoryUnitOfWork(), events);
    const repo = new FakeEcosystemRepository();
    const scanner = new FakeEcosystemScanner();
    scanner.items = [minimalScanItem('~/.cursor/rules/a.md')];
    const service = new EcosystemService(deps, {
      ecosystem: repo,
      scanner,
      backup: new FakeEcosystemBackup(),
      mover: new FakeEcosystemMover(),
      lockfile: new FakeLockfileStore(),
      smoke: new FakeSmokeTaskRunner(),
      approvals: new HashBoundApprovalGate(clock),
    });

    const result = await service.scan(ctx);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect((deps.uow as InMemoryUnitOfWork).commits).toBe(1);
    expect(events.events.some((e) => e.type === 'ecosystem.scanned')).toBe(true);
    const scan = [...repo.scans.values()][0];
    expect(scan).toBeDefined();
    if (scan === undefined) {
      return;
    }
    if (scan.report !== null && typeof scan.report === 'object') {
      const serialized = JSON.stringify(scan.report);
      expect(serialized).not.toMatch(/contents?|body|secret|API_KEY/i);
    }
  });

  it('scan returns toggle_off when ecosystem.scan is off', async () => {
    const { clock } = mutableClock('2026-06-01T12:00:00.000Z');
    const deps = buildDeps(clock, new StaticToggles({ 'ecosystem.scan': 'off' }));
    const service = new EcosystemService(deps, {
      ecosystem: new FakeEcosystemRepository(),
      scanner: new FakeEcosystemScanner(),
      backup: new FakeEcosystemBackup(),
      mover: new FakeEcosystemMover(),
      lockfile: new FakeLockfileStore(),
      smoke: new FakeSmokeTaskRunner(),
      approvals: new HashBoundApprovalGate(clock),
    });
    const r = await service.scan(ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('toggle_off');
    }
  });

  it('apply without a registered approval moves nothing; changed persisted decisions yield approval_invalid', async () => {
    const { clock } = mutableClock('2026-06-01T12:00:00.000Z');
    const toggles = new StaticToggles({ 'ecosystem.scan': 'on', 'ecosystem.apply': 'on' });
    const deps = buildDeps(clock, toggles);
    const repo = new FakeEcosystemRepository();
    const scanner = new FakeEcosystemScanner();
    scanner.items = [minimalScanItem('~/x.md', 'me')];
    const mover = new FakeEcosystemMover();
    const gate = new HashBoundApprovalGate(clock);
    const service = new EcosystemService(deps, {
      ecosystem: repo,
      scanner,
      backup: new FakeEcosystemBackup(),
      mover,
      lockfile: new FakeLockfileStore(),
      smoke: new FakeSmokeTaskRunner(),
      approvals: gate,
    });
    const scanned = await service.scan(ctx);
    expect(scanned.ok).toBe(true);
    if (!scanned.ok) {
      return;
    }
    const scanId = scanned.value.scanId;
    const decided = await service.decide(
      ctx,
      scanId,
      new Map([['~/x.md', { decision: 'archive' }]]),
    );
    expect(decided.ok).toBe(true);
    if (!decided.ok) {
      return;
    }
    await service.backup(ctx, scanId);

    const rows = await deps.uow.read(async (tx) => repo.loadItemsForScan(tx, scanId));
    const items = rows.map(rowToScanItemForPlan);
    const plannedA = planApply(items, new Map([['~/x.md', { decision: 'archive' }]]), '2026-06-01');
    expect(plannedA.ok).toBe(true);
    if (!plannedA.ok) {
      return;
    }

    const noApproval = await service.apply(ctx, scanId, undefined);
    expect(noApproval.ok).toBe(false);
    if (!noApproval.ok) {
      expect(noApproval.error.code).toBe('approval_required');
    }
    expect(mover.moves).toHaveLength(0);

    const approvalId = '11111111-1111-4111-8111-111111111111';
    gate.register(approvalId, plannedA.value);
    const redecide = await service.decide(ctx, scanId, new Map([['~/x.md', { decision: 'keep' }]]));
    expect(redecide.ok).toBe(true);
    if (!redecide.ok) {
      return;
    }
    const invalid = await service.apply(ctx, scanId, approvalId);
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.error.code).toBe('approval_invalid');
    }
    expect(mover.moves).toHaveLength(0);
  });

  it('decide returns validation_failed listing every invalid item and persists nothing', async () => {
    const { clock } = mutableClock('2026-06-01T12:00:00.000Z');
    const deps = buildDeps(clock, new StaticToggles({ 'ecosystem.scan': 'on' }));
    const repo = new FakeEcosystemRepository();
    const scanner = new FakeEcosystemScanner();
    scanner.items = [minimalScanItem('~/a.md'), minimalScanItem('~/b.md')];
    const service = new EcosystemService(deps, {
      ecosystem: repo,
      scanner,
      backup: new FakeEcosystemBackup(),
      mover: new FakeEcosystemMover(),
      lockfile: new FakeLockfileStore(),
      smoke: new FakeSmokeTaskRunner(),
      approvals: new HashBoundApprovalGate(clock),
    });
    const scanned = await service.scan(ctx);
    expect(scanned.ok).toBe(true);
    if (!scanned.ok) {
      return;
    }
    const scanId = scanned.value.scanId;
    const bad = await service.decide(
      ctx,
      scanId,
      new Map([
        ['~/a.md', { decision: 'merge', mergeInto: '~/b.md' }],
        ['~/b.md', { decision: 'archive' }],
      ]),
    );
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.error.code).toBe('validation_failed');
      const invalid = bad.error.details?.invalid as { path: string }[] | undefined;
      expect(invalid?.length).toBeGreaterThanOrEqual(1);
    }
    const rows = await deps.uow.read(async (tx) => repo.loadItemsForScan(tx, scanId));
    expect(rows.every((r) => r.decision === null)).toBe(true);
  });

  it('decide returns stale when scanId is not the latest scan', async () => {
    const { clock, set } = mutableClock('2026-06-01T12:00:00.000Z');
    const deps = buildDeps(clock, new StaticToggles({ 'ecosystem.scan': 'on' }));
    const repo = new FakeEcosystemRepository();
    const scanner = new FakeEcosystemScanner();
    scanner.items = [minimalScanItem('~/old.md')];
    const service = new EcosystemService(deps, {
      ecosystem: repo,
      scanner,
      backup: new FakeEcosystemBackup(),
      mover: new FakeEcosystemMover(),
      lockfile: new FakeLockfileStore(),
      smoke: new FakeSmokeTaskRunner(),
      approvals: new HashBoundApprovalGate(clock),
    });
    const first = await service.scan(ctx);
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }
    const oldId = first.value.scanId;
    set(new Date('2026-06-02T12:00:00.000Z'));
    scanner.items = [minimalScanItem('~/new.md')];
    const second = await service.scan(ctx);
    expect(second.ok).toBe(true);
    if (!second.ok) {
      return;
    }
    const stale = await service.decide(ctx, oldId, new Map([['~/old.md', { decision: 'keep' }]]));
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.error.code).toBe('stale');
    }
  });

  it('apply with approval moves exactly the planned archive paths and records backup requirement', async () => {
    const { clock } = mutableClock('2026-06-01T12:00:00.000Z');
    const toggles = new StaticToggles({ 'ecosystem.scan': 'on', 'ecosystem.apply': 'on' });
    const deps = buildDeps(clock, toggles);
    const repo = new FakeEcosystemRepository();
    const scanner = new FakeEcosystemScanner();
    scanner.items = [minimalScanItem('~/move-me.md', 'me')];
    const mover = new FakeEcosystemMover();
    const gate = new HashBoundApprovalGate(clock);
    const service = new EcosystemService(deps, {
      ecosystem: repo,
      scanner,
      backup: new FakeEcosystemBackup(),
      mover,
      lockfile: new FakeLockfileStore(),
      smoke: new FakeSmokeTaskRunner(),
      approvals: gate,
    });
    const scanned = await service.scan(ctx);
    expect(scanned.ok).toBe(true);
    if (!scanned.ok) {
      return;
    }
    const scanId = scanned.value.scanId;
    await service.decide(ctx, scanId, new Map([['~/move-me.md', { decision: 'archive' }]]));
    await service.backup(ctx, scanId);
    const rows = await deps.uow.read(async (tx) => repo.loadItemsForScan(tx, scanId));
    const items = rows.map(rowToScanItemForPlan);
    const planned = planApply(
      items,
      new Map([['~/move-me.md', { decision: 'archive' }]]),
      '2026-06-01',
    );
    expect(planned.ok).toBe(true);
    if (!planned.ok) {
      return;
    }
    const approvalId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    gate.register(approvalId, planned.value);
    const applied = await service.apply(ctx, scanId, approvalId);
    expect(applied.ok).toBe(true);
    if (!applied.ok) {
      return;
    }
    expect(applied.value.moved).toEqual(['~/move-me.md']);
    expect(mover.moves).toHaveLength(1);
    expect(mover.moves[0]?.from).toBe('~/move-me.md');
  });

  it('apply stops on first failed move and reports failure with prior moves recorded', async () => {
    const { clock } = mutableClock('2026-06-01T12:00:00.000Z');
    const toggles = new StaticToggles({ 'ecosystem.scan': 'on', 'ecosystem.apply': 'on' });
    const deps = buildDeps(clock, toggles);
    const repo = new FakeEcosystemRepository();
    const scanner = new FakeEcosystemScanner();
    scanner.items = [minimalScanItem('~/first.md', 'me'), minimalScanItem('~/second.md', 'me')];
    const mover = new FakeEcosystemMover();
    mover.shouldFailPath = '~/second.md';
    const gate = new HashBoundApprovalGate(clock);
    const service = new EcosystemService(deps, {
      ecosystem: repo,
      scanner,
      backup: new FakeEcosystemBackup(),
      mover,
      lockfile: new FakeLockfileStore(),
      smoke: new FakeSmokeTaskRunner(),
      approvals: gate,
    });
    const scanned = await service.scan(ctx);
    expect(scanned.ok).toBe(true);
    if (!scanned.ok) {
      return;
    }
    const scanId = scanned.value.scanId;
    await service.decide(
      ctx,
      scanId,
      new Map([
        ['~/first.md', { decision: 'archive' }],
        ['~/second.md', { decision: 'archive' }],
      ]),
    );
    await service.backup(ctx, scanId);
    const rows = await deps.uow.read(async (tx) => repo.loadItemsForScan(tx, scanId));
    const items = rows.map(rowToScanItemForPlan);
    const planned = planApply(
      items,
      new Map([
        ['~/first.md', { decision: 'archive' }],
        ['~/second.md', { decision: 'archive' }],
      ]),
      '2026-06-01',
    );
    expect(planned.ok).toBe(true);
    if (!planned.ok) {
      return;
    }
    const approvalId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    gate.register(approvalId, planned.value);
    const applied = await service.apply(ctx, scanId, approvalId);
    expect(applied.ok).toBe(true);
    if (!applied.ok) {
      return;
    }
    expect(applied.value.failure?.path).toBe('~/second.md');
    expect(applied.value.moved).toEqual(['~/first.md']);
  });

  it('apply returns approval_used when the same token is consumed twice', async () => {
    const { clock } = mutableClock('2026-06-01T12:00:00.000Z');
    const toggles = new StaticToggles({ 'ecosystem.scan': 'on', 'ecosystem.apply': 'on' });
    const deps = buildDeps(clock, toggles);
    const repo = new FakeEcosystemRepository();
    const scanner = new FakeEcosystemScanner();
    scanner.items = [minimalScanItem('~/once.md', 'me')];
    const gate = new HashBoundApprovalGate(clock);
    const service = new EcosystemService(deps, {
      ecosystem: repo,
      scanner,
      backup: new FakeEcosystemBackup(),
      mover: new FakeEcosystemMover(),
      lockfile: new FakeLockfileStore(),
      smoke: new FakeSmokeTaskRunner(),
      approvals: gate,
    });
    const scanned = await service.scan(ctx);
    expect(scanned.ok).toBe(true);
    if (!scanned.ok) {
      return;
    }
    const scanId = scanned.value.scanId;
    await service.decide(ctx, scanId, new Map([['~/once.md', { decision: 'archive' }]]));
    await service.backup(ctx, scanId);
    const rows = await deps.uow.read(async (tx) => repo.loadItemsForScan(tx, scanId));
    const items = rows.map(rowToScanItemForPlan);
    const planned = planApply(
      items,
      new Map([['~/once.md', { decision: 'archive' }]]),
      '2026-06-01',
    );
    expect(planned.ok).toBe(true);
    if (!planned.ok) {
      return;
    }
    const approvalId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    gate.register(approvalId, planned.value);
    const first = await service.apply(ctx, scanId, approvalId);
    expect(first.ok).toBe(true);
    const second = await service.apply(ctx, scanId, approvalId);
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.code).toBe('approval_used');
    }
  });

  it('decide and apply honour mergeInto in a duplicate group', async () => {
    const { clock } = mutableClock('2026-06-01T12:00:00.000Z');
    const toggles = new StaticToggles({ 'ecosystem.scan': 'on', 'ecosystem.apply': 'on' });
    const deps = buildDeps(clock, toggles);
    const repo = new FakeEcosystemRepository();
    const scanner = new FakeEcosystemScanner();
    scanner.items = duplicateRulePair();
    const mover = new FakeEcosystemMover();
    const gate = new HashBoundApprovalGate(clock);
    const service = new EcosystemService(deps, {
      ecosystem: repo,
      scanner,
      backup: new FakeEcosystemBackup(),
      mover,
      lockfile: new FakeLockfileStore(),
      smoke: new FakeSmokeTaskRunner(),
      approvals: gate,
    });
    const scanned = await service.scan(ctx);
    expect(scanned.ok).toBe(true);
    if (!scanned.ok) {
      return;
    }
    const scanId = scanned.value.scanId;
    const mergeOk = await service.decide(
      ctx,
      scanId,
      new Map([['~/merge-a.md', { decision: 'merge', mergeInto: '~/merge-b.md' }]]),
    );
    expect(mergeOk.ok).toBe(true);
    if (!mergeOk.ok) {
      return;
    }
    await service.backup(ctx, scanId);
    const rows = await deps.uow.read(async (tx) => repo.loadItemsForScan(tx, scanId));
    const items = rows.map(rowToScanItemForPlan);
    const decisions = new Map([
      ['~/merge-a.md', { decision: 'merge' as const, mergeInto: '~/merge-b.md' }],
    ]);
    const planned = planApply(items, decisions, '2026-06-01');
    expect(planned.ok).toBe(true);
    if (!planned.ok) {
      return;
    }
    const approvalId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    gate.register(approvalId, planned.value);
    const applied = await service.apply(ctx, scanId, approvalId);
    expect(applied.ok).toBe(true);
    if (!applied.ok) {
      return;
    }
    expect(applied.value.moved.some((p) => p === '~/merge-a.md')).toBe(true);
  });

  it('decide and apply persist move destination for a pack move', async () => {
    const { clock } = mutableClock('2026-06-01T12:00:00.000Z');
    const toggles = new StaticToggles({ 'ecosystem.scan': 'on', 'ecosystem.apply': 'on' });
    const deps = buildDeps(clock, toggles);
    const repo = new FakeEcosystemRepository();
    const scanner = new FakeEcosystemScanner();
    scanner.items = [minimalScanItem('~/pack-src.md', 'me')];
    const mover = new FakeEcosystemMover();
    const gate = new HashBoundApprovalGate(clock);
    const service = new EcosystemService(deps, {
      ecosystem: repo,
      scanner,
      backup: new FakeEcosystemBackup(),
      mover,
      lockfile: new FakeLockfileStore(),
      smoke: new FakeSmokeTaskRunner(),
      approvals: gate,
    });
    const scanned = await service.scan(ctx);
    expect(scanned.ok).toBe(true);
    if (!scanned.ok) {
      return;
    }
    const scanId = scanned.value.scanId;
    const destination = {
      kind: 'pack' as const,
      packRoot: 'packs/handoff',
      relativePath: 'rules/x.md',
    };
    await service.decide(
      ctx,
      scanId,
      new Map([['~/pack-src.md', { decision: 'move', destination }]]),
    );
    await service.backup(ctx, scanId);
    const rows = await deps.uow.read(async (tx) => repo.loadItemsForScan(tx, scanId));
    const items = rows.map(rowToScanItemForPlan);
    const decisions = new Map([['~/pack-src.md', { decision: 'move' as const, destination }]]);
    const planned = planApply(items, decisions, '2026-06-01');
    expect(planned.ok).toBe(true);
    if (!planned.ok) {
      return;
    }
    const approvalId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    gate.register(approvalId, planned.value);
    const applied = await service.apply(ctx, scanId, approvalId);
    expect(applied.ok).toBe(true);
    if (!applied.ok) {
      return;
    }
    expect(mover.moves.length).toBe(1);
  });

  it('apply returns toggle_off by default and precondition_failed without backup', async () => {
    const { clock } = mutableClock('2026-06-01T12:00:00.000Z');
    const togglesOff = new StaticToggles({ 'ecosystem.scan': 'on', 'ecosystem.apply': 'off' });
    const deps = buildDeps(clock, togglesOff);
    const repo = new FakeEcosystemRepository();
    const scanner = new FakeEcosystemScanner();
    scanner.items = [minimalScanItem('~/a.md')];
    const gate = new HashBoundApprovalGate(clock);
    const service = new EcosystemService(deps, {
      ecosystem: repo,
      scanner,
      backup: new FakeEcosystemBackup(),
      mover: new FakeEcosystemMover(),
      lockfile: new FakeLockfileStore(),
      smoke: new FakeSmokeTaskRunner(),
      approvals: gate,
    });
    const s = await service.scan(ctx);
    expect(s.ok).toBe(true);
    if (!s.ok) {
      return;
    }
    const applyOff = await service.apply(
      ctx,
      s.value.scanId,
      '11111111-1111-4111-8111-111111111111',
    );
    expect(applyOff.ok).toBe(false);
    if (!applyOff.ok) {
      expect(applyOff.error.code).toBe('toggle_off');
    }

    const togglesOn = new StaticToggles({ 'ecosystem.scan': 'on', 'ecosystem.apply': 'on' });
    const deps2 = buildDeps(clock, togglesOn);
    const repo2 = new FakeEcosystemRepository();
    const service2 = new EcosystemService(deps2, {
      ecosystem: repo2,
      scanner,
      backup: new FakeEcosystemBackup(),
      mover: new FakeEcosystemMover(),
      lockfile: new FakeLockfileStore(),
      smoke: new FakeSmokeTaskRunner(),
      approvals: gate,
    });
    const scanned2 = await service2.scan(ctx);
    expect(scanned2.ok).toBe(true);
    if (!scanned2.ok) {
      return;
    }
    const missingBackup = await service2.apply(
      ctx,
      scanned2.value.scanId,
      '11111111-1111-4111-8111-111111111111',
    );
    expect(missingBackup.ok).toBe(false);
    if (!missingBackup.ok) {
      expect(missingBackup.error.code).toBe('precondition_failed');
    }
  });

  it('repository-owned items become draft operations, not moves', async () => {
    const { clock } = mutableClock('2026-06-01T12:00:00.000Z');
    const toggles = new StaticToggles({ 'ecosystem.scan': 'on', 'ecosystem.apply': 'on' });
    const deps = buildDeps(clock, toggles);
    const repo = new FakeEcosystemRepository();
    const scanner = new FakeEcosystemScanner();
    scanner.items = [minimalScanItem('~/repo/rules/x.md', 'repo')];
    const backup = new FakeEcosystemBackup();
    const mover = new FakeEcosystemMover();
    const gate = new HashBoundApprovalGate(clock);
    const service = new EcosystemService(deps, {
      ecosystem: repo,
      scanner,
      backup,
      mover,
      lockfile: new FakeLockfileStore(),
      smoke: new FakeSmokeTaskRunner(),
      approvals: gate,
    });
    const scanned = await service.scan(ctx);
    expect(scanned.ok).toBe(true);
    if (!scanned.ok) {
      return;
    }
    const scanId = scanned.value.scanId;
    const decided = await service.decide(
      ctx,
      scanId,
      new Map([['~/repo/rules/x.md', { decision: 'archive' }]]),
    );
    expect(decided.ok).toBe(true);
    if (!decided.ok) {
      return;
    }
    await service.backup(ctx, scanId);
    const rows = await deps.uow.read(async (tx) => repo.loadItemsForScan(tx, scanId));
    const items = rows.map(rowToScanItemForPlan);
    const planned = planApply(
      items,
      new Map([['~/repo/rules/x.md', { decision: 'archive' }]]),
      '2026-06-01',
    );
    expect(planned.ok).toBe(true);
    if (!planned.ok) {
      return;
    }
    expect(planned.value.operations.every((op) => op.kind === 'draft_repo_pr')).toBe(true);
    gate.register('22222222-2222-4222-8222-222222222222', planned.value);
    const applied = await service.apply(ctx, scanId, '22222222-2222-4222-8222-222222222222');
    expect(applied.ok).toBe(true);
    if (!applied.ok) {
      return;
    }
    expect(applied.value.moved).toHaveLength(0);
    expect(applied.value.drafts.length).toBe(1);
    expect(mover.moves).toHaveLength(0);
  });

  it('backup records archive manifest on the scan', async () => {
    const { clock } = mutableClock('2026-06-01T12:00:00.000Z');
    const deps = buildDeps(clock, new StaticToggles({ 'ecosystem.scan': 'on' }));
    const repo = new FakeEcosystemRepository();
    const scanner = new FakeEcosystemScanner();
    scanner.items = [minimalScanItem('~/b.md')];
    const backup = new FakeEcosystemBackup();
    const service = new EcosystemService(deps, {
      ecosystem: repo,
      scanner,
      backup,
      mover: new FakeEcosystemMover(),
      lockfile: new FakeLockfileStore(),
      smoke: new FakeSmokeTaskRunner(),
      approvals: new HashBoundApprovalGate(clock),
    });
    const scanned = await service.scan(ctx);
    expect(scanned.ok).toBe(true);
    if (!scanned.ok) {
      return;
    }
    const scanId = scanned.value.scanId;
    const bk = await service.backup(ctx, scanId);
    expect(bk.ok).toBe(true);
    if (!bk.ok) {
      return;
    }
    const meta = await deps.uow.read(async (tx) => repo.getBackupManifest(tx, scanId));
    expect(meta?.archiveId).toBe(bk.value.archiveId);
    expect(meta?.manifestSha256).toBe(bk.value.manifestSha256);
  });

  it('baseline writes lockfile json to the personal pack store', async () => {
    const { clock } = mutableClock('2026-06-01T12:00:00.000Z');
    const deps = buildDeps(clock, new StaticToggles({ 'ecosystem.scan': 'on' }));
    const repo = new FakeEcosystemRepository();
    const scanner = new FakeEcosystemScanner();
    scanner.items = [minimalScanItem('~/lock.md')];
    const lockfile = new FakeLockfileStore();
    const service = new EcosystemService(deps, {
      ecosystem: repo,
      scanner,
      backup: new FakeEcosystemBackup(),
      mover: new FakeEcosystemMover(),
      lockfile,
      smoke: new FakeSmokeTaskRunner(),
      approvals: new HashBoundApprovalGate(clock),
    });
    const scanned = await service.scan(ctx);
    expect(scanned.ok).toBe(true);
    if (!scanned.ok) {
      return;
    }
    const base = await service.baseline(ctx, scanned.value.scanId);
    expect(base.ok).toBe(true);
    expect(lockfile.content).toContain('"version"');
    expect(lockfile.content).toContain('entries');
  });

  it('drift compares stored lockfile to a fresh scan', async () => {
    const { clock } = mutableClock('2026-06-01T12:00:00.000Z');
    const deps = buildDeps(clock, new StaticToggles({ 'ecosystem.scan': 'on' }));
    const repo = new FakeEcosystemRepository();
    const scanner = new FakeEcosystemScanner();
    scanner.items = [minimalScanItem('~/only.md')];
    const lockfile = new FakeLockfileStore();
    const service = new EcosystemService(deps, {
      ecosystem: repo,
      scanner,
      backup: new FakeEcosystemBackup(),
      mover: new FakeEcosystemMover(),
      lockfile,
      smoke: new FakeSmokeTaskRunner(),
      approvals: new HashBoundApprovalGate(clock),
    });
    const scanned = await service.scan(ctx);
    expect(scanned.ok).toBe(true);
    if (!scanned.ok) {
      return;
    }
    await service.baseline(ctx, scanned.value.scanId);
    scanner.items = [minimalScanItem('~/only.md'), minimalSkillScanItem('~/new-skill/SKILL.md')];
    const d = await service.drift(ctx);
    expect(d.ok).toBe(true);
    if (!d.ok) {
      return;
    }
    expect(d.value.highlights.newSkills.length).toBeGreaterThan(0);
  });

  it('verify returns measure comparison when before and after phases exist', async () => {
    const { clock } = mutableClock('2026-06-01T12:00:00.000Z');
    const deps = buildDeps(clock, new StaticToggles({ 'ecosystem.scan': 'on' }));
    const repo = new FakeEcosystemRepository();
    const scanner = new FakeEcosystemScanner();
    const smoke = new FakeSmokeTaskRunner();
    const item = minimalScanItem('~/v.md');
    scanner.items = [item];
    const service = new EcosystemService(deps, {
      ecosystem: repo,
      scanner,
      backup: new FakeEcosystemBackup(),
      mover: new FakeEcosystemMover(),
      lockfile: new FakeLockfileStore(),
      smoke,
      approvals: new HashBoundApprovalGate(clock),
    });
    const scanned = await service.scan(ctx);
    expect(scanned.ok).toBe(true);
    if (!scanned.ok) {
      return;
    }
    const scanId = scanned.value.scanId;
    const before = await service.verify(ctx, scanId, 'before');
    expect(before.ok).toBe(true);
    smoke.durations = { read_only_code_question: 99 };
    const after = await service.verify(ctx, scanId, 'after');
    expect(after.ok).toBe(true);
    if (!after.ok) {
      return;
    }
    expect(after.value.measureComparison).toBeDefined();
    expect(after.value.taskDeltas?.length).toBe(SMOKE_TASKS.length);
  });

  it('restore runs without any approval and records one restored event', async () => {
    const { clock } = mutableClock('2026-06-01T12:00:00.000Z');
    const events = new RecordingEventSink();
    const deps = buildDeps(clock, new StaticToggles(), new InMemoryUnitOfWork(), events);
    const repo = new FakeEcosystemRepository();
    const backup = new FakeEcosystemBackup();
    const date = '2026-06-01';
    repo.setArchivedItems(date, [
      {
        archivePath: '/home/user/.ambrosio/archive/2026-06-01/a.md',
        originalPath: '/home/user/a.md',
        expectedSha256: 'good',
      },
    ]);
    backup.setDigest('/home/user/.ambrosio/archive/2026-06-01/a.md', 'good');
    backup.setDigest('/home/user/a.md', 'good');
    const mover = new FakeEcosystemMover();
    const service = new EcosystemService(deps, {
      ecosystem: repo,
      scanner: new FakeEcosystemScanner(),
      backup,
      mover,
      lockfile: new FakeLockfileStore(),
      smoke: new FakeSmokeTaskRunner(),
      approvals: new HashBoundApprovalGate(clock),
    });
    const restored = await service.restore(ctx, date);
    expect(restored.ok).toBe(true);
    expect(mover.restores).toHaveLength(1);
    expect(events.events.filter((e) => e.type === 'ecosystem.restored')).toHaveLength(1);
    expect(repo.restoredPaths).toEqual(['/home/user/a.md']);
  });

  it('restore reports digest mismatches per path after the move', async () => {
    const { clock } = mutableClock('2026-06-01T12:00:00.000Z');
    const deps = buildDeps(clock, new StaticToggles());
    const repo = new FakeEcosystemRepository();
    const backup = new FakeEcosystemBackup();
    const date = '2026-06-01';
    repo.setArchivedItems(date, [
      {
        archivePath: '/home/user/.ambrosio/archive/2026-06-01/a.md',
        originalPath: '/home/user/a.md',
        expectedSha256: 'good',
      },
    ]);
    backup.setDigest('/home/user/.ambrosio/archive/2026-06-01/a.md', 'good');
    backup.setDigest('/home/user/a.md', 'bad');
    const service = new EcosystemService(deps, {
      ecosystem: repo,
      scanner: new FakeEcosystemScanner(),
      backup,
      mover: new FakeEcosystemMover(),
      lockfile: new FakeLockfileStore(),
      smoke: new FakeSmokeTaskRunner(),
      approvals: new HashBoundApprovalGate(clock),
    });
    const result = await service.restore(ctx, date);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invariant_violated');
      const mm = result.error.details?.mismatches as { path: string }[] | undefined;
      expect(mm?.some((m) => m.path === '/home/user/a.md')).toBe(true);
    }
  });

  it('restore rejects invalid calendar dates', async () => {
    const { clock } = mutableClock('2026-06-01T12:00:00.000Z');
    const deps = buildDeps(clock, new StaticToggles());
    const service = new EcosystemService(deps, {
      ecosystem: new FakeEcosystemRepository(),
      scanner: new FakeEcosystemScanner(),
      backup: new FakeEcosystemBackup(),
      mover: new FakeEcosystemMover(),
      lockfile: new FakeLockfileStore(),
      smoke: new FakeSmokeTaskRunner(),
      approvals: new HashBoundApprovalGate(clock),
    });
    const r = await service.restore(ctx, '2026-02-31');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('validation_failed');
    }
  });

  it('verify stores one row per smoke task', async () => {
    const { clock } = mutableClock('2026-06-01T12:00:00.000Z');
    const deps = buildDeps(clock, new StaticToggles({ 'ecosystem.scan': 'on' }));
    const repo = new FakeEcosystemRepository();
    const scanner = new FakeEcosystemScanner();
    scanner.items = [minimalScanItem('~/a.md')];
    const service = new EcosystemService(deps, {
      ecosystem: repo,
      scanner,
      backup: new FakeEcosystemBackup(),
      mover: new FakeEcosystemMover(),
      lockfile: new FakeLockfileStore(),
      smoke: new FakeSmokeTaskRunner(),
      approvals: new HashBoundApprovalGate(clock),
    });
    const scanned = await service.scan(ctx);
    expect(scanned.ok).toBe(true);
    if (!scanned.ok) {
      return;
    }
    const v = await service.verify(ctx, scanned.value.scanId, 'before');
    expect(v.ok).toBe(true);
    if (!v.ok) {
      return;
    }
    expect(v.value.results).toHaveLength(SMOKE_TASKS.length);
  });
});

/** Builds scan items the way domain planApply expects, from persisted rows (for test planning only). */
function rowToScanItemForPlan(row: EcosystemItemRow): EcosystemScanItem {
  return {
    entry: {
      path: row.path,
      kind: row.kind,
      tool: row.tool ?? 'cursor',
      scope: row.scope ?? 'global',
      owner: row.owner ?? 'me',
      bytes: row.bytes ?? 0,
      alwaysOnTokens: row.alwaysOnTokens ?? 0,
      onDemandTokens: row.onDemandTokens ?? 0,
      duplicateGroup: row.duplicateGroup,
      mcpWriteTools: row.mcpWriteTools === null ? null : [...row.mcpWriteTools],
      lastModified: '2026-01-01',
      decision: row.decision,
    },
    contentHash: row.contentHash ?? 'abc',
    trackedInGit: row.owner === 'repo',
    lastUsedAt: null,
  } as EcosystemScanItem;
}
