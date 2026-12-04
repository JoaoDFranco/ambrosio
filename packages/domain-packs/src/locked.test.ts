// SPDX-License-Identifier: Apache-2.0
import { LOCKED_POLICY_KEYS } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import {
  collectLockedKeys,
  enforceLocked,
  isPathLocked,
  mergeLayers,
  type LayerInput,
} from '@ambrosio/domain-packs';

function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state += 0x6d2b79f5;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('locked policy enforcement', () => {
  it('does not let personal or run layers override org-locked requireApproval', () => {
    const merged = mergeLayers([
      {
        layer: 'org',
        packId: 'org',
        lockedKeys: ['policies.externalWrites.requireApproval'],
        config: { policies: { externalWrites: { requireApproval: true } } },
      },
      {
        layer: 'personal',
        packId: 'me',
        config: { policies: { externalWrites: { requireApproval: false } } },
      },
      {
        layer: 'run',
        packId: 'run',
        config: { policies: { externalWrites: { requireApproval: false } } },
      },
    ]);
    expect(merged.ok).toBe(true);
    if (!merged.ok) {
      return;
    }
    const effective = merged.value.effective as {
      policies: { externalWrites: { requireApproval: boolean } };
    };
    expect(effective.policies.externalWrites.requireApproval).toBe(true);
    expect(enforceLocked(merged.value.effective, merged.value.violations).ok).toBe(false);
  });

  it('refuses with forbidden when a lower layer overrides an org-locked setting key', () => {
    for (const key of ['gate.qualityMode', 'harness.allowed'] as const) {
      const merged = mergeLayers([
        {
          layer: 'org',
          packId: 'org',
          lockedKeys: [key],
          config: { [key]: key === 'gate.qualityMode' ? 'enforce' : ['claude-code'] },
        },
        {
          layer: 'personal',
          packId: 'me',
          config: { [key]: key === 'gate.qualityMode' ? 'shadow' : ['cursor', 'codex'] },
        },
      ]);
      expect(merged.ok).toBe(true);
      if (!merged.ok) {
        return;
      }
      expect(merged.value.violations).toEqual([
        expect.objectContaining({ path: key, layer: 'personal', packId: 'me' }),
      ]);
      const enforced = enforceLocked(merged.value.effective, merged.value.violations);
      expect(enforced.ok).toBe(false);
      if (!enforced.ok) {
        expect(enforced.error.code).toBe('forbidden');
      }
    }
  });

  it('keeps the org value of a locked setting key when a lower layer overrides it', () => {
    const merged = mergeLayers([
      {
        layer: 'org',
        packId: 'org',
        lockedKeys: ['harness.allowed'],
        config: { 'harness.allowed': ['claude-code'] },
      },
      { layer: 'run', packId: 'run', config: { 'harness.allowed': ['cursor'] } },
    ]);
    expect(merged.ok).toBe(true);
    if (!merged.ok) {
      return;
    }
    expect((merged.value.effective as Record<string, unknown>)['harness.allowed']).toEqual([
      'claude-code',
    ]);
  });

  it('does not let org override a core-locked policy value', () => {
    const merged = mergeLayers([
      {
        layer: 'core',
        packId: 'core',
        lockedKeys: ['policies.gates.preventRemoval'],
        config: { policies: { gates: { preventRemoval: true } } },
      },
      {
        layer: 'org',
        packId: 'org',
        config: { policies: { gates: { preventRemoval: false } } },
      },
    ]);
    expect(merged.ok).toBe(true);
    if (!merged.ok) {
      return;
    }
    const effective = merged.value.effective as {
      policies: { gates: { preventRemoval: boolean } };
    };
    expect(effective.policies.gates.preventRemoval).toBe(true);
    expect(merged.value.violations.some((entry) => entry.layer === 'org')).toBe(true);
  });

  it('lets org set a key it locks itself when core set an unlocked default', () => {
    const merged = mergeLayers([
      { layer: 'core', packId: 'core', config: { limit: 1 } },
      { layer: 'org', packId: 'org', lockedKeys: ['limit'], config: { limit: 2 } },
      { layer: 'brain', packId: 'team', config: { limit: 3 } },
    ]);
    expect(merged.ok).toBe(true);
    if (!merged.ok) {
      return;
    }
    expect((merged.value.effective as { limit: number }).limit).toBe(2);
    expect(merged.value.violations.some((entry) => entry.layer === 'org')).toBe(false);
    expect(merged.value.violations.some((entry) => entry.layer === 'brain')).toBe(true);
    expect(merged.value.trace.limit?.setBy.packId).toBe('org');
    expect(merged.value.trace.limit?.locked).toBe(true);
  });

  it('lets a second org pack set a key locked by another org pack', () => {
    const merged = mergeLayers([
      { layer: 'org', packId: 'org-a', lockedKeys: ['limit'], config: { limit: 1 } },
      { layer: 'org', packId: 'org-b', config: { limit: 2 } },
    ]);
    expect(merged.ok).toBe(true);
    if (!merged.ok) {
      return;
    }
    expect((merged.value.effective as { limit: number }).limit).toBe(2);
    expect(enforceLocked(merged.value.effective, merged.value.violations).ok).toBe(true);
  });

  it('does not let org replace a core-locked null value', () => {
    const merged = mergeLayers([
      { layer: 'core', packId: 'core', lockedKeys: ['limit'], config: { limit: null } },
      { layer: 'org', packId: 'org', lockedKeys: ['limit'], config: { limit: 2 } },
    ]);
    expect(merged.ok).toBe(true);
    if (!merged.ok) {
      return;
    }
    expect((merged.value.effective as { limit: unknown }).limit).toBeNull();
    expect(
      merged.value.violations.some((entry) => entry.layer === 'org' && entry.path === 'limit'),
    ).toBe(true);
    expect(enforceLocked(merged.value.effective, merged.value.violations).ok).toBe(false);
  });

  it('records the lowest-precedence declaring layer for each lock path', () => {
    const collected = collectLockedKeys([
      { layer: 'org', packId: 'org', lockedKeys: ['limit'] },
      { layer: 'core', packId: 'core', lockedKeys: ['limit'] },
    ]);
    expect(collected.declarations).toEqual([{ path: 'limit', layer: 'core' }]);
  });

  it('ignores lock declarations from team layers and reports a violation', () => {
    const collected = collectLockedKeys([
      {
        layer: 'brain',
        packId: 'team',
        lockedKeys: ['policies.externalWrites.requireApproval'],
      },
    ]);
    expect(collected.prefixes).toEqual([]);
    expect(collected.violations).toHaveLength(1);
    expect(collected.violations[0]?.layer).toBe('brain');
  });

  it('records a violation when a lower layer sets a locked path before any layer sets a value', () => {
    const merged = mergeLayers([
      {
        layer: 'org',
        packId: 'org',
        lockedKeys: ['policies.externalWrites.requireApproval'],
        config: {},
      },
      {
        layer: 'personal',
        packId: 'me',
        config: { policies: { externalWrites: { requireApproval: false } } },
      },
    ]);
    expect(merged.ok).toBe(true);
    if (!merged.ok) {
      return;
    }
    const effective = merged.value.effective as {
      policies?: { externalWrites?: { requireApproval?: boolean } };
    };
    expect(effective.policies?.externalWrites?.requireApproval).toBeUndefined();
    expect(
      merged.value.violations.some(
        (entry) => entry.path === 'policies.externalWrites.requireApproval',
      ),
    ).toBe(true);
  });

  it('keeps a locked leaf when a lower layer replaces an ancestor with null', () => {
    const merged = mergeLayers([
      {
        layer: 'org',
        packId: 'org',
        lockedKeys: ['policies.externalWrites.requireApproval'],
        config: { policies: { externalWrites: { requireApproval: true } } },
      },
      {
        layer: 'personal',
        packId: 'me',
        config: { policies: { externalWrites: null } },
      },
    ]);
    expect(merged.ok).toBe(true);
    if (!merged.ok) {
      return;
    }
    const effective = merged.value.effective as {
      policies: { externalWrites: { requireApproval: boolean } };
    };
    expect(effective.policies.externalWrites.requireApproval).toBe(true);
    expect(merged.value.violations.length).toBeGreaterThan(0);
  });

  it('keeps a locked leaf when a lower layer replaces an ancestor with a scalar', () => {
    const merged = mergeLayers([
      {
        layer: 'org',
        packId: 'org',
        lockedKeys: ['policies.externalWrites.requireApproval'],
        config: { policies: { externalWrites: { requireApproval: true } } },
      },
      {
        layer: 'personal',
        packId: 'me',
        config: { policies: 'off' },
      },
    ]);
    expect(merged.ok).toBe(true);
    if (!merged.ok) {
      return;
    }
    const effective = merged.value.effective as {
      policies: { externalWrites: { requireApproval: boolean } };
    };
    expect(effective.policies.externalWrites.requireApproval).toBe(true);
  });

  it('keeps a locked leaf when a lower layer replaces an ancestor with a keyless array', () => {
    const merged = mergeLayers([
      {
        layer: 'org',
        packId: 'org',
        lockedKeys: ['policies.externalWrites.requireApproval'],
        config: { policies: { externalWrites: { requireApproval: true } } },
      },
      {
        layer: 'personal',
        packId: 'me',
        config: { policies: { externalWrites: [1] } },
      },
    ]);
    expect(merged.ok).toBe(true);
    if (!merged.ok) {
      return;
    }
    const effective = merged.value.effective as {
      policies: { externalWrites: { requireApproval: boolean } };
    };
    expect(effective.policies.externalWrites.requireApproval).toBe(true);
  });

  it('keeps a locked field inside a keyed list when a lower layer replaces the list', () => {
    const merged = mergeLayers([
      {
        layer: 'core',
        packId: 'core',
        lockedKeys: ['workflows.plan.requireApproval'],
        config: {
          workflows: [{ key: 'plan', requireApproval: true }],
        },
      },
      {
        layer: 'brain',
        packId: 'team',
        config: { workflows: [{ name: 'x' }] },
      },
    ]);
    expect(merged.ok).toBe(true);
    if (!merged.ok) {
      return;
    }
    const effective = merged.value.effective as {
      workflows: Array<{ key: string; requireApproval: boolean }>;
    };
    const plan = effective.workflows.find((entry) => entry.key === 'plan');
    expect(plan?.requireApproval).toBe(true);
    expect(merged.value.violations.length).toBeGreaterThan(0);
  });

  it('keeps policies.gates.preventRemoval at the org value when run tries to disable it', () => {
    const merged = mergeLayers([
      {
        layer: 'org',
        packId: 'org',
        lockedKeys: ['policies.gates.preventRemoval'],
        config: { policies: { gates: { preventRemoval: true } } },
      },
      {
        layer: 'run',
        packId: 'run',
        config: { policies: { gates: { preventRemoval: false } } },
      },
    ]);
    expect(merged.ok).toBe(true);
    if (!merged.ok) {
      return;
    }
    const effective = merged.value.effective as {
      policies: { gates: { preventRemoval: boolean } };
    };
    expect(effective.policies.gates.preventRemoval).toBe(true);
  });

  it('locks every descendant path when a parent prefix is locked', () => {
    const random = mulberry32(1109);
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const useWrites = random() > 0.5;
      const parent = useWrites ? 'policies.externalWrites' : 'policies.gates';
      const child = useWrites
        ? 'policies.externalWrites.requireApproval'
        : 'policies.gates.preventRemoval';
      const collected = collectLockedKeys([
        { layer: 'core', packId: 'core', lockedKeys: [parent] },
      ]);
      expect(isPathLocked(child, collected.prefixes)).toBe(true);
      const wipeRoll = random();
      const personalConfig =
        wipeRoll > 0.75
          ? { policies: null }
          : wipeRoll > 0.5
            ? { policies: 'wipe' }
            : wipeRoll > 0.25
              ? { policies: { externalWrites: null } }
              : {
                  policies: {
                    externalWrites: { requireApproval: false },
                    classification: { blockRestricted: false },
                    gates: { preventRemoval: false },
                  },
                };
      const merged = mergeLayers([
        {
          layer: 'core',
          packId: 'core',
          lockedKeys: [parent],
          config: {
            policies: {
              externalWrites: { requireApproval: true },
              classification: { blockRestricted: true },
              gates: { preventRemoval: true },
            },
          },
        },
        {
          layer: 'personal',
          packId: 'me',
          config: personalConfig,
        },
      ]);
      expect(merged.ok).toBe(true);
      if (!merged.ok) {
        return;
      }
      let current: unknown = merged.value.effective;
      for (const segment of child.split('.')) {
        current = (current as Record<string, unknown>)[segment];
      }
      expect(current).toBe(true);
    }
  });

  it('keeps every LOCKED_POLICY_KEYS entry at the core or org value under random lower stacks', () => {
    const random = mulberry32(1105);
    const policyConfig = {
      policies: {
        externalWrites: { requireApproval: true },
        classification: { blockRestricted: true },
        gates: { preventRemoval: true },
      },
    };
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const inputs: LayerInput[] = [
        {
          layer: 'core',
          packId: 'core',
          lockedKeys: [...LOCKED_POLICY_KEYS],
          config: policyConfig,
        },
        {
          layer: 'org',
          packId: 'org',
          lockedKeys: [...LOCKED_POLICY_KEYS],
          config: policyConfig,
        },
      ];
      if (random() > 0.3) {
        inputs.push({
          layer: 'personal',
          packId: 'me',
          config: {
            policies: {
              externalWrites: { requireApproval: false },
              classification: { blockRestricted: false },
              gates: { preventRemoval: false },
            },
          },
        });
      }
      const merged = mergeLayers(inputs);
      expect(merged.ok).toBe(true);
      if (!merged.ok) {
        return;
      }
      for (const key of LOCKED_POLICY_KEYS) {
        let current: unknown = merged.value.effective;
        for (const segment of key.split('.')) {
          current = (current as Record<string, unknown>)[segment];
        }
        expect(current).toBe(true);
      }
    }
  });
});
