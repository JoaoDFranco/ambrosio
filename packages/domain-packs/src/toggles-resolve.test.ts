// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { LOCKED_POLICY_KEYS } from '@ambrosio/schemas';

import {
  isToggleOn,
  resolvePolicies,
  resolveSettings,
  resolveToggles,
  type ToggleLayerInput,
} from './toggles-resolve';

describe('resolveToggles defaults', () => {
  it('matches registry defaults for conservative toggles and trial or shadow modes', () => {
    const resolution = resolveToggles([]);
    const byKey = new Map(resolution.toggles.map((entry) => [entry.key, entry]));
    expect(byKey.get('tickets.writes.enabled')?.mode).toBe('off');
    expect(byKey.get('dream.enabled')?.mode).toBe('shadow');
    expect(byKey.get('agents.import')?.mode).toBe('trial');
    expect(byKey.get('intake.enabled')?.mode).toBe('locked_on');
    expect(byKey.get('models.local')?.mode).toBe('on');
    expect(byKey.get('supervisor.concurrentWorkspaces')?.mode).toBe('off');
    expect([...byKey.keys()] as string[]).not.toContain('gateway.cursorOnly');
  });

  it('starts every added mandatory toggle as locked_on and locked', () => {
    const resolution = resolveToggles([]);
    const byKey = new Map(resolution.toggles.map((entry) => [entry.key, entry]));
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
    ] as const) {
      expect(byKey.get(key)?.mode).toBe('locked_on');
      expect(byKey.get(key)?.locked).toBe(true);
    }
  });
});

describe('locked_on enforcement', () => {
  it('records violations when personal layers attempt to disable mandatory toggles', () => {
    const layers: ToggleLayerInput[] = [
      {
        layer: 'personal',
        packId: 'mine',
        config: {
          toggles: {
            'intake.enabled': 'off',
            'security.skillSpectorGate': 'off',
            'ingest.dlqReplay': 'off',
          },
        },
      },
    ];
    const resolution = resolveToggles(layers);
    const intake = resolution.toggles.find((entry) => entry.key === 'intake.enabled');
    const gate = resolution.toggles.find((entry) => entry.key === 'security.skillSpectorGate');
    const replay = resolution.toggles.find((entry) => entry.key === 'ingest.dlqReplay');
    expect(intake?.mode).toBe('locked_on');
    expect(gate?.mode).toBe('locked_on');
    expect(replay?.mode).toBe('locked_on');
    expect(resolution.violations).toHaveLength(3);
  });

  it('ignores unknown toggle keys and invalid modes while keeping prior values', () => {
    const layers: ToggleLayerInput[] = [
      {
        layer: 'brain',
        packId: 'team-a',
        config: {
          toggles: {
            'not.a.toggle': 'on',
            'dream.enabled': 'not-a-mode',
          },
        },
      },
    ];
    const resolution = resolveToggles(layers);
    expect(resolution.violations).toHaveLength(2);
    expect(resolution.toggles.find((entry) => entry.key === 'dream.enabled')?.mode).toBe('shadow');
  });

  it('blocks org-locked toggle keys from team or run overrides', () => {
    const layers: ToggleLayerInput[] = [
      {
        layer: 'org',
        packId: 'org',
        lockedKeys: ['prsync.enabled'],
        config: { toggles: { 'prsync.enabled': 'on' } },
      },
      {
        layer: 'run',
        packId: 'run-1',
        config: { toggles: { 'prsync.enabled': 'off' } },
      },
    ];
    const resolution = resolveToggles(layers);
    expect(resolution.toggles.find((entry) => entry.key === 'prsync.enabled')?.mode).toBe('on');
    expect(resolution.toggles.find((entry) => entry.key === 'prsync.enabled')?.locked).toBe(true);
    expect(resolution.violations).toEqual([
      expect.objectContaining({
        key: 'prsync.enabled',
        layer: 'run',
        packId: 'run-1',
        attemptedMode: 'off',
      }),
    ]);
  });

  it('applies the declaring org value for a locked toggle and blocks downstream layers', () => {
    const layers: ToggleLayerInput[] = [
      {
        layer: 'org',
        packId: 'org',
        lockedKeys: ['tickets.writes.enabled'],
        config: { toggles: { 'tickets.writes.enabled': 'on' } },
      },
      {
        layer: 'brain',
        packId: 'team-a',
        config: { toggles: { 'tickets.writes.enabled': 'off' } },
      },
      {
        layer: 'run',
        packId: 'run-1',
        config: { toggles: { 'tickets.writes.enabled': 'off' } },
      },
    ];
    const resolution = resolveToggles(layers);
    const ticketWrites = resolution.toggles.find((entry) => entry.key === 'tickets.writes.enabled');
    expect(ticketWrites?.mode).toBe('on');
    expect(ticketWrites?.setBy).toBe('org');
    expect(ticketWrites?.locked).toBe(true);
    expect(resolution.violations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: 'tickets.writes.enabled',
          layer: 'brain',
          attemptedMode: 'off',
        }),
        expect.objectContaining({
          key: 'tickets.writes.enabled',
          layer: 'run',
          attemptedMode: 'off',
        }),
      ]),
    );
  });
});

