// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { hashPayload } from '@ambrosio/kernel';

import {
  batchHash,
  verifyBatchApproval,
  verifyExactApproval,
  verifyExactApprovalBinding,
  type ExactApprovalSubject,
  type LiveState,
} from './exact-approval';

const payload = { statement: 'Billing runs nightly.', tags: ['a', 'b'] };
const sha = `git:${'a'.repeat(40)}`;
const otherSha = `git:${'b'.repeat(40)}`;

const subject: ExactApprovalSubject = {
  baseRev: 3,
  payloadHash: hashPayload(payload),
  groundTruthSha: sha,
};
const live: LiveState = { currentRev: 3, writtenPayload: payload, liveGroundTruthSha: sha };

function codeOf(result: ReturnType<typeof verifyExactApproval>): string | null {
  return result.ok ? null : result.error.code;
}

function binding(s: ExactApprovalSubject, l: LiveState): ReturnType<typeof verifyExactApproval> {
  return verifyExactApprovalBinding({
    currentRev: l.currentRev,
    baseRev: s.baseRev,
    payload: l.writtenPayload,
    payloadHash: s.payloadHash,
    ...(s.groundTruthSha !== undefined ? { groundTruthSha: s.groundTruthSha } : {}),
    ...(l.liveGroundTruthSha !== undefined ? { liveGroundTruthSha: l.liveGroundTruthSha } : {}),
  });
}

describe('exact approval', () => {
  it('accepts an unchanged revision, payload and ground truth', () => {
    expect(verifyExactApproval(subject, live).ok).toBe(true);
    expect(binding(subject, live).ok).toBe(true);
  });

  it('returns payload_hash_mismatch when the live payload cannot be hashed', () => {
    const bad: LiveState = { ...live, writtenPayload: { value: Number.NaN } };
    const result = verifyExactApproval(subject, bad);
    expect(result.ok ? null : result.error.code).toBe('payload_hash_mismatch');
  });

  const cases: readonly { name: string; live: LiveState; code: string }[] = [
    { name: 'a changed revision', live: { ...live, currentRev: 4 }, code: 'base_revision_changed' },
    {
      name: 'one mutated payload field',
      live: { ...live, writtenPayload: { ...payload, statement: 'Billing runs hourly.' } },
      code: 'payload_hash_mismatch',
    },
    {
      name: 'a changed ground truth',
      live: { ...live, liveGroundTruthSha: otherSha },
      code: 'ground_truth_changed',
    },
    {
      name: 'a missing live ground truth',
      live: { currentRev: 3, writtenPayload: payload },
      code: 'ground_truth_changed',
    },
  ];

  for (const entry of cases) {
    it(`rejects ${entry.name} with the same code in both forms`, () => {
      expect(codeOf(verifyExactApproval(subject, entry.live))).toBe(entry.code);
      expect(codeOf(binding(subject, entry.live))).toBe(entry.code);
    });
  }

  it('reports both revisions when the base revision changed', () => {
    const result = verifyExactApproval(subject, { ...live, currentRev: 9 });
    expect(!result.ok && result.error.details).toEqual({ baseRev: 3, currentRev: 9 });
  });

  it('checks the revision before the payload', () => {
    const result = verifyExactApproval(subject, { ...live, currentRev: 9, writtenPayload: {} });
    expect(codeOf(result)).toBe('base_revision_changed');
  });

  it('skips the ground-truth check only when the proposal carries none', () => {
    const plain: ExactApprovalSubject = { baseRev: 3, payloadHash: subject.payloadHash };
    expect(verifyExactApproval(plain, { currentRev: 3, writtenPayload: payload }).ok).toBe(true);
  });
});

describe('batch approval', () => {
  const payloadB = { statement: 'Another statement.' };
  const subjectB: ExactApprovalSubject = { baseRev: 1, payloadHash: hashPayload(payloadB) };
  const liveB: LiveState = { currentRev: 1, writtenPayload: payloadB };
  const token = batchHash([subject.payloadHash, subjectB.payloadHash]);

  it('computes the same batch hash for any order', () => {
    expect(token).toBe(batchHash([subjectB.payloadHash, subject.payloadHash]));
    expect(token).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('accepts a reordered batch', () => {
    expect(verifyBatchApproval(token, [subjectB, subject], [liveB, live]).ok).toBe(true);
  });

  it('rejects a batch with an added item', () => {
    const extra: ExactApprovalSubject = { baseRev: 0, payloadHash: hashPayload({ x: 1 }) };
    const extraLive: LiveState = { currentRev: 0, writtenPayload: { x: 1 } };
    const result = verifyBatchApproval(token, [subject, subjectB, extra], [live, liveB, extraLive]);
    expect(result.ok ? null : result.error.code).toBe('payload_hash_mismatch');
  });

  it('rejects a batch whose live states differ in length', () => {
    const result = verifyBatchApproval(token, [subject, subjectB], [live]);
    expect(result.ok ? null : result.error.code).toBe('payload_hash_mismatch');
  });

  it('rejects a batch when one item has drifted', () => {
    const result = verifyBatchApproval(
      token,
      [subject, subjectB],
      [live, { ...liveB, currentRev: 2 }],
    );
    expect(result.ok ? null : result.error.code).toBe('base_revision_changed');
  });
});
