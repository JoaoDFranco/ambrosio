// SPDX-License-Identifier: Apache-2.0
// Judge calibration: the blinded owner-label queue, the 97-of-100 precision bar, the two-family
// closure rule and the monthly re-check. A judge never decides contests, normative claims,
// deep-knowledge claims or high-impact claims.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import { isHumanActor, isNormativeFlavour, type DokLevel } from '@ambrosio/domain-knowledge';
import { appError, err, ok, toIso, type Iso8601, type Result } from '@ambrosio/kernel';
import { SupportLabelSchema, validate, type SupportLabel } from '@ambrosio/schemas';

import { inEvalTx } from './eval-uow';
import type {
  BlindedLabelItem,
  EvalUnitOfWork,
  JudgeCalibrationRepository,
  JudgeLabelRow,
  JudgeMeasurement,
  JudgeVerdict,
} from './ports/eval';

/** Labels the judge must match against the owner, out of the measurement size. */
export const JUDGE_PRECISION_MIN_CORRECT = 97;
/** A measurement covers at least this many owner labels. */
export const JUDGE_PRECISION_MIN_TOTAL = 100;
/** A measurement older than this counts as no measurement. */
export const JUDGE_MEASUREMENT_MAX_AGE_DAYS = 30;
/** The monthly re-check queues a blinded 20 percent sample of the measurement size. */
export const JUDGE_RECHECK_SAMPLE_SIZE = 20;
/** Owner self-agreement below this pauses the family. */
export const OWNER_SELF_AGREEMENT_FLOOR = 0.9;
/** The one flavour family a gate verdict is judged in. */
export const GATE_JUDGE_FAMILY = 'general';

const DAY_MS = 86_400_000;

/** True when a measurement shows the judge matching owner labels at least 97 times in 100. */
export function meetsPrecisionBar(
  measurement: Pick<JudgeMeasurement, 'correct' | 'total'>,
): boolean {
  return (
    measurement.total >= JUDGE_PRECISION_MIN_TOTAL &&
    measurement.correct >= JUDGE_PRECISION_MIN_CORRECT &&
    measurement.correct <= measurement.total &&
    measurement.correct / measurement.total >= JUDGE_PRECISION_MIN_CORRECT / 100
  );
}

/** True when the measurement is at most 30 days older than `now`; an unreadable time is stale. */
export function isMeasurementFresh(
  measurement: Pick<JudgeMeasurement, 'measuredAt'>,
  now: Iso8601,
): boolean {
  const measured = Date.parse(measurement.measuredAt);
  const current = Date.parse(now);
  if (Number.isNaN(measured) || Number.isNaN(current)) {
    return false;
  }
  return current - measured <= JUDGE_MEASUREMENT_MAX_AGE_DAYS * DAY_MS;
}

export type ClosableClaim = {
  flavour: string;
  flavourFamily: string;
  dokLevel: DokLevel;
  /** Computed by the caller from the flavour, the scope risk and the value percentile. */
  highImpact: boolean;
  isContest: boolean;
};

/** The prompt hash and model version a judge runs with today. */
export type JudgeIdentity = { promptHash: string; modelVersion: string };

export type ClosureJudge = {
  measurement: JudgeMeasurement;
  verdict: JudgeVerdict;
  current: JudgeIdentity;
};

export type ClosureContext = {
  judgesClose: boolean;
  now: Iso8601;
  /** Families whose owner self-agreement fell below the floor. */
  pausedFamilies: readonly string[];
};

export const HUMAN_REVIEW_REASONS = [
  'judges_close_off',
  'contest',
  'normative',
  'deep_knowledge',
  'high_impact',
  'family_paused',
  'primary_uncalibrated',
  'secondary_uncalibrated',
  'same_model_family',
  'labels_disagree',
] as const;
export type HumanReviewReason = (typeof HUMAN_REVIEW_REASONS)[number];

export type ClosureDecision =
  | { decision: 'close'; label: SupportLabel }
  | { decision: 'human_review'; reason: HumanReviewReason; hint: JudgeVerdict | null };

function judgeQualifies(claim: ClosableClaim, judge: ClosureJudge, now: Iso8601): boolean {
  const { measurement, current } = judge;
  return (
    measurement.flavourFamily === claim.flavourFamily &&
    measurement.promptHash === current.promptHash &&
    measurement.modelVersion === current.modelVersion &&
    isMeasurementFresh(measurement, now) &&
    meetsPrecisionBar(measurement)
  );
}

