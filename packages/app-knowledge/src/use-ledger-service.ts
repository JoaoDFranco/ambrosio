// SPDX-License-Identifier: Apache-2.0
// Use ledger: an outcome use is recorded only for an outcome flavour, cited in a step output and
// confirmed by an independent check. Retrieval, packing, citations alone, a model's own claim and
// "Useful" clicks never change evidence, the ledger or the verification stamp.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  ACTIVITY_WINDOW_DAYS,
  activityFactor,
  applyOutcome,
  effectiveHalfLifeDays,
  recordSignal,
  shouldRecordOutcomeUse,
  type NonEvidenceSignal,
} from '@ambrosio/domain-knowledge';
import { appError, err, ok, parseIso, toIso, type Iso8601, type Result } from '@ambrosio/kernel';
import { UseLedgerEntrySchema, validate } from '@ambrosio/schemas';

import type { OutcomeUnitInfo, RunProof, UseLedgerPorts, UseLedgerRowV2 } from './ports/use-ledger';
import { buildRecheckProposal } from './source-event-service';
import { runOrRollback } from './tx-abort';

const MS_PER_DAY = 86_400_000;

export const NON_OUTCOME_SIGNAL_KINDS = [
  'retrieval',
  'pack_inclusion',
  'citation',
  'self_assertion',
  'useful_click',
] as const;
export type NonOutcomeSignalKind = (typeof NON_OUTCOME_SIGNAL_KINDS)[number];

export type RecordOutcomeUseInput = {
  readonly unitId: string;
  readonly workItemId: string;
  readonly runId: string;
  readonly stepId: string;
  readonly citedInOutput: boolean;
};

export type RecordOutcomeUseResult = {
  readonly recorded: boolean;
  readonly reason?: string;
  readonly transition?: 'disputed' | null;
};

const SIGNAL_EFFECTS: Readonly<Record<NonOutcomeSignalKind, NonEvidenceSignal>> = {
  retrieval: 'retrieval',
  pack_inclusion: 'pack_inclusion',
  citation: 'citation_unverified',
  self_assertion: 'model_self_assertion',
  useful_click: 'useful_feedback',
};

function notRecorded(reason: string): Result<RecordOutcomeUseResult> {
  return ok({ recorded: false, reason });
}

function gateReason(info: OutcomeUnitInfo, proof: RunProof | null, cited: boolean): string | null {
  if (info.verificationMode !== 'outcome') {
    return 'flavour_not_outcome_verified';
  }
  if (!cited) {
    return 'not_cited_in_step_output';
  }
  if (proof === null || !proof.executed) {
    return 'no_execution_proof';
  }
  if (proof.checkKind === null) {
    return 'no_independent_check';
  }
  if (proof.passed === null) {
    return 'check_not_finished';
  }
  const record = shouldRecordOutcomeUse({
    verificationMode: info.verificationMode,
    citedInStepOutput: cited,
    independentCheck: proof.checkKind,
  });
  return record ? null : 'not_recordable';
}

export class UseLedgerService {
  private readonly deps: AppDeps;
  private readonly ports: UseLedgerPorts;

