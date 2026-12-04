// SPDX-License-Identifier: Apache-2.0
// Bag learning: the bounded prediction-error weight update, the exploration slot and the
// half-life recalibration proposal. Outcome writes run in one transaction on the meta pool.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  BAG_LOW_STREAK_FLAG_LENGTH,
  proposeHalfLifeRecalibration,
  selectExplorationReference,
  updateBagWeight,
  type BagSignalSource,
  type BagWeightState,
  type ExplorationCandidate,
} from '@ambrosio/domain-blueprints';
import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import type { BagLayer } from '@ambrosio/schemas';

import type {
  BagLearningV2Ports,
  BagWeightRecord,
  ReferenceHistoryEntry,
  ReferenceSignalDelta,
  ReferenceSignalRow,
} from './ports/bags.js';

export type BagCandidate = ExplorationCandidate;

export type BagOutcomeSignal = 'human_comment' | 'ci' | 'ai_reviewer' | 'self_judgement';

export type RecordOutcomeInput = {
  readonly referenceId: string;
  readonly prId: string;
  readonly signal: BagOutcomeSignal;
  readonly outcome: 0 | 1;
  /** Policy bundle rules the evidence already enforces; such evidence does not move a bag weight. */
  readonly policyBundleRuleIds: readonly string[];
};

export type RecordOutcomeResult = {
  readonly applied: boolean;
  readonly weight: number;
  readonly reason?: string;
  readonly proposalCreated?: boolean;
};

export type SelectExplorationInput = {
  readonly workItemId: string;
  readonly scope: { readonly locked: boolean; readonly highRisk: boolean };
  readonly candidates: readonly BagCandidate[];
  readonly selectedIds: readonly string[];
  readonly t: number;
};

const SOURCE_BY_SIGNAL: Readonly<Record<BagOutcomeSignal, BagSignalSource>> = {
  human_comment: 'owner_comment',
  ci: 'ci',
  ai_reviewer: 'ai_reviewer',
  self_judgement: 'agent_self',
};

type LearningOutcome =
  | { readonly kind: 'noop'; readonly reason: string; readonly weight: number }
  | {
      readonly kind: 'applied';
      readonly weight: number;
      readonly layer: BagLayer;
      readonly maintainerFlag: boolean;
      readonly lowStreak: number;
    };

function noop(reason: string, record: BagWeightRecord): LearningOutcome {
  return { kind: 'noop', reason, weight: record.counters.weight };
}

/** Learns bag weights from outcomes under human review; never rewrites reference content. */
export class BagLearningV2Service {
  private readonly deps: AppDeps;
  private readonly ports: BagLearningV2Ports;

  constructor(deps: AppDeps, ports: BagLearningV2Ports) {
    this.deps = deps;
    this.ports = ports;
  }