/**
 * Decides whether two judges of different model families may close a claim. Anything else goes to
 * human review with the primary verdict as a hint. A changed prompt hash or model version
 * invalidates a measurement, so eligibility is always re-derived from the current identity.
 */
export function decideJudgeClosure(
  claim: ClosableClaim,
  primary: ClosureJudge,
  secondary: ClosureJudge,
  context: ClosureContext,
): ClosureDecision {
  const review = (reason: HumanReviewReason): ClosureDecision => ({
    decision: 'human_review',
    reason,
    hint: primary.verdict,
  });
  if (!context.judgesClose) {
    return review('judges_close_off');
  }
  if (claim.isContest) {
    return review('contest');
  }
  if (isNormativeFlavour(claim.flavour)) {
    return review('normative');
  }
  if (claim.dokLevel === 3 || claim.dokLevel === 4) {
    return review('deep_knowledge');
  }
  if (claim.highImpact) {
    return review('high_impact');
  }
  if (context.pausedFamilies.includes(claim.flavourFamily)) {
    return review('family_paused');
  }
  if (!judgeQualifies(claim, primary, context.now)) {
    return review('primary_uncalibrated');
  }
  if (!judgeQualifies(claim, secondary, context.now)) {
    return review('secondary_uncalibrated');
  }
  if (secondary.measurement.modelFamily === primary.measurement.modelFamily) {
    return review('same_model_family');
  }
  if (secondary.verdict.label !== primary.verdict.label) {
    return review('labels_disagree');
  }
  return { decision: 'close', label: primary.verdict.label };
}

export function canJudgeCloseClaim(
  claim: ClosableClaim,
  primary: ClosureJudge,
  secondary: ClosureJudge,
  context: ClosureContext,
): boolean {
  return decideJudgeClosure(claim, primary, secondary, context).decision === 'close';
}

/** Share of items on which the owner gave the same label twice; items are aligned by position. */
export function ownerSelfAgreement(
  first: readonly SupportLabel[],
  second: readonly SupportLabel[],
): number | null {
  const pairs = Math.min(first.length, second.length);
  if (pairs === 0) {
    return null;
  }
  let same = 0;
  for (let index = 0; index < pairs; index += 1) {
    if (first[index] === second[index]) {
      same += 1;
    }
  }
  return same / pairs;
}

/** Owner self-agreement below the floor pauses the family; no data does not pause it. */
export function isFamilyPaused(selfAgreement: number | null): boolean {
  return selfAgreement !== null && selfAgreement < OWNER_SELF_AGREEMENT_FLOOR;
}

export type RecheckState = {
  /** No measurement, or the newest one is older than 30 days. */
  due: boolean;
  paused: boolean;
};

export function recheckState(
  latest: JudgeMeasurement | null,
  now: Iso8601,
  selfAgreement: number | null,
): RecheckState {
  return {
    due: latest === null || !isMeasurementFresh(latest, now),
    paused: isFamilyPaused(selfAgreement),
  };
}

/** Copies exactly the four blinded fields, so a verdict or model a repository leaked is dropped. */
export function toBlindedItem(item: BlindedLabelItem): BlindedLabelItem {
  return {
    id: item.id,
    claim: item.claim,
    evidence: [...item.evidence],
    flavourFamily: item.flavourFamily,
  };
}

export type OwnerLabelInput = {
  questionId: string | null;
  unitRevisionId: string | null;
  flavourFamily: string;
  supportLabel: SupportLabel;
};

export type MeasurementInput = Omit<JudgeMeasurement, 'measuredAt'>;

export class JudgeCalibrationService {
  private readonly deps: AppDeps;
  private readonly ports: {
    readonly uow: EvalUnitOfWork;
    readonly calibration: JudgeCalibrationRepository;
  };

  constructor(
    deps: AppDeps,
    ports: { uow: EvalUnitOfWork; calibration: JudgeCalibrationRepository },
  ) {
    this.deps = deps;
    this.ports = ports;
  }