describe('isToggleOn', () => {
  it('is true only for on and locked_on modes', () => {
    expect(isToggleOn('on')).toBe(true);
    expect(isToggleOn('locked_on')).toBe(true);
    expect(isToggleOn('off')).toBe(false);
    expect(isToggleOn('shadow')).toBe(false);
    expect(isToggleOn('trial')).toBe(false);
  });
});

describe('resolveSettings', () => {
  it('rejects out-of-range prsync.activeIntervalSec and keeps the default', () => {
    const resolution = resolveSettings([
      {
        layer: 'personal',
        packId: 'mine',
        config: { settings: { 'prsync.activeIntervalSec': 200 } },
      },
    ]);
    expect(resolution.settings['prsync.activeIntervalSec']).toBe(90);
    expect(resolution.settings['runs.maxConcurrent']).toBe(2);
    expect(resolution.settings['review.roundCap']).toBe(3);
    expect(resolution.settings['intake.maxQuestionsPerRound']).toBe(7);
    expect(resolution.violations).toHaveLength(1);
  });

  it('rejects invalid sweep.at, malformed intake.budgets, and non-integer settings', () => {
    const resolution = resolveSettings([
      {
        layer: 'personal',
        packId: 'mine',
        config: {
          settings: {
            'sweep.at': '25:99',
            'intake.budgets': {
              baseline: { minutes: -1, researchers: 1 },
              standard: { minutes: 15, researchers: 2 },
              deep: { minutes: 45, researchers: 4 },
            },
            'runs.maxConcurrent': 2.5,
          },
        },
      },
    ]);
    expect(resolution.settings['sweep.at']).toBe('05:00');
    expect(resolution.settings['intake.budgets'].baseline.minutes).toBe(5);
    expect(resolution.settings['runs.maxConcurrent']).toBe(2);
    expect(resolution.violations).toHaveLength(3);
    expect(resolution.violations.map((entry) => entry.key).sort()).toEqual([
      'intake.budgets',
      'runs.maxConcurrent',
      'sweep.at',
    ]);
  });
});

describe('resolveSettings for added keys', () => {
  it('resolves the documented defaults for the harness, gate and signal settings', () => {
    const resolution = resolveSettings([]);
    expect(resolution.settings['harness.default']).toBe('claude-code');
    expect(resolution.settings['harness.allowed']).toEqual([
      'cursor',
      'claude-code',
      'codex',
      'gemini',
      'opencode',
    ]);
    expect(resolution.settings['gate.qualityMode']).toBe('shadow');
    expect(resolution.settings['gate.netRegressionLimit']).toBe(-2);
    expect(resolution.settings['signals.defaultPolicy']).toBe('P2_queue_draft');
    expect(resolution.violations).toHaveLength(0);
  });

  it('refuses gate.netRegressionLimit values of 0 and -11 and an empty harness.allowed list', () => {
    const resolution = resolveSettings([
      {
        layer: 'personal',
        packId: 'mine',
        config: {
          settings: {
            'gate.netRegressionLimit': 0,
            'harness.allowed': [],
          },
        },
      },
      {
        layer: 'run',
        packId: 'run-1',
        config: { 'gate.netRegressionLimit': -11 },
      },
    ]);
    expect(resolution.settings['gate.netRegressionLimit']).toBe(-2);
    expect(resolution.settings['harness.allowed']).toHaveLength(5);
    expect(resolution.violations.map((entry) => entry.key).sort()).toEqual([
      'gate.netRegressionLimit',
      'gate.netRegressionLimit',
      'harness.allowed',
    ]);
  });

  it('accepts a narrower harness.allowed list and a negative net regression limit', () => {
    const resolution = resolveSettings([
      {
        layer: 'org',
        packId: 'org',
        config: { settings: { 'harness.allowed': ['claude-code'], 'gate.netRegressionLimit': -5 } },
      },
    ]);
    expect(resolution.settings['harness.allowed']).toEqual(['claude-code']);
    expect(resolution.settings['gate.netRegressionLimit']).toBe(-5);
    expect(resolution.violations).toHaveLength(0);
  });
});

describe('resolvePolicies', () => {
  it('keeps every locked policy true and records violations when lower layers weaken them', () => {
    const corePolicies = {
      policies: {
        externalWrites: { requireApproval: true },
        classification: { blockRestricted: true },
        gates: { preventRemoval: true },
      },
    };
    const layers: ToggleLayerInput[] = [
      {
        layer: 'core',
        packId: 'core',
        lockedKeys: [...LOCKED_POLICY_KEYS],
        config: corePolicies,
      },
      {
        layer: 'org',
        packId: 'org',
        lockedKeys: [...LOCKED_POLICY_KEYS],
        config: corePolicies,
      },
      {
        layer: 'personal',
        packId: 'mine',
        config: {
          policies: {
            externalWrites: { requireApproval: false },
            classification: { blockRestricted: false },
            gates: { preventRemoval: false },
          },
        },
      },
    ];
    const resolution = resolvePolicies(layers);
    for (const key of LOCKED_POLICY_KEYS) {
      expect(resolution.policies[key]).toBe(true);
    }
    expect(
      resolution.violations.some((entry) => entry.path === 'policies.gates.preventRemoval'),
    ).toBe(true);
  });
});
