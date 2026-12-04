// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { appError } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import type { PackageRow } from './ports/packages-v2.js';
import { SkillQuarantineGateService } from './skill-quarantine-gate-service.js';
import {
  InMemoryPackageRepository,
  InMemoryScanRepository,
  RecordingFlavourMergeProposals,
  ScriptedTier1Scanner,
  ScriptedTier2Gate,
  ScriptedTier3Evaluator,
} from './testing/packages-fakes.js';
import { sampleManifest } from './testing/package-samples.js';

const ctx: UseCaseContext = {
  actor: 'user:owner',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

function row(source: PackageRow['source'] = 'import'): PackageRow {
  return {
    id: 'pkg-1',
    key: 'core/example-agent',
    version: '1.0.0',
    manifest: sampleManifest(),
    quarantineStatus: 'quarantined',
    installScriptSha256: null,
    activated: false,
    source,
  };
}

function setup(source: PackageRow['source'] = 'import'): {
  gate: SkillQuarantineGateService;
  packages: InMemoryPackageRepository;
  tier1: ScriptedTier1Scanner;
  tier2: ScriptedTier2Gate;
  tier3: ScriptedTier3Evaluator;
  scans: InMemoryScanRepository;
  proposals: RecordingFlavourMergeProposals;
} {
  let counter = 0;
  const deps: AppDeps = {
    clock: { now: () => new Date('2026-01-20T12:00:00.000Z') },
    ids: {
      next: () => {
        counter += 1;
        return `scan-${counter}`;
      },
    },
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    toggles: new StaticToggles(),
    settings: new StaticSettings(),
    logger: newRecordingLogger(),
  };
  const packages = new InMemoryPackageRepository();
  packages.seed(row(source));
  const tier1 = new ScriptedTier1Scanner();
  const tier2 = new ScriptedTier2Gate();
  const tier3 = new ScriptedTier3Evaluator();
  const scans = new InMemoryScanRepository();
  const proposals = new RecordingFlavourMergeProposals();
  const gate = new SkillQuarantineGateService(deps, {
    packages,
    tier1,
    tier2,
    tier3,
    scans,
    proposals,
  });
  return { gate, packages, tier1, tier2, tier3, scans, proposals };
}

function statusOf(packages: InMemoryPackageRepository): string | undefined {
  return packages.rows.get('pkg-1')?.quarantineStatus;
}

describe('SkillQuarantineGateService', () => {
  it('blocks the package at tier one on a high finding and runs no later tier', async () => {
    const { gate, packages, tier1, tier2 } = setup();
    tier1.outcome = {
      value: {
        sarif: {},
        findings: [{ ruleId: 'rule-7', severity: 'high' }],
        declaredIntentMismatch: false,
      },
    };
    const result = await gate.scan(ctx, 'core/example-agent', {});
    expect(result.ok && result.value.failedTier === 1 && result.value.status === 'blocked').toBe(
      true,
    );
    expect(statusOf(packages)).toBe('blocked');
    expect(tier2.calls).toBe(0);
  });

  it('blocks the package at tier one on a declared-intent mismatch', async () => {
    const { gate, tier1 } = setup();
    tier1.outcome = {
      value: { sarif: {}, findings: [], declaredIntentMismatch: true },
    };
    const result = await gate.scan(ctx, 'core/example-agent', {});
    expect(result.ok && result.value.failedTier === 1).toBe(true);
  });

  it('lets medium findings through tier one', async () => {
    const { gate, tier1 } = setup();
    tier1.outcome = {
      value: {
        sarif: {},
        findings: [{ ruleId: 'rule-9', severity: 'medium' }],
        declaredIntentMismatch: false,
      },
    };
    const result = await gate.scan(ctx, 'core/example-agent', {});
    expect(result.ok && result.value.status === 'verified').toBe(true);
  });

  it('blocks the package at tier two when the instruction body has 950 tokens', async () => {
    const { gate, packages, tier2, tier3 } = setup();
    tier2.outcome = { value: { instructionTokens: 950, nearest: null } };
    const result = await gate.scan(ctx, 'core/example-agent', {});
    expect(result.ok && result.value.failedTier === 2).toBe(true);
    expect(statusOf(packages)).toBe('blocked');
    expect(tier3.calls).toBe(0);
  });

  it('blocks a 0.91 duplicate at tier two and proposes a merge or flavour', async () => {
    const { gate, tier2, proposals } = setup();
    tier2.outcome = {
      value: { instructionTokens: 300, nearest: { key: 'core/other-agent', similarity: 0.91 } },
    };
    const result = await gate.scan(ctx, 'core/example-agent', {});
    expect(result.ok && result.value.failedTier === 2).toBe(true);
    expect(proposals.proposals).toEqual([
      { packageKey: 'core/example-agent', nearestKey: 'core/other-agent', similarity: 0.91 },
    ]);
  });

  it('blocks the package at tier three on a negative lift', async () => {
    const { gate, packages, tier3 } = setup();
    tier3.outcome = { value: { skillLift: -0.04, securityRegressions: 0, passAt3: 0.9 } };
    const result = await gate.scan(ctx, 'core/example-agent', {});
    expect(result.ok && result.value.failedTier === 3).toBe(true);
    expect(statusOf(packages)).toBe('blocked');
  });

  it('blocks the package at tier three on a security regression or a low pass rate', async () => {
    const { gate, tier3 } = setup();
    tier3.outcome = { value: { skillLift: 0.2, securityRegressions: 1, passAt3: 0.9 } };
    const regression = await gate.scan(ctx, 'core/example-agent', {});
    expect(regression.ok && regression.value.failedTier === 3).toBe(true);
    tier3.outcome = { value: { skillLift: 0.2, securityRegressions: 0, passAt3: 0.79 } };
    const lowPass = await gate.scan(ctx, 'core/example-agent', {});
    expect(lowPass.ok && lowPass.value.failedTier === 3).toBe(true);
  });

  it('verifies the package on a lift of 0.12 and records one scan per tier', async () => {
    const { gate, packages, scans } = setup();
    const result = await gate.scan(ctx, 'core/example-agent', { tiers: 'all' });
    expect(
      result.ok && result.value.status === 'verified' && result.value.failedTier === null,
    ).toBe(true);
    expect(statusOf(packages)).toBe('verified');
    expect(scans.rows.map((scan) => [scan.tier, scan.passed])).toEqual([
      [1, true],
      [2, true],
      [3, true],
    ]);
  });

  it('leaves the package quarantined when a tier port fails', async () => {
    const { gate, packages, tier3 } = setup();
    tier3.outcome = { error: appError('unavailable', 'sandbox is down') };
    const result = await gate.scan(ctx, 'core/example-agent', {});
    expect(!result.ok && result.error.code === 'unavailable').toBe(true);
    expect(statusOf(packages)).toBe('quarantined');
  });

  it('verifies a core package in static-only mode without a lift evaluation', async () => {
    const { gate, packages, tier3 } = setup('core');
    const result = await gate.scan(ctx, 'core/example-agent', { tiers: 'static_only' });
    expect(result.ok && result.value.status === 'verified').toBe(true);
    expect(statusOf(packages)).toBe('verified');
    expect(tier3.calls).toBe(0);
  });

  it('does not verify an imported package in static-only mode', async () => {
    const { gate, packages } = setup('import');
    const result = await gate.scan(ctx, 'core/example-agent', { tiers: 'static_only' });
    expect(result.ok && result.value.status === 'quarantined').toBe(true);
    expect(statusOf(packages)).toBe('quarantined');
  });
});
