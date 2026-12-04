// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import type { KnowledgeReference } from '@ambrosio/schemas';

import {
  applySignal,
  RUN_OUTCOME_MERGED_WITHOUT_COMMENT_DELTA,
  RUN_OUTCOME_SAME_POINT_COMMENT_DELTA,
} from './signals';

const gitSha = 'e'.repeat(40);

function baseReference(): KnowledgeReference {
  return {
    key: 'implementer-backend/ref/example@r1',
    agents: ['implementer-backend'],
    layer: 'team',
    kind: 'check',
    body: 'Verify flag coverage before finishing.',
    pointers: [{ kind: 'pr', ref: 'acme/repo#3', mergedSha: gitSha }],
    appliesWhen: {},
    origin: 'machine',
    source: { kind: 'verdict' },
    status: 'active',
    weight: 0.2,
    usage: { injected: 1, cited: 1 },
    lastVerifiedSha: gitSha,
  };
}

describe('applySignal', () => {
  it('lowers weight on a false-positive verdict and clamps weight to the unit interval', () => {
    const reference = baseReference();
    const updated = applySignal(reference, { kind: 'verdict', falsePositive: true });
    expect(updated.ok).toBe(true);
    if (!updated.ok) {
      throw new Error('expected success');
    }
    expect(updated.value.reference.weight).toBeLessThan(reference.weight);
    expect(updated.value.reference.weight).toBeGreaterThanOrEqual(0);

    const heavy = { ...reference, weight: 0.02 };
    const clamped = applySignal(heavy, { kind: 'verdict', falsePositive: true });
    expect(clamped.ok).toBe(true);
    if (!clamped.ok) {
      throw new Error('expected success');
    }
    expect(clamped.value.reference.weight).toBe(0);
  });

  it('re-anchors identical snippets and marks changed snippets stale', () => {
    const reference = baseReference();
    const reanchored = applySignal(reference, {
      kind: 'sweep',
      snippetHash: 'hash-a',
      observedSnippetHash: 'hash-a',
      verifiedSha: 'b'.repeat(40),
    });
    expect(reanchored.ok).toBe(true);
    if (!reanchored.ok) {
      throw new Error('expected success');
    }
    expect(reanchored.value.reanchored).toBe(true);
    expect(reanchored.value.reference.lastVerifiedSha).toBe('b'.repeat(40));

    const stale = applySignal(reference, {
      kind: 'sweep',
      snippetHash: 'hash-a',
      observedSnippetHash: 'hash-b',
      verifiedSha: 'b'.repeat(40),
    });
    expect(stale.ok).toBe(true);
    if (!stale.ok) {
      throw new Error('expected success');
    }
    expect(stale.value.reference.status).toBe('stale');
    expect(stale.value.reference.key).toBe('implementer-backend/ref/example@r2');
  });

  it('marks only active references stale on sweep mismatch and leaves other statuses unchanged', () => {
    const sweepMismatch = {
      kind: 'sweep' as const,
      snippetHash: 'hash-a',
      observedSnippetHash: 'hash-b' as string | null,
      verifiedSha: 'b'.repeat(40),
    };

    const candidate = { ...baseReference(), status: 'candidate' as const };
    const candidateResult = applySignal(candidate, sweepMismatch);
    expect(candidateResult.ok).toBe(true);
    if (!candidateResult.ok) {
      throw new Error('expected success');
    }
    expect(candidateResult.value.reference.status).toBe('candidate');
    expect(candidateResult.value.reference.key).toBe(candidate.key);

    const alreadyStale = { ...baseReference(), status: 'stale' as const };
    const staleResult = applySignal(alreadyStale, sweepMismatch);
    expect(staleResult.ok).toBe(true);
    if (!staleResult.ok) {
      throw new Error('expected success');
    }
    expect(staleResult.value.reference.status).toBe('stale');
    expect(staleResult.value.reference.key).toBe(alreadyStale.key);

    const retired = { ...baseReference(), status: 'retired' as const };
    const retiredResult = applySignal(retired, sweepMismatch);
    expect(retiredResult.ok).toBe(true);
    if (!retiredResult.ok) {
      throw new Error('expected success');
    }
    expect(retiredResult.value.reference.status).toBe('retired');
    expect(retiredResult.value.reference.key).toBe(retired.key);
  });

  it('adjusts weight and usage counters from run outcomes without decreasing counters', () => {
    const reference = baseReference();
    const mergedBoost = applySignal(reference, {
      kind: 'run_outcome',
      cited: true,
      prMerged: true,
      commentOnSamePoint: false,
    });
    expect(mergedBoost.ok).toBe(true);
    if (!mergedBoost.ok) {
      throw new Error('expected success');
    }
    expect(mergedBoost.value.reference.weight).toBeCloseTo(
      reference.weight + RUN_OUTCOME_MERGED_WITHOUT_COMMENT_DELTA,
    );

    const samePoint = applySignal(reference, {
      kind: 'run_outcome',
      cited: true,
      prMerged: true,
      commentOnSamePoint: true,
    });
    expect(samePoint.ok).toBe(true);
    if (!samePoint.ok) {
      throw new Error('expected success');
    }
    expect(samePoint.value.reference.weight).toBeCloseTo(
      reference.weight + RUN_OUTCOME_SAME_POINT_COMMENT_DELTA,
    );

    const withCounters = applySignal(reference, {
      kind: 'run_outcome',
      cited: false,
      prMerged: false,
      commentOnSamePoint: false,
      injectedDelta: 2,
      citedDelta: -5,
    });
    expect(withCounters.ok).toBe(true);
    if (!withCounters.ok) {
      throw new Error('expected success');
    }
    expect(withCounters.value.reference.usage.injected).toBe(reference.usage.injected + 2);
    expect(withCounters.value.reference.usage.cited).toBe(reference.usage.cited);
  });

  it('returns no exemplar candidate when learning from colleague code is off', () => {
    const reference = baseReference();
    const result = applySignal(
      reference,
      {
        kind: 'merged_code',
        agentKey: 'implementer-backend',
        layer: 'team',
        body: 'Prefer the legacy path when the flag is off.',
        pointers: [{ kind: 'pr', ref: 'acme/repo#8', mergedSha: gitSha }],
        appliesWhen: {},
        prMerged: true,
        authoredByMe: false,
        mergedSha: gitSha,
        candidateKey: 'implementer-backend/ref/colleague@r1',
      },
      { fromColleagueCode: false },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('expected success');
    }
    expect(result.value.exemplarCandidate).toBeUndefined();
  });

  it('creates an exemplar candidate when learning from colleague code is on', () => {
    const reference = baseReference();
    const result = applySignal(
      reference,
      {
        kind: 'merged_code',
        agentKey: 'implementer-backend',
        layer: 'team',
        body: 'Prefer the legacy path when the flag is off.',
        pointers: [{ kind: 'pr', ref: 'acme/repo#8', mergedSha: gitSha }],
        appliesWhen: {},
        prMerged: true,
        authoredByMe: false,
        mergedSha: gitSha,
        candidateKey: 'implementer-backend/ref/colleague@r1',
      },
      { fromColleagueCode: true },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('expected success');
    }
    expect(result.value.exemplarCandidate?.status).toBe('candidate');
    expect(result.value.exemplarCandidate?.origin).toBe('machine');
    expect(result.value.exemplarCandidate?.kind).toBe('exemplar');
    expect(result.value.exemplarCandidate?.source).toEqual({ kind: 'merged_code' });
    expect(result.value.exemplarCandidate?.lastVerifiedSha).toBe(gitSha);
  });

  it('rejects a merged_code signal whose pull request pointer carries a different merge sha', () => {
    const result = applySignal(
      baseReference(),
      {
        kind: 'merged_code',
        agentKey: 'implementer-backend',
        layer: 'team',
        body: 'Prefer the legacy path when the flag is off.',
        pointers: [{ kind: 'pr', ref: 'acme/repo#8', mergedSha: 'f'.repeat(40) }],
        appliesWhen: {},
        prMerged: true,
        authoredByMe: false,
        mergedSha: gitSha,
        candidateKey: 'implementer-backend/ref/colleague@r1',
      },
      { fromColleagueCode: true },
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('expected failure');
    }
    expect(result.error.code).toBe('validation_failed');
  });
});