  constructor(deps: AppDeps, ports: UseLedgerPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  async recordOutcomeUse(
    ctx: UseCaseContext,
    input: RecordOutcomeUseInput,
  ): Promise<Result<RecordOutcomeUseResult>> {
    return runOrRollback(this.deps.uow, async (tx) => {
      const found = await this.ports.catalog.find(tx, ctx, input.unitId);
      if (!found.ok) {
        return found;
      }
      if (found.value === null) {
        return notRecorded('unit_not_found');
      }
      const info = found.value;
      const proofResult = await this.ports.runs.proofFor(tx, input.runId, input.stepId);
      if (!proofResult.ok) {
        return proofResult;
      }
      const proof = proofResult.value;
      const blocked = gateReason(info, proof, input.citedInOutput);
      if (blocked !== null) {
        return notRecorded(blocked);
      }
      if (proof === null || proof.checkKind === null || proof.passed === null) {
        return notRecorded('no_independent_check');
      }
      if (proof.workItemId !== input.workItemId) {
        return notRecorded('proof_belongs_to_another_work_item');
      }
      const recordedAt = toIso(this.deps.clock.now());
      const row: UseLedgerRowV2 = {
        unitId: input.unitId,
        workItemId: input.workItemId,
        runId: input.runId,
        sha: proof.sha,
        passed: proof.passed,
        checkKind: proof.checkKind,
        recordedAt,
      };
      const valid = validate(UseLedgerEntrySchema, row);
      if (!valid.ok) {
        return valid;
      }
      const inserted = await this.ports.ledger.insertIfAbsent(tx, valid.value);
      if (!inserted.ok) {
        return inserted;
      }
      if (!inserted.value.inserted) {
        if (proof.passed) {
          return notRecorded('already_recorded_for_work_item');
        }
        if (info.state === 'disputed') {
          return notRecorded('already_recorded_for_work_item');
        }
        const disputed = await this.dispute(tx, ctx, info);
        if (!disputed.ok) {
          return disputed;
        }
        return ok({
          recorded: false,
          reason: 'already_recorded_for_work_item',
          transition: 'disputed',
        });
      }
      if (proof.passed) {
        const stamped = await this.ports.stamps.stampLastVerified(tx, input.unitId, recordedAt, {
          runId: input.runId,
          checkKind: proof.checkKind,
        });
        if (!stamped.ok) {
          return stamped;
        }
        return ok({ recorded: true, transition: null });
      }
      const disputed = await this.dispute(tx, ctx, info);
      if (!disputed.ok) {
        return disputed;
      }
      return ok({ recorded: true, transition: 'disputed' });
    });
  }

  /** Marks every outcome unit with no passing check inside its effective half-life as stale. */
  async sweepStaleness(
    ctx: UseCaseContext,
    nowIso: Iso8601,
  ): Promise<Result<{ markedStale: number }>> {
    const parsed = parseIso(nowIso);
    if (!parsed.ok) {
      return parsed;
    }
    const now = parsed.value;
    return runOrRollback(this.deps.uow, async (tx) => {
      const listed = await this.ports.catalog.listOutcomeUnits(tx, ctx);
      if (!listed.ok) {
        return listed;
      }
      const units = [...listed.value].sort((left, right) =>
        left.unitId < right.unitId ? -1 : left.unitId > right.unitId ? 1 : 0,
      );
      let markedStale = 0;
      for (const unit of units) {
        if (unit.state !== 'current' || unit.verificationMode !== 'outcome') {
          continue;
        }
        const factor = await this.factorFor(unit, now);
        if (!factor.ok) {
          return factor;
        }
        const halfLifeDays = effectiveHalfLifeDays(unit.flavourHalfLifeDays, factor.value);
        if (halfLifeDays === null) {
          continue;
        }
        const since = toIso(new Date(now.getTime() - halfLifeDays * MS_PER_DAY));
        const passes = await this.ports.ledger.passesWithin(tx, unit.unitId, since);
        if (!passes.ok) {
          return passes;
        }
        const outcome = applyOutcome(
          { status: 'current', lastPassAt: passes.value > 0 ? now : null },
          null,
          halfLifeDays,
          now,
        );
        if (outcome.status !== 'stale') {
          continue;
        }
        const marked = await this.ports.review.markState(tx, ctx, {
          unitId: unit.unitId,
          state: 'stale',
          reason: 'no passing independent check within the effective half-life',
        });
        if (!marked.ok) {
          return marked;
        }
        markedStale += 1;
      }
      return ok({ markedStale });
    });
  }

  /** Explicit no-op for every signal that is not an independent check; writes nothing. */
  recordNonOutcomeSignal(
    _ctx: UseCaseContext,
    input: { readonly unitId: string; readonly kind: NonOutcomeSignalKind },
  ): Promise<Result<{ recorded: false }>> {
    if (!NON_OUTCOME_SIGNAL_KINDS.includes(input.kind)) {
      return Promise.resolve(err(appError('validation_failed', 'signal kind is not recognised')));
    }
    recordSignal(SIGNAL_EFFECTS[input.kind]);
    return Promise.resolve(ok({ recorded: false }));
  }

  private async factorFor(unit: OutcomeUnitInfo, now: Date): Promise<Result<number>> {
    if (unit.repo === null || unit.anchoredPaths.length === 0) {
      return ok(1);
    }
    const sinceIso = toIso(new Date(now.getTime() - ACTIVITY_WINDOW_DAYS * MS_PER_DAY));
    const counts = await this.ports.activity.commits28d({
      repo: unit.repo,
      paths: unit.anchoredPaths,
      sinceIso,
    });
    if (!counts.ok) {
      return counts;
    }
    const repoMedian = Number.isFinite(counts.value.repoMedianCommits28d)
      ? counts.value.repoMedianCommits28d
      : 0;
    const anchoredCommits = Number.isFinite(counts.value.anchoredPathCommits28d)
      ? counts.value.anchoredPathCommits28d
      : 0;
    return ok(
      activityFactor({
        repoMedianCommits28d: repoMedian,
        anchoredPathCommits28d: anchoredCommits,
        anchoredPathCount: unit.anchoredPaths.length,
      }),
    );
  }

  private async dispute(tx: Tx, ctx: UseCaseContext, info: OutcomeUnitInfo): Promise<Result<void>> {
    const marked = await this.ports.review.markState(tx, ctx, {
      unitId: info.unitId,
      state: 'disputed',
      reason: 'an independent check failed',
    });
    if (!marked.ok) {
      return marked;
    }
    const unit = await this.ports.units.getById(tx, ctx.workspaceId, info.unitId);
    if (!unit.ok) {
      return unit;
    }
    if (unit.value === null) {
      return err(appError('not_found', 'the unit is gone', { unitId: info.unitId }));
    }
    const revisions = await this.ports.units.listRevisions(tx, ctx.workspaceId, info.unitId);
    if (!revisions.ok) {
      return revisions;
    }
    const head = revisions.value[revisions.value.length - 1];
    if (head === undefined) {
      return err(appError('not_found', 'the unit has no revision', { unitId: info.unitId }));
    }
    const candidate = buildRecheckProposal({
      id: this.deps.ids.next(),
      workspaceId: ctx.workspaceId,
      unit: unit.value,
      revision: head,
      reason: 'outcome_check_failed',
    });
    const staged = await this.ports.pipeline.stageDerivedInTx(tx, ctx, {
      proposal: candidate.proposal,
      originKey: candidate.origin.key,
    });
    if (!staged.ok) {
      return staged;
    }
    if (staged.value.status === 'discarded') {
      return err(
        appError('validation_failed', 'the check and repair proposal failed its checks', {
          reasons: staged.value.reasons,
        }),
      );
    }
    return ok(undefined);
  }
}
