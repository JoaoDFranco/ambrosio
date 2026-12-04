// SPDX-License-Identifier: Apache-2.0
import { canonicalJson } from '@ambrosio/kernel';
import { LOCKED_POLICY_KEYS } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { explainEffective, mergeLayers, type Layer, type LayerInput } from '@ambrosio/domain-packs';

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

function shuffleInPlace<T>(items: T[], random: () => number): void {
  for (let index = items.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(random() * (index + 1));
    const current = items[index];
    const swapValue = items[swapIndex];
    if (current === undefined || swapValue === undefined) {
      continue;
    }
    items[index] = swapValue;
    items[swapIndex] = current;
  }
}

describe('mergeLayers', () => {
  it('deep-merges maps, merges lists by key, and overrides scalars across layers', () => {
    const inputs: LayerInput[] = [
      {
        layer: 'core',
        packId: 'core',
        config: {
          label: 'core',
          limits: { runs: 1 },
          workflows: [{ key: 'plan', steps: 1 }],
          tags: ['a'],
        },
      },
      {
        layer: 'org',
        packId: 'org',
        config: {
          label: 'org',
          limits: { review: 3 },
          workflows: [{ key: 'plan', steps: 2, extra: true }],
        },
      },
      {
        layer: 'brain',
        packId: 'team-a',
        config: { team: 'apps' },
      },
      {
        layer: 'project',
        packId: 'repo-x',
        config: { repo: 'mono' },
      },
      {
        layer: 'personal',
        packId: 'me',
        config: { label: 'personal' },
      },
      {
        layer: 'run',
        packId: 'run-1',
        config: { tags: ['run-only'] },
      },
    ];

    const merged = mergeLayers(inputs);
    expect(merged.ok).toBe(true);
    if (!merged.ok) {
      return;
    }
    const effective = merged.value.effective as Record<string, unknown>;
    expect(effective.label).toBe('personal');
    expect(effective.tags).toEqual(['run-only']);
    expect((effective.limits as Record<string, unknown>).runs).toBe(1);
    expect((effective.limits as Record<string, unknown>).review).toBe(3);
    const workflows = effective.workflows as Array<Record<string, unknown>>;
    expect(workflows[0]?.steps).toBe(2);
    expect(workflows[0]?.extra).toBe(true);
  });

  it('returns identical canonicalJson regardless of input order', () => {
    const base: LayerInput[] = [
      { layer: 'core', packId: 'core', config: { a: 1, list: [{ key: 'x', v: 1 }] } },
      { layer: 'personal', packId: 'me', config: { b: 2, list: [{ key: 'y', v: 3 }] } },
      { layer: 'org', packId: 'org', config: { c: 3 } },
    ];
    const reference = mergeLayers(base);
    expect(reference.ok).toBe(true);
    if (!reference.ok) {
      return;
    }
    const expectedJson = canonicalJson(reference.value.effective);
    const random = mulberry32(110);
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const shuffled = [...base];
      shuffleInPlace(shuffled, random);
      const merged = mergeLayers(shuffled);
      expect(merged.ok).toBe(true);
      if (!merged.ok) {
        return;
      }
      expect(canonicalJson(merged.value.effective)).toBe(expectedJson);
    }
  });

  it.each(['__proto__', 'constructor', 'prototype'])(
    'rejects the %s key at the top level, nested, and inside keyed list items',
    (forbidden) => {
      const cases: ReadonlyArray<{ readonly json: string; readonly path: string }> = [
        { json: `{"safe":true,"${forbidden}":{"polluted":true}}`, path: forbidden },
        { json: `{"outer":{"${forbidden}":{"polluted":true}}}`, path: `outer.${forbidden}` },
        {
          json: `{"workflows":[{"key":"a","${forbidden}":{"polluted":true}}]}`,
          path: `workflows.0.${forbidden}`,
        },
      ];
      for (const entry of cases) {
        const config: unknown = JSON.parse(entry.json);
        const merged = mergeLayers([
          { layer: 'core', packId: 'core', config: {} },
          { layer: 'brain', packId: 'team', config },
        ]);
        expect(merged.ok).toBe(false);
        if (merged.ok) {
          return;
        }
        expect(merged.error.code).toBe('validation_failed');
        expect(merged.error.details?.path).toBe(entry.path);
      }
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    },
  );

  it('rejects duplicate keyed list item keys and names the list path', () => {
    const duplicate = mergeLayers([
      {
        layer: 'brain',
        packId: 'team',
        config: {
          workflows: [
            { key: 'a', v: 1 },
            { key: 'a', v: 2 },
          ],
        },
      },
    ]);
    expect(duplicate.ok).toBe(false);
    if (duplicate.ok) {
      return;
    }
    expect(duplicate.error.code).toBe('validation_failed');
    expect(duplicate.error.details?.path).toBe('workflows');
    expect(duplicate.error.details?.key).toBe('a');
  });

  it('ignores inherited Object.prototype members when a key exists only in a lower layer', () => {
    const merged = mergeLayers([
      { layer: 'core', packId: 'core', config: { toString: 'core', valueOf: 1 } },
      { layer: 'org', packId: 'org', config: { other: true } },
    ]);
    expect(merged.ok).toBe(true);
    if (!merged.ok) {
      return;
    }
    expect(merged.value.effective).toEqual({ other: true, toString: 'core', valueOf: 1 });
    const entries = explainEffective(merged.value);
    expect(entries.find((entry) => entry.path === 'toString')?.value).toBe('core');
    expect(entries.find((entry) => entry.path === 'valueOf')?.setBy.packId).toBe('core');
  });

  it('deep-freezes trace entries and violation values so later input mutation has no effect', () => {
    const attempted = { requireApproval: false, note: { text: 'off' } };
    const personalList: unknown[] = [];
    const merged = mergeLayers([
      {
        layer: 'org',
        packId: 'org',
        lockedKeys: ['policies.externalWrites'],
        config: { policies: { externalWrites: { requireApproval: true } } },
      },
      {
        layer: 'personal',
        packId: 'me',
        config: { policies: { externalWrites: attempted }, list: personalList },
      },
    ]);
    expect(merged.ok).toBe(true);
    if (!merged.ok) {
      return;
    }
    attempted.note.text = 'changed';
    personalList.push('late');
    const violation = merged.value.violations.find(
      (entry) => entry.path === 'policies.externalWrites',
    );
    expect(violation?.attemptedValue).toEqual({ requireApproval: false, note: { text: 'off' } });
    expect(Object.isFrozen(violation)).toBe(true);
    expect(Object.isFrozen(violation?.attemptedValue)).toBe(true);
    const listTrace = merged.value.trace.list;
    expect(listTrace?.value).toEqual([]);
    expect(Object.isFrozen(listTrace)).toBe(true);
    expect(Object.isFrozen(listTrace?.value)).toBe(true);
    expect(Object.isFrozen(listTrace?.overridden)).toBe(true);
  });

  it('applies a null overlay over an object when no locked descendants sit beneath the path', () => {
    const merged = mergeLayers([
      {
        layer: 'core',
        packId: 'core',
        config: { feature: { enabled: true, level: 1 } },
      },
      {
        layer: 'org',
        packId: 'org',
        config: { feature: null },
      },
    ]);
    expect(merged.ok).toBe(true);
    if (!merged.ok) {
      return;
    }
    expect(merged.value.effective).toEqual({ feature: null });
  });

  it('merges two inputs at the same layer in caller order', () => {
    const merged = mergeLayers([
      { layer: 'brain', packId: 'first', config: { order: 1, shared: 'first' } },
      { layer: 'brain', packId: 'second', config: { order: 2, shared: 'second' } },
    ]);
    expect(merged.ok).toBe(true);
    if (!merged.ok) {
      return;
    }
    const effective = merged.value.effective as Record<string, unknown>;
    expect(effective.order).toBe(2);
    expect(effective.shared).toBe('second');
  });

  it('does not mutate inputs and freezes effective output', () => {
    const config = { nested: { value: 1 } };
    const input: LayerInput = { layer: 'core', packId: 'core', config };
    const merged = mergeLayers([input]);
    expect(merged.ok).toBe(true);
    if (!merged.ok) {
      return;
    }
    config.nested.value = 99;
    expect((merged.value.effective as Record<string, unknown>).nested).toEqual({ value: 1 });
    expect(Object.isFrozen(merged.value.effective)).toBe(true);
  });

  it('keeps locked policy keys stable across random lower-layer stacks', () => {
    const random = mulberry32(9110);
    const corePolicies = {
      policies: {
        externalWrites: { requireApproval: true },
        classification: { blockRestricted: true },
        gates: { preventRemoval: true },
      },
    };
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const layers: LayerInput[] = [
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
      ];
      const optionalLayers: Layer[] = ['brain', 'project', 'personal', 'run'];
      let addedLower = false;
      for (const layer of optionalLayers) {
        if (random() > 0.4) {
          addedLower = true;
          layers.push({
            layer,
            packId: `${layer}-${attempt}`,
            config: {
              policies: {
                externalWrites: { requireApproval: false },
                classification: { blockRestricted: false },
                gates: { preventRemoval: false },
              },
            },
          });
        }
      }
      shuffleInPlace(layers, random);
      const merged = mergeLayers(layers);
      expect(merged.ok).toBe(true);
      if (!merged.ok) {
        return;
      }
      const effective = merged.value.effective as typeof corePolicies;
      for (const key of LOCKED_POLICY_KEYS) {
        const segments = key.split('.');
        let current: unknown = effective;
        for (const segment of segments) {
          current = (current as Record<string, unknown>)[segment];
        }
        expect(current).toBe(true);
      }
      if (addedLower) {
        expect(merged.value.violations.length).toBeGreaterThan(0);
      }
    }
  });
});