  async recordOutcome(
    ctx: UseCaseContext,
    input: RecordOutcomeInput,
  ): Promise<Result<RecordOutcomeResult, AppError>> {
    if (input.prId.trim().length === 0) {
      return err(
        appError('validation_failed', 'an outcome must cite the pull request it came from'),
      );
    }
    const learned = await this.ports.metaPool.run(async (tx) => {
      const loaded = await this.ports.weights.load(tx, input.referenceId);
      if (!loaded.ok) {
        return err(loaded.error);
      }
      const record = loaded.value;
      if (record === null) {
        return err(appError('not_found', 'reference not found', { id: input.referenceId }));
      }
      const seen = await this.ports.outcomes.alreadyRecorded(tx, input.referenceId, input.prId);
      if (!seen.ok) {
        return err(seen.error);
      }
      if (seen.value) {
        return ok(noop('duplicate_outcome', record));
      }
      if (input.signal === 'self_judgement') {
        return ok(noop('self_judgement', record));
      }
      if (record.lockedT1) {
        return ok(noop('locked_t1', record));
      }
      const blockedByPolicy = input.policyBundleRuleIds.length > 0;
      if (blockedByPolicy) {
        return ok(noop('blocked_by_policy', record));
      }
      const state: BagWeightState = {
        referenceId: record.referenceId,
        layer: record.layer,
        weight: record.counters.weight,
        outcomes: record.counters.outcomes,
        seenPrIds: [],
        lowStreak: record.lowStreak,
        lockedT1: record.lockedT1,
      };
      const update = updateBagWeight(state, {
        source: SOURCE_BY_SIGNAL[input.signal],
        prId: input.prId,
        blockedByPolicy,
        polarity: input.outcome,
      });
      if (update.state === state) {
        return ok(noop('not_evidence', record));
      }
      const at = this.deps.clock.now().toISOString();
      const delta: ReferenceSignalDelta =
        update.state.weight === record.counters.weight
          ? {}
          : { weight: { before: record.counters.weight, after: update.state.weight } };
      const signal: ReferenceSignalRow = Object.freeze({
        id: this.deps.ids.next(),
        referenceId: record.referenceId,
        kind: 'run_outcome',
        ref: input.prId,
        delta,
        applied: true,
        at,
      });
      const history: ReferenceHistoryEntry = Object.freeze({
        at,
        status: record.status,
        revision: record.revision,
        note: 'signal: run_outcome',
      });
      const written = await this.ports.references.recordLearning(tx, {
        referenceId: record.referenceId,
        signal,
        counters: {
          ...record.counters,
          weight: update.state.weight,
          outcomes: update.state.outcomes,
        },
        history,
      });
      if (!written.ok) {
        return err(written.error);
      }
      const outcome: LearningOutcome = {
        kind: 'applied',
        weight: update.state.weight,
        layer: record.layer,
        maintainerFlag: update.maintainerFlag,
        lowStreak: update.state.lowStreak,
      };
      return ok(outcome);
    });
    if (!learned.ok) {
      return err(learned.error);
    }
    const outcome = learned.value;
    if (outcome.kind === 'noop') {
      return ok({ applied: false, weight: outcome.weight, reason: outcome.reason });
    }
    if (!outcome.maintainerFlag) {
      return ok({ applied: true, weight: outcome.weight });
    }
    const proposal = await this.ports.proposals.create(ctx, {
      kind: 'maintainer_flag',
      key: input.referenceId,
      payload: {
        referenceId: input.referenceId,
        layer: outcome.layer,
        lowStreak: outcome.lowStreak,
        streakLength: BAG_LOW_STREAK_FLAG_LENGTH,
      },
    });
    if (!proposal.ok) {
      this.deps.logger.warn(
        'Bag maintainer flag proposal was not created; the next outcome retries it.',
        {
          referenceId: input.referenceId,
          code: proposal.error.code,
        },
      );
    }
    return ok({ applied: true, weight: outcome.weight, proposalCreated: proposal.ok });
  }

  selectExplorationReference(
    ctx: UseCaseContext,
    input: SelectExplorationInput,
  ): Promise<Result<BagCandidate | null, AppError>> {
    void ctx;
    if (!this.deps.toggles.isOn('bags.enabled')) {
      return Promise.resolve(ok(null));
    }
    const pick = selectExplorationReference({
      candidates: input.candidates,
      selectedIds: new Set(input.selectedIds),
      t: input.t,
      budgetTokens: this.deps.settings.get('bags.tokenBudgetPerStep'),
      share: this.deps.settings.get('bags.explorationShare'),
      workItemId: input.workItemId,
      scopeLocked: input.scope.locked,
      highRisk: input.scope.highRisk,
    });
    if (pick === null) {
      return Promise.resolve(ok(null));
    }
    return Promise.resolve(
      ok(input.candidates.find((candidate) => candidate.refId === pick.refId) ?? null),
    );
  }

  async proposeHalfLifeRecalibration(
    ctx: UseCaseContext,
    layer: BagLayer,
  ): Promise<Result<{ proposalId: string } | null, AppError>> {
    const loaded = await this.ports.metaPool.read((tx) =>
      this.ports.weights.predictionLog(tx, layer),
    );
    if (!loaded.ok) {
      return err(loaded.error);
    }
    const recalibration = proposeHalfLifeRecalibration(
      loaded.value.log,
      loaded.value.currentHalfLife,
      loaded.value.daysOfData,
    );
    if (!recalibration.propose) {
      return ok(null);
    }
    const created = await this.ports.proposals.create(ctx, {
      kind: 'half_life_recalibration',
      key: layer,
      payload: {
        layer,
        currentHalfLife: loaded.value.currentHalfLife,
        proposedHalfLife: recalibration.h,
        brier: recalibration.brier,
      },
    });
    if (!created.ok) {
      return err(created.error);
    }
    return ok({ proposalId: created.value.proposalId });
  }
}
