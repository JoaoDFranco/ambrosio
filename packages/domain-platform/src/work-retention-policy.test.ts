// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { decideRetention, type RetentionCandidate } from './work-retention-policy';

const NOW = '2026-06-01T00:00:00.000Z';

function runStep(
  id: string,
  daysAgo: number | null,
  cited: { evidence?: boolean; ledger?: boolean } = {},
): RetentionCandidate {
  return {
    table: 'public.run_step',
    id,
    runId: `run-${id}`,
    retrospectiveCompletedAt:
      daysAgo === null ? null : new Date(Date.parse(NOW) - daysAgo * 86_400_000).toISOString(),
    citedByEvidence: cited.evidence ?? false,
    citedByUseLedger: cited.ledger ?? false,
  };
}

function actionOf(candidate: RetentionCandidate): string {
  const { decisions } = decideRetention([candidate], NOW);
  return `${decisions[0]?.action}:${decisions[0]?.reason}`;
}

describe('work retention policy', () => {
  it('retains a 45-day-old run log cited by evidence', () => {
    expect(actionOf(runStep('a', 45, { evidence: true }))).toBe('retain:cited_by_evidence');
  });

  it('retains a 45-day-old run log cited only by the use ledger', () => {
    expect(actionOf(runStep('a', 45, { ledger: true }))).toBe('retain:cited_by_use_ledger');
  });

  it('prunes a 45-day-old uncited run log', () => {
    expect(actionOf(runStep('a', 45))).toBe('prune:run_log_expired');
  });

  it('retains a 20-day-old run log', () => {
    expect(actionOf(runStep('a', 20))).toBe('retain:within_window');
  });

  it('retains a run log whose retrospective is still pending', () => {
    expect(actionOf(runStep('a', null))).toBe('retain:retrospective_pending');
  });

  it('retains sources and proposals', () => {
    expect(actionOf({ table: 'work.source', id: 's', purgedByPrivacy: false })).toBe(
      'retain:privacy_purge_only',
    );
    expect(actionOf({ table: 'work.proposal', id: 'p' })).toBe('retain:proposals_kept_forever');
  });

  it('prunes only rejected contests', () => {
    const states = ['pending', 'open', 'rejected', 'resolved'] as const;
    const actions = states.map(
      (state) => actionOf({ table: 'work.pending_contest', id: state, state }).split(':')[0],
    );
    expect(actions).toEqual(['retain', 'retain', 'prune', 'retain']);
  });

  it('reports counts for every table and sorts decisions by table then id', () => {
    const result = decideRetention([runStep('b', 45), runStep('a', 5)], NOW);
    expect(result.decisions.map((decision) => decision.id)).toEqual(['a', 'b']);
    expect(result.counts).toEqual({
      'work.source': { retained: 0, pruned: 0 },
      'work.proposal': { retained: 0, pruned: 0 },
      'work.pending_contest': { retained: 0, pruned: 0 },
      'public.run_step': { retained: 1, pruned: 1 },
    });
  });
});