  /** Items awaiting an owner label, with no verdict, model or profile field. */
  async blindedQueue(
    ctx: UseCaseContext,
    limit: number,
  ): Promise<Result<readonly BlindedLabelItem[]>> {
    void ctx;
    if (!Number.isInteger(limit) || limit < 1) {
      return err(appError('validation_failed', 'the queue limit must be a positive integer'));
    }
    const listed = await inEvalTx(this.ports.uow, (tx) =>
      this.ports.calibration.listUnlabelledBlinded(tx, limit),
    );
    if (!listed.ok) {
      return listed;
    }
    return ok(listed.value.map(toBlindedItem));
  }

  /** Records the owner's label for one question or one unit revision. */
  async recordOwnerLabel(
    ctx: UseCaseContext,
    input: OwnerLabelInput,
  ): Promise<Result<JudgeLabelRow>> {
    if (!isHumanActor(ctx.actor)) {
      return err(appError('forbidden', 'only the owner labels judge samples'));
    }
    const label = validate(SupportLabelSchema, input.supportLabel);
    if (!label.ok) {
      return label;
    }
    if ((input.questionId === null) === (input.unitRevisionId === null)) {
      return err(
        appError(
          'validation_failed',
          'a label names exactly one of a question and a unit revision',
        ),
      );
    }
    if (input.flavourFamily.trim().length === 0) {
      return err(appError('validation_failed', 'a label needs a flavour family'));
    }
    const row: JudgeLabelRow = {
      id: this.deps.ids.next(),
      questionId: input.questionId,
      unitRevisionId: input.unitRevisionId,
      flavourFamily: input.flavourFamily,
      supportLabel: label.value,
      labelledAt: toIso(this.deps.clock.now()),
    };
    const stored = await inEvalTx(this.ports.uow, (tx) =>
      this.ports.calibration.insertLabel(tx, row),
    );
    if (!stored.ok) {
      return stored;
    }
    return ok(row);
  }

  /** Stores a measurement the owner started; the measurement time is the clock value. */
  async recordMeasurement(
    ctx: UseCaseContext,
    input: MeasurementInput,
  ): Promise<Result<JudgeMeasurement>> {
    if (!isHumanActor(ctx.actor)) {
      return err(appError('forbidden', 'only the owner records a judge measurement'));
    }
    if (
      !Number.isInteger(input.correct) ||
      !Number.isInteger(input.total) ||
      input.correct < 0 ||
      input.total < 1 ||
      input.correct > input.total
    ) {
      return err(
        appError('validation_failed', 'correct must be an integer between 0 and a positive total'),
      );
    }
    const measurement: JudgeMeasurement = {
      ...input,
      measuredAt: toIso(this.deps.clock.now()),
    };
    const stored = await inEvalTx(this.ports.uow, (tx) =>
      this.ports.calibration.recordMeasurement(tx, measurement),
    );
    if (!stored.ok) {
      return stored;
    }
    return ok(measurement);
  }

  /**
   * The monthly re-check: when the newest measurement of the profile is missing or older than 30
   * days, returns a blinded sample of 20 items for the owner to label again.
   */
  async recheck(
    ctx: UseCaseContext,
    input: { profile: string; selfAgreement: number | null },
  ): Promise<Result<RecheckState & { sample: readonly BlindedLabelItem[] }>> {
    const latest = await inEvalTx(this.ports.uow, (tx) =>
      this.ports.calibration.latestMeasurement(tx, input.profile),
    );
    if (!latest.ok) {
      return latest;
    }
    const state = recheckState(latest.value, toIso(this.deps.clock.now()), input.selfAgreement);
    if (!state.due) {
      return ok({ ...state, sample: [] });
    }
    const sample = await this.blindedQueue(ctx, JUDGE_RECHECK_SAMPLE_SIZE);
    if (!sample.ok) {
      return sample;
    }
    return ok({ ...state, sample: sample.value });
  }

  /** Reads the `judges.close` toggle and the clock, then applies {@link decideJudgeClosure}. */
  decideClosure(
    claim: ClosableClaim,
    primary: ClosureJudge,
    secondary: ClosureJudge,
    pausedFamilies: readonly string[],
  ): ClosureDecision {
    return decideJudgeClosure(claim, primary, secondary, {
      judgesClose: this.deps.toggles.isOn('judges.close'),
      now: toIso(this.deps.clock.now()),
      pausedFamilies,
    });
  }
}
