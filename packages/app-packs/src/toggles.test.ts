// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
  type RecordingLogger,
} from '@ambrosio/app-kit/testing';
import { TOGGLES } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { PacksService } from './packs';
import type { PacksPorts, WorkspacePackLoad } from './ports/packs';
import {
  InMemoryPackInstallRepository,
  InMemoryPackSource,
  InMemorySettingRepository,
  seedTrustedPackInstallsForWorkspace,
} from './testing/packs-fakes';
import { ToggleService } from './toggles';

const WORKSPACE = '22222222-2222-4222-8222-222222222222';

const ctx: UseCaseContext = {
  actor: 'human:test.user',
  workspaceId: WORKSPACE,
  requestId: '33333333-3333-4333-8333-333333333333',
};

function buildDeps(): AppDeps {
  return {
    clock: { now: () => new Date('2026-01-01T12:00:00.000Z') },
    ids: { next: () => '00000000-0000-4000-8000-000000000001' },
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    settings: new StaticSettings(),
    toggles: new StaticToggles(),
    logger: newRecordingLogger(),
  };
}

function makePack(
  layer: 'core' | 'org' | 'brain' | 'project' | 'personal' | 'run',
  id: string,
  config: unknown,
  locked: readonly string[] = [],
): {
  layer: typeof layer;
  manifestRaw: Record<string, unknown>;
  files: { path: string; data: unknown }[];
  declaredContentHash: string;
  source: string;
  trusted: boolean;
} {
  return {
    layer,
    manifestRaw: {
      apiVersion: 'ambrosio/v1',
      kind: 'Pack',
      metadata: { id, version: '1.0.0', visibility: layer === 'core' ? 'public' : 'private' },
      spec: {
        requires: { ambrosio: '>=1.0.0' },
        dependsOn: [],
        layer,
        locked,
        contents: ['toggles.yaml'],
      },
    },
    files: [{ path: 'toggles.yaml', data: config }],
    declaredContentHash: `sha256:${id}`,
    source: 'local',
    trusted: true,
  };
}

async function portsWithPacks(
  loads: readonly WorkspacePackLoad[],
  workspaceId: string,
): Promise<PacksPorts> {
  const installs = new InMemoryPackInstallRepository();
  await seedTrustedPackInstallsForWorkspace(workspaceId, installs, loads);
  return {
    packs: new InMemoryPackSource(loads),
    installs,
    settings: new InMemorySettingRepository(),
    coreVersion: '1.2.0',
  };
}

