// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  collapseBatchCandidates,
  decideDedupe,
  type DedupeCandidate,
  type DedupeMatch,
} from './dedupe';

const candidate = (overrides: Partial<DedupeCandidate> = {}): DedupeCandidate => ({
  batchKey: 'c1',
  workspaceId: 'ws-1',
  flavour: 'business-rule',
  statement: 'Always validate outbound payloads.',
  ...overrides,
});

const match = (overrides: Partial<DedupeMatch> = {}): DedupeMatch => ({
  workspaceId: 'ws-1',
  unitKey: 'acme/platform/rule-a',
  flavour: 'business-rule',
  status: 'accepted',
  statement: 'Always validate outbound payloads.',
  similarity: 1,
  ...overrides,
});

describe('decideDedupe', () => {
  it('returns NOOP for an identical accepted statement', () => {
    const decision = decideDedupe(candidate(), [match()]);
    expect(decision.op).toBe('NOOP');
    expect(decision.targetUnitKey).toBe('acme/platform/rule-a');
  });

  it('returns UPDATE when the retrieval score meets the threshold even if the wording differs', () => {
    const decision = decideDedupe(
      candidate({ statement: 'Outbound payloads must be checked before sending.' }),
      [match({ statement: 'Always validate outbound payloads.', similarity: 0.9 })],
    );
    expect(decision.op).toBe('UPDATE');
    expect(decision.targetUnitKey).toBe('acme/platform/rule-a');
  });

  it('returns ADD when the retrieval score is below the threshold even if the wording overlaps', () => {
    const decision = decideDedupe(
      candidate({ statement: 'Always validate outbound payloads today.' }),
      [match({ statement: 'Always validate outbound payloads.', similarity: 0.2 })],
    );
    expect(decision.op).toBe('ADD');
    expect(decision.targetUnitKey).toBeNull();
  });

  it('picks the match with the highest retrieval score at or above the threshold', () => {
    const decision = decideDedupe(candidate({ statement: 'Validate payloads on the way out.' }), [
      match({ unitKey: 'acme/platform/rule-a', similarity: 0.86 }),
      match({ unitKey: 'acme/platform/rule-b', similarity: 0.95 }),
      match({ unitKey: 'acme/platform/rule-c', similarity: 0.5 }),
    ]);
    expect(decision.op).toBe('UPDATE');
    expect(decision.targetUnitKey).toBe('acme/platform/rule-b');
  });

  it('never selects UPDATE from a retrieval score outside zero to one or not finite', () => {
    for (const similarity of [Number.NaN, Number.POSITIVE_INFINITY, 1.5, -0.1]) {
      const decision = decideDedupe(candidate({ statement: 'Validate payloads on the way out.' }), [
        match({ similarity }),
      ]);
      expect(decision.op).toBe('ADD');
    }
  });

  it('ignores matches that are not accepted', () => {
    const decision = decideDedupe(candidate(), [match({ status: 'deprecated' })]);
    expect(decision.op).toBe('ADD');
  });
});

describe('collapseBatchCandidates', () => {
  it('ignores matches from other workspaces and collapses duplicate batch candidates', () => {
    const foreign = match({ workspaceId: 'ws-other', unitKey: 'other/key' });
    const decision = decideDedupe(candidate(), [foreign]);
    expect(decision.op).toBe('ADD');

    const batch = collapseBatchCandidates([
      candidate({ batchKey: 'a', statement: 'Same claim.' }),
      candidate({ batchKey: 'b', statement: '  same   claim.  ' }),
      candidate({ batchKey: 'c', statement: 'Different claim.' }),
    ]);
    expect(batch).toHaveLength(2);
  });

  it('keeps identical candidates from different workspaces apart', () => {
    const batch = collapseBatchCandidates([
      candidate({ batchKey: 'a', workspaceId: 'ws-1', statement: 'Same claim.' }),
      candidate({ batchKey: 'b', workspaceId: 'ws-2', statement: 'Same claim.' }),
    ]);
    expect(batch.map((entry) => entry.batchKey)).toEqual(['a', 'b']);
  });
});
