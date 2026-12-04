// SPDX-License-Identifier: Apache-2.0
import { LOCKED_POLICY_KEYS } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { explainEffective } from './explain';
import { enforceLocked } from './locked';
import { resolveConfigurationChain, type ConfigurationChainInput } from './resolve';

function chain(overrides: Partial<ConfigurationChainInput> = {}): ConfigurationChainInput {
  return {
    core: {
      packId: 'core',
      config: {
        label: 'core',
        policies: { externalWrites: { requireApproval: false } },
      },
    },
    org: {
      packId: 'example-org',
      lockedKeys: [...LOCKED_POLICY_KEYS],
      config: { policies: { externalWrites: { requireApproval: true } } },
    },
    brains: [
      {
        brainKey: 'team:alpha',
        order: 0,
        packId: 'alpha-brain',
        config: { label: 'alpha', shared: 'alpha' },
      },
      {
        brainKey: 'team:beta',
        order: 1,
        packId: 'beta-brain',
        config: { label: 'beta' },
      },
    ],
    project: { packId: 'project-one', config: { projectOnly: true } },
    personal: { packId: 'me', config: { personalOnly: true } },
    ...overrides,
  };
}

function effectiveOf(input: ConfigurationChainInput): Record<string, unknown> {
  const merged = resolveConfigurationChain(input);
  expect(merged.ok).toBe(true);
  if (!merged.ok) {
    throw new Error('expected merge to succeed');
  }
  return merged.value.effective;
}

describe('resolveConfigurationChain', () => {
  it('lets a brain with a higher binding order override a brain with a lower order', () => {
    const effective = effectiveOf(chain());
    expect(effective['label']).toBe('beta');
    expect(effective['shared']).toBe('alpha');
  });

  it('orders brains by binding order even when the caller lists them out of order', () => {
    const base = chain();
    const effective = effectiveOf(chain({ brains: [...base.brains].reverse() }));
    expect(effective['label']).toBe('beta');
  });

  it('applies project, personal and run layers above brains', () => {
    const effective = effectiveOf(
      chain({
        project: { packId: 'project-one', config: { label: 'project' } },
        personal: { packId: 'me', config: { label: 'personal' } },
        run: { packId: 'run', config: { label: 'run' } },
      }),
    );
    expect(effective['label']).toBe('run');
    const withoutRun = effectiveOf(
      chain({ project: { packId: 'project-one', config: { label: 'project' } } }),
    );
    expect(withoutRun['label']).toBe('project');
  });

  it('rejects two brains that share a binding order', () => {
    const base = chain();
    const duplicate = resolveConfigurationChain(
      chain({
        brains: [
          ...base.brains,
          { brainKey: 'team:gamma', order: 1, packId: 'gamma-brain', config: {} },
        ],
      }),
    );
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) {
      expect(duplicate.error.code).toBe('validation_failed');
      expect(duplicate.error.details?.['brainKeys']).toEqual(['team:beta', 'team:gamma']);
    }
  });

  it('rejects a negative or fractional binding order', () => {
    for (const order of [-1, 1.5, Number.NaN]) {
      const result = resolveConfigurationChain(
        chain({
          brains: [{ brainKey: 'team:alpha', order, packId: 'alpha-brain', config: {} }],
        }),
      );
      expect(result.ok).toBe(false);
    }
  });

  it('rejects the same brain key mounted twice', () => {
    const result = resolveConfigurationChain(
      chain({
        brains: [
          { brainKey: 'team:alpha', order: 0, packId: 'alpha-a', config: { a: 1 } },
          { brainKey: 'team:alpha', order: 1, packId: 'alpha-b', config: { a: 2 } },
        ],
      }),
    );
    expect(result.ok).toBe(false);
  });

  it('keeps an org-locked key when brains, project and personal packs override it', () => {
    const override = { policies: { externalWrites: { requireApproval: false } } };
    const input = chain({
      brains: [{ brainKey: 'team:alpha', order: 0, packId: 'alpha-brain', config: override }],
      project: { packId: 'project-one', config: override },
      personal: { packId: 'me', config: override },
    });
    const merged = resolveConfigurationChain(input);
    expect(merged.ok).toBe(true);
    if (!merged.ok) {
      return;
    }
    const effective = merged.value.effective as {
      policies: { externalWrites: { requireApproval: boolean } };
    };
    expect(effective.policies.externalWrites.requireApproval).toBe(true);
    expect(merged.value.violations.length).toBeGreaterThan(0);
    expect(enforceLocked(merged.value.effective, merged.value.violations).ok).toBe(false);
  });

  it('names the brain that set a value in the explain output', () => {
    const merged = resolveConfigurationChain(chain());
    expect(merged.ok).toBe(true);
    if (!merged.ok) {
      return;
    }
    const entries = explainEffective(merged.value, {
      brainKeys: new Map([
        ['alpha-brain', 'team:alpha'],
        ['beta-brain', 'team:beta'],
      ]),
    });
    const label = entries.find((entry) => entry.path === 'label');
    expect(label?.setBy).toMatchObject({ layer: 'brain', brainKey: 'team:beta' });
    expect(label?.overridden.find((entry) => entry.layer === 'brain')?.brainKey).toBe('team:alpha');
    const shared = entries.find((entry) => entry.path === 'shared');
    expect(shared?.setBy.brainKey).toBe('team:alpha');
    const personal = entries.find((entry) => entry.path === 'personalOnly');
    expect(personal?.setBy.brainKey).toBeUndefined();
  });
});
