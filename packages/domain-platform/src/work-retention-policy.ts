// SPDX-License-Identifier: Apache-2.0
// Pure decision of which work rows may be pruned: only uncited old run logs and rejected contests.

import type { Iso8601 } from '@ambrosio/kernel';

export const RUN_LOG_RETENTION_DAYS = 30;

export type RetentionTable =
  'work.source' | 'work.proposal' | 'work.pending_contest' | 'public.run_step';

export type RetentionCandidate =
  | { table: 'work.source'; id: string; purgedByPrivacy: boolean }
  | { table: 'work.proposal'; id: string }
  | {
      table: 'work.pending_contest';
      id: string;
      state: 'pending' | 'open' | 'rejected' | 'resolved';
    }
  | {
      table: 'public.run_step';
      id: string;
      runId: string;
      retrospectiveCompletedAt: Iso8601 | null;
      citedByEvidence: boolean;
      citedByUseLedger: boolean;
    };

export type RetentionDecision = {
  id: string;
  table: RetentionTable;
  action: 'retain' | 'prune';
  reason: string;
};

export type RetentionCounts = Readonly<
  Record<RetentionTable, { retained: number; pruned: number }>
>;

const RETENTION_TABLES: readonly RetentionTable[] = [
  'public.run_step',
  'work.pending_contest',
  'work.proposal',
  'work.source',
];

const DAY_MS = 86_400_000;

function decideOne(candidate: RetentionCandidate, nowMs: number): RetentionDecision {
  const base = { id: candidate.id, table: candidate.table };
  switch (candidate.table) {
    case 'work.source':
      return { ...base, action: 'retain', reason: 'privacy_purge_only' };
    case 'work.proposal':
      return { ...base, action: 'retain', reason: 'proposals_kept_forever' };
    case 'work.pending_contest':
      if (candidate.state === 'rejected') {
        return { ...base, action: 'prune', reason: 'contest_rejected' };
      }
      return {
        ...base,
        action: 'retain',
        reason: candidate.state === 'resolved' ? 'contest_resolved_kept' : 'contest_not_rejected',
      };
    case 'public.run_step': {
      if (candidate.citedByEvidence) {
        return { ...base, action: 'retain', reason: 'cited_by_evidence' };
      }
      if (candidate.citedByUseLedger) {
        return { ...base, action: 'retain', reason: 'cited_by_use_ledger' };
      }
      if (candidate.retrospectiveCompletedAt === null) {
        return { ...base, action: 'retain', reason: 'retrospective_pending' };
      }
      const completedMs = Date.parse(candidate.retrospectiveCompletedAt);
      if (Number.isNaN(completedMs) || nowMs - completedMs <= RUN_LOG_RETENTION_DAYS * DAY_MS) {
        return { ...base, action: 'retain', reason: 'within_window' };
      }
      return { ...base, action: 'prune', reason: 'run_log_expired' };
    }
    default: {
      const exhaustive: never = candidate;
      return exhaustive;
    }
  }
}

function compareText(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}

export function decideRetention(
  candidates: readonly RetentionCandidate[],
  nowIso: Iso8601,
): { decisions: readonly RetentionDecision[]; counts: RetentionCounts } {
  const nowMs = Date.parse(nowIso);
  const decisions = candidates
    .map((candidate) => decideOne(candidate, nowMs))
    .sort((a, b) => compareText(a.table, b.table) || compareText(a.id, b.id));
  const tally: Record<RetentionTable, { retained: number; pruned: number }> = {
    'work.source': { retained: 0, pruned: 0 },
    'work.proposal': { retained: 0, pruned: 0 },
    'work.pending_contest': { retained: 0, pruned: 0 },
    'public.run_step': { retained: 0, pruned: 0 },
  };
  for (const table of RETENTION_TABLES) {
    tally[table] = { retained: 0, pruned: 0 };
  }
  for (const decision of decisions) {
    if (decision.action === 'prune') {
      tally[decision.table].pruned += 1;
    } else {
      tally[decision.table].retained += 1;
    }
  }
  return { decisions, counts: tally };
}