describe('ToggleService', () => {
  it('returns registry defaults before reload', async () => {
    const ports = await portsWithPacks([], WORKSPACE);
    const packs = new PacksService(buildDeps(), ports);
    const service = new ToggleService(buildDeps(), ports, packs);
    expect(service.mode('tickets.writes.enabled')).toBe(TOGGLES['tickets.writes.enabled'].default);
    expect(service.mode('intake.enabled')).toBe('locked_on');
    expect(service.isOn('tickets.writes.enabled')).toBe(false);
    expect(service.isOn('intake.enabled')).toBe(true);
    expect(service.get('prsync.activeIntervalSec')).toBe(90);
  });

  it('treats shadow and trial as not on', async () => {
    const loads = [
      makePack('core', 'core', { 'dream.enabled': 'shadow', 'agents.import': 'trial' }),
    ];
    const ports = await portsWithPacks(loads, WORKSPACE);
    const packs = new PacksService(buildDeps(), ports);
    const service = new ToggleService(buildDeps(), ports, packs);
    await service.reload(ctx);
    expect(service.isOn('dream.enabled')).toBe(false);
    expect(service.isOn('agents.import')).toBe(false);
    expect(service.isOn('ecosystem.scan')).toBe(true);
  });

  it('forbids turning off locked intake and added mandatory toggles from settings', async () => {
    const loads = [makePack('core', 'core', {})];
    const ports = await portsWithPacks(loads, WORKSPACE);
    const packs = new PacksService(buildDeps(), ports);
    const settings = new InMemorySettingRepository();
    const portsWithSettings: PacksPorts = { ...ports, settings };
    const service = new ToggleService(buildDeps(), portsWithSettings, packs);
    await packs.loadLayers(ctx);
    const offIntake = await service.setValue(ctx, 'intake.enabled', 'off');
    expect(offIntake.ok).toBe(false);
    if (offIntake.ok) {
      return;
    }
    expect(offIntake.error.code).toBe('forbidden');

    for (const key of [
      'admission.dualHorizonGate',
      'admission.ephemeralMode',
      'attention.ste100Contract',
      'brain.allenAlgebra',
      'ingest.contextHeaders',
      'ingest.dlqReplay',
      'models.local.airgapSidecars',
      'projects.multiTeamRouting',
      'security.skillSpectorGate',
    ]) {
      const off = await service.setValue(ctx, key, 'off');
      expect(off.ok).toBe(false);
      if (!off.ok) {
        expect(off.error.code).toBe('forbidden');
      }
    }
    expect(service.mode('security.skillSpectorGate')).toBe('locked_on');
  });

  it('refuses the removed cursor-only gateway key as unknown', async () => {
    const loads = [makePack('core', 'core', {})];
    const ports = await portsWithPacks(loads, WORKSPACE);
    const packs = new PacksService(buildDeps(), ports);
    const service = new ToggleService(buildDeps(), ports, packs);
    await packs.loadLayers(ctx);
    const outcome = await service.setValue(ctx, 'gateway.cursorOnly', 'off');
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('validation_failed');
    }
  });

  it('refuses a personal change to a setting key an org pack locked, for gate and harness settings', async () => {
    const loads = [
      makePack(
        'org',
        'org',
        { 'gate.qualityMode': 'enforce', 'harness.allowed': ['claude-code'] },
        ['gate.qualityMode', 'harness.allowed'],
      ),
      makePack('core', 'core', {}),
    ];
    const ports = await portsWithPacks(loads, WORKSPACE);
    const packs = new PacksService(buildDeps(), ports);
    const service = new ToggleService(buildDeps(), ports, packs);
    await packs.loadLayers(ctx);

    const quality = await service.setValue(ctx, 'gate.qualityMode', 'shadow');
    expect(quality.ok).toBe(false);
    if (!quality.ok) {
      expect(quality.error.code).toBe('forbidden');
    }
    const harnesses = await service.setValue(ctx, 'harness.allowed', ['cursor', 'codex']);
    expect(harnesses.ok).toBe(false);
    if (!harnesses.ok) {
      expect(harnesses.error.code).toBe('forbidden');
    }
    const stored = await ports.settings.listForWorkspace(WORKSPACE);
    expect(stored.ok && stored.value).toEqual([]);
  });

  it('keeps an org-locked harness.allowed and gate.qualityMode despite personal rows', async () => {
    const loads = [
      makePack(
        'org',
        'org',
        { 'gate.qualityMode': 'enforce', 'harness.allowed': ['claude-code'] },
        ['gate.qualityMode', 'harness.allowed'],
      ),
      makePack('core', 'core', {}),
    ];
    const installs = new InMemoryPackInstallRepository();
    await seedTrustedPackInstallsForWorkspace(WORKSPACE, installs, loads);
    const settings = new InMemorySettingRepository();
    settings.replaceWorkspaceRows(WORKSPACE, [
      { key: 'gate.qualityMode', value: 'shadow', setByLayer: 'personal' },
      { key: 'harness.allowed', value: ['cursor'], setByLayer: 'personal' },
    ]);
    const ports: PacksPorts = {
      packs: new InMemoryPackSource(loads),
      installs,
      settings,
      coreVersion: '1.2.0',
    };
    const packs = new PacksService(buildDeps(), ports);
    const service = new ToggleService(buildDeps(), ports, packs);
    const reloaded = await service.reload(ctx);
    expect(reloaded.ok).toBe(true);
    expect(service.get('gate.qualityMode')).toBe('enforce');
    expect(service.get('harness.allowed')).toEqual(['claude-code']);
  });

  it('applies a personal harness.allowed value when no pack locks it', async () => {
    const loads = [makePack('core', 'core', {})];
    const ports = await portsWithPacks(loads, WORKSPACE);
    const packs = new PacksService(buildDeps(), ports);
    const service = new ToggleService(buildDeps(), ports, packs);
    await packs.loadLayers(ctx);
    const applied = await service.setValue(ctx, 'harness.allowed', ['cursor', 'codex']);
    expect(applied.ok).toBe(true);
    expect(service.get('harness.allowed')).toEqual(['cursor', 'codex']);
    const empty = await service.setValue(ctx, 'harness.allowed', []);
    expect(empty.ok).toBe(false);
    if (!empty.ok) {
      expect(empty.error.code).toBe('validation_failed');
    }
  });

  it('rejects prsync.activeIntervalSec when outside the allowed range', async () => {
    const loads = [makePack('core', 'core', {})];
    const ports = await portsWithPacks(loads, WORKSPACE);
    const packs = new PacksService(buildDeps(), ports);
    const service = new ToggleService(buildDeps(), ports, packs);
    await packs.loadLayers(ctx);
    const outcome = await service.setValue(ctx, 'prsync.activeIntervalSec', 30);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) {
      return;
    }
    expect(outcome.error.code).toBe('validation_failed');
  });

  it('ignores a setting row that turns off intake.enabled', async () => {
    const loads = [makePack('core', 'core', {})];
    const installs = new InMemoryPackInstallRepository();
    await seedTrustedPackInstallsForWorkspace(WORKSPACE, installs, loads);
    const settings = new InMemorySettingRepository();
    settings.replaceWorkspaceRows(WORKSPACE, [
      { key: 'intake.enabled', value: 'off', setByLayer: 'personal' },
    ]);
    const ports: PacksPorts = {
      packs: new InMemoryPackSource(loads),
      installs,
      settings,
      coreVersion: '1.2.0',
    };
    const packs = new PacksService(buildDeps(), ports);
    const service = new ToggleService(buildDeps(), ports, packs);
    await service.reload(ctx);
    expect(service.mode('intake.enabled')).toBe('locked_on');
  });

  it('lets a personal setting row override a team toggle value', async () => {
    const loads = [
      makePack('brain', 'team', { 'tickets.writes.enabled': 'on' }),
      makePack('core', 'core', {}),
    ];
    const installs = new InMemoryPackInstallRepository();
    await seedTrustedPackInstallsForWorkspace(WORKSPACE, installs, loads);
    const settings = new InMemorySettingRepository();
    settings.replaceWorkspaceRows(WORKSPACE, [
      { key: 'tickets.writes.enabled', value: 'off', setByLayer: 'personal' },
    ]);
    const ports: PacksPorts = {
      packs: new InMemoryPackSource(loads),
      installs,
      settings,
      coreVersion: '1.2.0',
    };
    const packs = new PacksService(buildDeps(), ports);
    const service = new ToggleService(buildDeps(), ports, packs);
    await service.reload(ctx);
    expect(service.mode('tickets.writes.enabled')).toBe('off');
  });

  it('persists setValue and refreshes mode from the snapshot', async () => {
    const loads = [makePack('core', 'core', { 'dream.enabled': 'shadow' })];
    const ports = await portsWithPacks(loads, WORKSPACE);
    const packs = new PacksService(buildDeps(), ports);
    const service = new ToggleService(buildDeps(), ports, packs);
    await packs.loadLayers(ctx);
    const applied = await service.setValue(ctx, 'dream.enabled', 'on');
    expect(applied.ok).toBe(true);
    expect(service.mode('dream.enabled')).toBe('on');
    const stored = await ports.settings.listForWorkspace(WORKSPACE);
    expect(stored.ok).toBe(true);
    if (!stored.ok) {
      return;
    }
    expect(stored.value.some((row) => row.key === 'dream.enabled' && row.value === 'on')).toBe(
      true,
    );
  });

  it('returns forbidden for toggles locked by an org pack', async () => {
    const loads = [
      makePack('org', 'org', { 'tickets.writes.enabled': 'off' }, ['tickets.writes.enabled']),
      makePack('core', 'core', {}),
    ];
    const ports = await portsWithPacks(loads, WORKSPACE);
    const packs = new PacksService(buildDeps(), ports);
    const service = new ToggleService(buildDeps(), ports, packs);
    await packs.loadLayers(ctx);
    const outcome = await service.setValue(ctx, 'tickets.writes.enabled', 'on');
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('forbidden');
    }
  });

  it('rejects locked_on from a personal caller', async () => {
    const loads = [makePack('core', 'core', {})];
    const ports = await portsWithPacks(loads, WORKSPACE);
    const packs = new PacksService(buildDeps(), ports);
    const service = new ToggleService(buildDeps(), ports, packs);
    await packs.loadLayers(ctx);
    const outcome = await service.setValue(ctx, 'tickets.writes.enabled', 'locked_on');
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('validation_failed');
    }
  });

  it('keeps an org-locked setting at the org value despite personal rows and packs', async () => {
    const loads = [
      makePack('personal', 'me', { settings: { 'runs.maxConcurrent': 6 } }),
      makePack('org', 'org', { 'runs.maxConcurrent': 4 }, ['runs.maxConcurrent']),
      makePack('core', 'core', {}),
    ];
    const installs = new InMemoryPackInstallRepository();
    await seedTrustedPackInstallsForWorkspace(WORKSPACE, installs, loads);
    const settings = new InMemorySettingRepository();
    settings.replaceWorkspaceRows(WORKSPACE, [
      { key: 'runs.maxConcurrent', value: 8, setByLayer: 'personal' },
      { key: 'runs.maxConcurrentPerRepo', value: 3, setByLayer: 'personal' },
    ]);
    const ports: PacksPorts = {
      packs: new InMemoryPackSource(loads),
      installs,
      settings,
      coreVersion: '1.2.0',
    };
    const deps = buildDeps();
    const logger = deps.logger as RecordingLogger;
    const packs = new PacksService(deps, ports);
    const service = new ToggleService(deps, ports, packs);
    const reloaded = await service.reload(ctx);
    expect(reloaded.ok).toBe(true);
    expect(service.get('runs.maxConcurrent')).toBe(4);
    expect(service.get('runs.maxConcurrentPerRepo')).toBe(3);
    const ignored = logger.entries.filter((entry) => entry.message === 'Ignored setting value');
    expect(ignored.map((entry) => entry.fields)).toEqual([
      { key: 'runs.maxConcurrent', layer: 'personal', packId: 'me' },
      { key: 'runs.maxConcurrent', layer: 'personal', packId: 'setting' },
    ]);

    const outcome = await service.setValue(ctx, 'runs.maxConcurrent', 5);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('forbidden');
    }
    const stored = await settings.listForWorkspace(WORKSPACE);
    expect(stored.ok && stored.value.find((row) => row.key === 'runs.maxConcurrent')?.value).toBe(
      8,
    );
  });

  it('logs rejected toggle and setting values by key and layer without the values', async () => {
    const loads = [
      makePack('core', 'core', {
        toggles: { 'not.a.toggle': 'on' },
        'dream.enabled': 'sometimes',
        'prsync.activeIntervalSec': 5,
      }),
    ];
    const ports = await portsWithPacks(loads, WORKSPACE);
    const deps = buildDeps();
    const logger = deps.logger as RecordingLogger;
    const packs = new PacksService(deps, ports);
    const service = new ToggleService(deps, ports, packs);
    const reloaded = await service.reload(ctx);
    expect(reloaded.ok).toBe(true);
    expect(service.get('prsync.activeIntervalSec')).toBe(90);
    const warnings = logger.entries.filter((entry) => entry.level === 'warn');
    expect(warnings.map((entry) => [entry.message, entry.fields])).toEqual(
      expect.arrayContaining([
        ['Ignored toggle value', { key: 'not.a.toggle', layer: 'core', packId: 'core' }],
        ['Ignored toggle value', { key: 'dream.enabled', layer: 'core', packId: 'core' }],
        [
          'Ignored setting value',
          { key: 'prsync.activeIntervalSec', layer: 'core', packId: 'core' },
        ],
      ]),
    );
  });

  it('list returns key, mode, setBy and locked for every toggle', async () => {
    const loads = [makePack('core', 'core', {})];
    const ports = await portsWithPacks(loads, WORKSPACE);
    const packs = new PacksService(buildDeps(), ports);
    const service = new ToggleService(buildDeps(), ports, packs);
    const listed = await service.list(ctx);
    expect(listed.ok).toBe(true);
    if (!listed.ok) {
      return;
    }
    for (const entry of listed.value) {
      expect(entry).toHaveProperty('key');
      expect(entry).toHaveProperty('mode');
      expect(entry).toHaveProperty('setBy');
      expect(entry).toHaveProperty('locked');
    }
  });
});
