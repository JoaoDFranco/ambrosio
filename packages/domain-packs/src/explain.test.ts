// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { explainEffective, mergeLayers } from '@ambrosio/domain-packs';

describe('explainEffective', () => {
  it('names the pack that set each value and lists overridden values in precedence order', () => {
    const merged = mergeLayers([
      { layer: 'core', packId: 'core', config: { mode: 'safe', limit: 1 } },
      { layer: 'org', packId: 'org', config: { limit: 2 } },
      { layer: 'personal', packId: 'me', config: { mode: 'fast' } },
    ]);
    expect(merged.ok).toBe(true);
    if (!merged.ok) {
      return;
    }
    const entries = explainEffective(merged.value);
    const mode = entries.find((entry) => entry.path === 'mode');
    const limit = entries.find((entry) => entry.path === 'limit');
    expect(mode?.setBy.packId).toBe('me');
    expect(mode?.overridden).toEqual([{ layer: 'core', packId: 'core', value: 'safe' }]);
    expect(limit?.setBy.packId).toBe('org');
    expect(limit?.overridden).toEqual([{ layer: 'core', packId: 'core', value: 1 }]);
    const paths = entries.map((entry) => entry.path);
    expect(paths).toEqual(
      [...paths].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)),
    );
  });

  it('attributes keyed list items without re-attributing untouched entries', () => {
    const merged = mergeLayers([
      {
        layer: 'core',
        packId: 'core',
        config: {
          workflows: [
            { key: 'a', steps: 1 },
            { key: 'b', steps: 2 },
          ],
        },
      },
      {
        layer: 'brain',
        packId: 'team',
        config: { workflows: [{ key: 'a', steps: 3 }] },
      },
      {
        layer: 'run',
        packId: 'run',
        config: { workflows: [{ key: 'c', steps: 9 }] },
      },
    ]);
    expect(merged.ok).toBe(true);
    if (!merged.ok) {
      return;
    }
    const entries = explainEffective(merged.value);
    const untouched = entries.find((entry) => entry.path === 'workflows.b.steps');
    const overridden = entries.find((entry) => entry.path === 'workflows.a.steps');
    const appended = entries.find((entry) => entry.path === 'workflows.c.steps');
    expect(untouched?.setBy.packId).toBe('core');
    expect(untouched?.overridden).toEqual([]);
    expect(overridden?.setBy.packId).toBe('team');
    expect(overridden?.overridden).toEqual([{ layer: 'core', packId: 'core', value: 1 }]);
    expect(appended?.setBy.packId).toBe('run');
    expect(appended?.overridden).toEqual([]);
  });

  it('keeps locked keyed fields attributed to the locking layer', () => {
    const merged = mergeLayers([
      {
        layer: 'core',
        packId: 'core',
        lockedKeys: ['workflows.plan.requireApproval'],
        config: {
          workflows: [{ key: 'plan', requireApproval: true, steps: 1 }],
        },
      },
      {
        layer: 'brain',
        packId: 'team',
        config: {
          workflows: [{ key: 'plan', requireApproval: false, steps: 2 }],
        },
      },
    ]);
    expect(merged.ok).toBe(true);
    if (!merged.ok) {
      return;
    }
    const entries = explainEffective(merged.value);
    const locked = entries.find((entry) => entry.path === 'workflows.plan.requireApproval');
    const steps = entries.find((entry) => entry.path === 'workflows.plan.steps');
    expect(locked?.locked).toBe(true);
    expect(locked?.setBy.packId).toBe('core');
    expect(locked?.value).toBe(true);
    expect(steps?.setBy.packId).toBe('team');
  });

  it('lists an empty list and an empty map set by one layer', () => {
    const merged = mergeLayers([
      { layer: 'core', packId: 'core', config: { tags: ['a'], limit: 1 } },
      { layer: 'project', packId: 'repo', config: { tags: [], extras: {}, reviewers: [] } },
    ]);
    expect(merged.ok).toBe(true);
    if (!merged.ok) {
      return;
    }
    const entries = explainEffective(merged.value);
    const tags = entries.find((entry) => entry.path === 'tags');
    const extras = entries.find((entry) => entry.path === 'extras');
    const reviewers = entries.find((entry) => entry.path === 'reviewers');
    expect(tags?.value).toEqual([]);
    expect(tags?.setBy.packId).toBe('repo');
    expect(extras?.value).toEqual({});
    expect(extras?.setBy.packId).toBe('repo');
    expect(reviewers?.value).toEqual([]);
    expect(reviewers?.setBy.packId).toBe('repo');
  });

  it('flags locked entries and records attempted overrides as violations', () => {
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
    ]);
    expect(merged.ok).toBe(true);
    if (!merged.ok) {
      return;
    }
    const entries = explainEffective(merged.value);
    const lockedEntry = entries.find(
      (entry) => entry.path === 'policies.externalWrites.requireApproval',
    );
    expect(lockedEntry?.locked).toBe(true);
    expect(lockedEntry?.setBy.packId).toBe('org');
    expect(lockedEntry?.value).toBe(true);
    const violation = merged.value.violations.find(
      (entry) => entry.path === 'policies.externalWrites.requireApproval',
    );
    expect(violation?.attemptedValue).toBe(false);
    expect(violation?.layer).toBe('personal');
  });
});
