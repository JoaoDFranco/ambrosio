// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { canAutoApply, classifyBagChange, type BagChange } from './curation';

const referenceTarget = { kind: 'reference' as const, key: 'implementer-backend/ref/example@r1' };

describe('classifyBagChange', () => {
  it('classifies counters and re-anchoring as A, new references as B, retirements as C, normative as D', () => {
    const counter: BagChange = {
      target: referenceTarget,
      kind: 'usage_counter',
      field: 'cited',
      before: 1,
      after: 2,
    };
    expect(classifyBagChange(counter)).toEqual({ ok: true, value: 'A' });

    const reanchor: BagChange = {
      target: referenceTarget,
      kind: 'reanchor',
      beforeSha: 'a'.repeat(40),
      afterSha: 'b'.repeat(40),
      identicalSnippet: true,
    };
    expect(classifyBagChange(reanchor)).toEqual({ ok: true, value: 'A' });

    const created: BagChange = {
      target: referenceTarget,
      kind: 'new_reference',
      referenceKey: 'implementer-backend/ref/new@r1',
    };
    expect(classifyBagChange(created)).toEqual({ ok: true, value: 'B' });

    const retirement: BagChange = {
      target: referenceTarget,
      kind: 'retirement',
      referenceKey: 'implementer-backend/ref/old@r3',
    };
    expect(classifyBagChange(retirement)).toEqual({ ok: true, value: 'C' });

    const merge: BagChange = {
      target: referenceTarget,
      kind: 'merge',
      referenceKey: 'implementer-backend/ref/merged@r2',
    };
    expect(classifyBagChange(merge)).toEqual({ ok: true, value: 'C' });

    const split: BagChange = {
      target: referenceTarget,
      kind: 'split',
      referenceKey: 'implementer-backend/ref/split@r2',
    };
    expect(classifyBagChange(split)).toEqual({ ok: true, value: 'C' });

    const normative: BagChange = {
      target: referenceTarget,
      kind: 'normative',
      text: 'Services must never skip the migration gate.',
    };
    expect(classifyBagChange(normative)).toEqual({ ok: true, value: 'D' });
  });

  it('auto-applies Class A only when bags.autoApplyMetadata is on', () => {
    const change: BagChange = {
      target: referenceTarget,
      kind: 'weight',
      before: 0.4,
      after: 0.5,
    };
    expect(canAutoApply(change, { autoApplyMetadata: false })).toEqual({ ok: true, value: false });
    expect(canAutoApply(change, { autoApplyMetadata: true })).toEqual({ ok: true, value: true });
  });

  it('rejects changes that target an agent package directory with invariant_violated', () => {
    const change: BagChange = {
      target: { kind: 'agent_package', path: 'packs/core/agents/implementer-backend' },
      kind: 'weight',
      before: 0.4,
      after: 0.5,
    };
    const classified = classifyBagChange(change);
    expect(classified.ok).toBe(false);
    if (classified.ok) {
      throw new Error('expected failure');
    }
    expect(classified.error.code).toBe('invariant_violated');
  });

  it('does not auto-apply a sha change or re-anchor that has no previous value to restore', () => {
    const toggles = { autoApplyMetadata: true };
    const unsetSha: BagChange = {
      target: referenceTarget,
      kind: 'last_verified_sha',
      before: undefined,
      after: 'b'.repeat(40),
    };
    expect(canAutoApply(unsetSha, toggles)).toEqual({ ok: true, value: false });
    expect(canAutoApply({ ...unsetSha, before: 'a'.repeat(40) }, toggles)).toEqual({
      ok: true,
      value: true,
    });

    const unsetReanchor: BagChange = {
      target: referenceTarget,
      kind: 'reanchor',
      beforeSha: undefined,
      afterSha: 'b'.repeat(40),
      identicalSnippet: true,
    };
    expect(canAutoApply(unsetReanchor, toggles)).toEqual({ ok: true, value: false });
    expect(canAutoApply({ ...unsetReanchor, beforeSha: 'a'.repeat(40) }, toggles)).toEqual({
      ok: true,
      value: true,
    });
  });
});
