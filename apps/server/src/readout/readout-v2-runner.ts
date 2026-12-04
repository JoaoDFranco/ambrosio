// SPDX-License-Identifier: Apache-2.0
// Produces the release readout: fourteen hypothesis calculators with Wilson intervals, the latency
// and memory targets, the triggers for deferred features and the rollout checklist. A missing or
// too-small sample never passes; it is reported as insufficient data. The seed demo runs the same
// calculators over built-in, deterministic measurements so anyone can reproduce a report.

import { err, ok, type Clock, type Result } from '@ambrosio/kernel';
import type {
  ReadoutHardware,
  ReadoutHypothesis,
  ReadoutPhase,
  ReadoutReport,
  ReadoutTarget,
  ReadoutTrigger,
  ReadoutV2Request,
  ReadoutVerdict,
} from '@ambrosio/schemas';

export const WILSON_Z = 1.959964;
export const INTERVAL_LEVEL = 0.95;
export const MIN_PROPORTION_SAMPLES = 30;
export const MIN_LATENCY_SAMPLES = 20;

export const ROLLOUT_PHASES: readonly Omit<ReadoutPhase, 'checked'>[] = [
  { id: 'rollout-phase-0', title: 'Foundations: schema, settings and approvals' },
  { id: 'rollout-phase-1', title: 'Workspaces, packs and the local server' },
  { id: 'rollout-phase-2', title: 'Tickets and the work item pipeline' },
  { id: 'rollout-phase-3', title: 'Planning, runs and harness turns' },
  { id: 'rollout-phase-4', title: 'Pull request review and learning from verdicts' },
  { id: 'rollout-phase-5', title: 'Knowledge ingestion, proposals and accept' },
  { id: 'rollout-phase-6', title: 'Retrieval, context packs and evaluation' },
  { id: 'rollout-phase-7', title: 'Dream consolidation and self-improvement' },
  { id: 'rollout-phase-8', title: 'Signals, notifications, local models and collaboration' },
  { id: 'rollout-phase-9', title: 'Release readiness: regression sweep, audit and readout' },
];

export type Counts = { readonly successes: number; readonly total: number };

export type ArmCounts = { readonly treatment: Counts; readonly control: Counts };

export type EvalMeasurements = {
  readonly retrieval: ArmCounts | null;
  readonly staleClaims: ArmCounts | null;
  readonly repeatedErrors: ArmCounts | null;
  readonly multiHop: ArmCounts | null;
  readonly transitiveRetraction: Counts | null;
  readonly quarantine: Counts | null;
  readonly classifier: { readonly truePositive: number; readonly falsePositive: number } | null;
  readonly cloud: {
    readonly baselineUsd: number;
    readonly actualUsd: number;
    readonly sensitiveEgressEvents: number;
    readonly samples: number;
  } | null;
};

export type JudgeMeasurements = {
  readonly tokens: {
    readonly frontierTokens: number;
    readonly localTokens: number;
    readonly samples: number;
  } | null;
  readonly agreement: Counts | null;
};

export type LatencyMetric =
  | 'retrieval'
  | 'blob_check'
  | 'hover'
  | 'book_query'
  | 'sensors'
  | 'handoff'
  | 'probe_gate'
  | 'morning_triage'
  | 'collab_broadcast';

export type NotificationMeasurements = {
  readonly triage: { readonly truePositive: number; readonly falsePositive: number } | null;
};

export type FederationMeasurements = {
  readonly headerRecall: ArmCounts | null;
  readonly quantisedRecallDelta: { readonly delta: number; readonly samples: number } | null;
  readonly admission: {
    readonly truePositive: number;
    readonly falsePositive: number;
    readonly falseNegative: number;
  } | null;
  readonly poolMemoryMb: readonly number[];
  readonly dataAssetCount: number | null;
  readonly uncertainOriginKeyRate: Counts | null;
  readonly localExtractionShare: Counts | null;
  readonly activeCollaborativeWorkspaces: number | null;
};

export type TransferMeasurements = {
  readonly citedBooks: Counts | null;
  readonly onboarding: {
    readonly withBookMinutes: readonly number[];
    readonly withoutBookMinutes: readonly number[];
  } | null;
};

export type HardwareProfile = ReadoutHardware;

export type ReadoutDeps = {
  readonly clock: Clock;
  readonly evals: { read(): Promise<Result<EvalMeasurements>> };
  readonly judges: { read(): Promise<Result<JudgeMeasurements>> };
  readonly latency: { samples(metric: LatencyMetric): Promise<Result<readonly number[]>> };
  readonly notifications: { read(): Promise<Result<NotificationMeasurements>> };
  readonly federation: { read(): Promise<Result<FederationMeasurements>> };
  readonly transfers: { read(): Promise<Result<TransferMeasurements>> };
  readonly hardware: { read(): Promise<Result<HardwareProfile | null>> };
};

export interface ReadoutV2Runner {
  run(input: ReadoutV2Request): Promise<Result<ReadoutReport>>;
}

export type Interval = { readonly lower: number; readonly upper: number };

/** Wilson score interval at the 95 percent level for a proportion. */
export function wilsonInterval(successes: number, total: number): Interval {
  if (total <= 0) {
    return { lower: 0, upper: 1 };
  }
  const p = successes / total;
  const z2 = WILSON_Z * WILSON_Z;
  const denominator = 1 + z2 / total;
  const centre = (p + z2 / (2 * total)) / denominator;
  const margin =
    (WILSON_Z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))) / denominator;
  return { lower: Math.max(0, centre - margin), upper: Math.min(1, centre + margin) };
}

/** Newcombe hybrid score interval for the difference of two proportions, first minus second. */
export function differenceInterval(first: Counts, second: Counts): Interval {
  const p1 = first.total === 0 ? 0 : first.successes / first.total;
  const p2 = second.total === 0 ? 0 : second.successes / second.total;
  const a = wilsonInterval(first.successes, first.total);
  const b = wilsonInterval(second.successes, second.total);
  const delta = p1 - p2;
  return {
    lower: delta - Math.sqrt((p1 - a.lower) ** 2 + (b.upper - p2) ** 2),
    upper: delta + Math.sqrt((a.upper - p1) ** 2 + (p2 - b.lower) ** 2),
  };
}

/** The 95th percentile of the samples by the nearest-rank method, or null for no samples. */
export function percentile95(samples: readonly number[]): number | null {
  if (samples.length === 0) {
    return null;
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = Math.ceil(0.95 * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1] ?? null;
}

function proportion(counts: Counts): number {
  return counts.total === 0 ? 0 : counts.successes / counts.total;
}

function validCounts(counts: Counts): boolean {
  return (
    Number.isInteger(counts.successes) &&
    Number.isInteger(counts.total) &&
    counts.successes >= 0 &&
    counts.total >= counts.successes
  );
}

type Draft = Omit<ReadoutHypothesis, 'id' | 'title'>;

function insufficient(
  unit: string,
  threshold: number,
  comparison: Draft['comparison'],
  note: string,
): Draft {
  return {
    unit,
    numerator: null,
    denominator: null,
    estimate: null,
    interval: null,
    threshold,
    comparison,
    verdict: 'insufficient_data',
    note,
  };
}

/** Decides a threshold on an interval: only an interval wholly on one side gives a verdict. */
function decide(
  interval: Interval,
  threshold: number,
  comparison: Draft['comparison'],
): ReadoutVerdict {
  if (comparison === 'at_least') {
    if (interval.lower >= threshold) return 'pass';
    return interval.upper < threshold ? 'fail' : 'insufficient_data';
  }
  if (interval.upper <= threshold) return 'pass';
  return interval.lower > threshold ? 'fail' : 'insufficient_data';
}

function round(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function roundedInterval(interval: Interval): NonNullable<Draft['interval']> {
  return { lower: round(interval.lower), upper: round(interval.upper), level: INTERVAL_LEVEL };
}

function proportionDraft(input: {
  readonly counts: Counts | null;
  readonly threshold: number;
  readonly comparison: Draft['comparison'];
  readonly unit: string;
  readonly note: string;
}): Draft {
  const { counts, threshold, comparison, unit, note } = input;
  if (counts === null || !validCounts(counts) || counts.total < MIN_PROPORTION_SAMPLES) {
    return insufficient(
      unit,
      threshold,
      comparison,
      `Needs at least ${String(MIN_PROPORTION_SAMPLES)} samples; ${counts === null ? 'none were measured' : `${String(counts.total)} were measured`}.`,
    );
  }
  const interval = wilsonInterval(counts.successes, counts.total);
  return {
    unit,
    numerator: counts.successes,
    denominator: counts.total,
    estimate: round(proportion(counts)),
    interval: roundedInterval(interval),
    threshold,
    comparison,
    verdict: decide(interval, threshold, comparison),
    note,
  };
}

function liftDraft(input: {
  readonly arms: ArmCounts | null;
  readonly threshold: number;
  readonly unit: string;
  readonly note: string;
  readonly direction?: 'lift' | 'drop';
}): Draft {
  const { arms, threshold, unit, note } = input;
  const comparison = 'at_least' as const;
  if (
    arms === null ||
    !validCounts(arms.treatment) ||
    !validCounts(arms.control) ||
    arms.treatment.total < MIN_PROPORTION_SAMPLES ||
    arms.control.total < MIN_PROPORTION_SAMPLES
  ) {
    return insufficient(
      unit,
      threshold,
      comparison,
      `Needs at least ${String(MIN_PROPORTION_SAMPLES)} samples in each arm.`,
    );
  }
  const drop = input.direction === 'drop';
  const first = drop ? arms.control : arms.treatment;
  const second = drop ? arms.treatment : arms.control;
  const interval = differenceInterval(first, second);
  return {
    unit,
    numerator: first.successes,
    denominator: first.total,
    estimate: round(proportion(first) - proportion(second)),
    interval: roundedInterval(interval),
    threshold,
    comparison,
    verdict: decide(interval, threshold, comparison),
    note,
  };
}

function relativeDropDraft(input: {
  readonly arms: ArmCounts | null;
  readonly threshold: number;
  readonly unit: string;
  readonly note: string;
}): Draft {
  const { arms, threshold, unit, note } = input;
  const comparison = 'at_least' as const;
  if (
    arms === null ||
    !validCounts(arms.treatment) ||
    !validCounts(arms.control) ||
    arms.treatment.total < MIN_PROPORTION_SAMPLES ||
    arms.control.total < MIN_PROPORTION_SAMPLES ||
    arms.control.successes === 0
  ) {
    return insufficient(
      unit,
      threshold,
      comparison,
      `Needs at least ${String(MIN_PROPORTION_SAMPLES)} samples in each arm and a control rate above zero.`,
    );
  }
  const treatment = wilsonInterval(arms.treatment.successes, arms.treatment.total);
  const control = wilsonInterval(arms.control.successes, arms.control.total);
  const estimate = 1 - proportion(arms.treatment) / proportion(arms.control);
  const interval: Interval = {
    lower: 1 - treatment.upper / Math.max(control.lower, Number.EPSILON),
    upper: 1 - treatment.lower / control.upper,
  };
  return {
    unit,
    numerator: arms.treatment.successes,
    denominator: arms.treatment.total,
    estimate: round(estimate),
    interval: roundedInterval(interval),
    threshold,
    comparison,
    verdict: decide(interval, threshold, comparison),
    note,
  };
}

function precisionCounts(
  value: { readonly truePositive: number; readonly falsePositive: number } | null,
): Counts | null {
  return value === null
    ? null
    : { successes: value.truePositive, total: value.truePositive + value.falsePositive };
}

function latencyDraft(samples: readonly number[], threshold: number): Draft {
  const observed = samples.length >= MIN_LATENCY_SAMPLES ? percentile95(samples) : null;
  if (observed === null) {
    return insufficient(
      'milliseconds',
      threshold,
      'at_most',
      `Needs at least ${String(MIN_LATENCY_SAMPLES)} latency samples; ${String(samples.length)} were measured.`,
    );
  }
  return {
    unit: 'milliseconds',
    numerator: null,
    denominator: samples.length,
    estimate: round(observed),
    interval: null,
    threshold,
    comparison: 'at_most',
    verdict: observed <= threshold ? 'pass' : 'fail',
    note: 'The 95th percentile of the measured samples.',
  };
}

export type HypothesisInputs = {
  readonly evals: EvalMeasurements;
  readonly judges: JudgeMeasurements;
  readonly handoffMs: readonly number[];
  readonly notifications: NotificationMeasurements;
  readonly federation: FederationMeasurements;
  readonly transfers: TransferMeasurements;
};

export const HYPOTHESIS_THRESHOLDS = {
  retrievalLift: 0.1,
  staleClaimDrop: 0.5,
  classifierPrecision: 0.95,
  handoffMs: 150,
  quarantineBlockRate: 0.98,
  repeatedErrorDrop: 0.3,
  judgeTokenDrop: 0.5,
  judgeAgreement: 0.9,
  cloudSpendReduction: 0.5,
  multiHopLift: 0.1,
  transitiveRetraction: 1,
  triagePrecision: 0.9,
  headerRecallLift: 0.05,
  quantisedRecallDelta: 0.01,
  admissionBlockRate: 0.95,
  admissionF1: 0.9,
  citedTransferBooks: 0.95,
  onboardingSpeedup: 0.25,
} as const;

export function hypothesisH14(input: HypothesisInputs): ReadoutHypothesis {
  return {
    id: 'H14',
    title: 'Retrieval answers more questions correctly than the control arm',
    ...liftDraft({
      arms: input.evals.retrieval,
      threshold: HYPOTHESIS_THRESHOLDS.retrievalLift,
      unit: 'accuracy difference',
      note: 'Treatment accuracy minus control accuracy on the held-out questions.',
    }),
  };
}

export function hypothesisH15(input: HypothesisInputs): ReadoutHypothesis {
  return {
    id: 'H15',
    title: 'Stale claims in answers drop against the control arm',
    ...relativeDropDraft({
      arms: input.evals.staleClaims,
      threshold: HYPOTHESIS_THRESHOLDS.staleClaimDrop,
      unit: 'relative drop in the stale-claim rate',
      note: 'One minus the treatment stale-claim rate over the control rate.',
    }),
  };
}

export function hypothesisH16(input: HypothesisInputs): ReadoutHypothesis {
  return {
    id: 'H16',
    title: 'The classification check labels restricted content with high precision',
    ...proportionDraft({
      counts: precisionCounts(input.evals.classifier),
      threshold: HYPOTHESIS_THRESHOLDS.classifierPrecision,
      comparison: 'at_least',
      unit: 'precision',
      note: 'True positives over every item the classifier flagged.',
    }),
  };
}

export function hypothesisH17(input: HypothesisInputs): ReadoutHypothesis {
  return {
    id: 'H17',
    title: 'A handoff between roles completes quickly',
    ...latencyDraft(input.handoffMs, HYPOTHESIS_THRESHOLDS.handoffMs),
  };
}

export function hypothesisH18(input: HypothesisInputs): ReadoutHypothesis {
  return {
    id: 'H18',
    title: 'Quarantine blocks malicious skill fixtures',
    ...proportionDraft({
      counts: input.evals.quarantine,
      threshold: HYPOTHESIS_THRESHOLDS.quarantineBlockRate,
      comparison: 'at_least',
      unit: 'block rate',
      note: 'Malicious fixtures that stayed quarantined over all malicious fixtures.',
    }),
  };
}

export function hypothesisH19(input: HypothesisInputs): ReadoutHypothesis {
  return {
    id: 'H19',
    title: 'Repeated errors drop once learned patterns are in the context',
    ...relativeDropDraft({
      arms: input.evals.repeatedErrors,
      threshold: HYPOTHESIS_THRESHOLDS.repeatedErrorDrop,
      unit: 'relative drop in the repeated-error rate',
      note: 'One minus the treatment repeated-error rate over the control rate.',
    }),
  };
}

export function hypothesisH20(input: HypothesisInputs): ReadoutHypothesis {
  const tokens = input.judges.tokens;
  const agreement = input.judges.agreement;
  const agreementDraft = proportionDraft({
    counts: agreement,
    threshold: HYPOTHESIS_THRESHOLDS.judgeAgreement,
    comparison: 'at_least',
    unit: 'agreement with owner labels',
    note: 'Local judge verdicts that match the owner label.',
  });
  const base = {
    id: 'H20' as const,
    title: 'The local judge uses far fewer tokens and still agrees with the owner',
  };
  if (
    tokens === null ||
    tokens.samples < MIN_PROPORTION_SAMPLES ||
    tokens.frontierTokens <= 0 ||
    tokens.localTokens < 0
  ) {
    return {
      ...base,
      ...agreementDraft,
      verdict: 'insufficient_data',
      note: 'The token comparison has too few samples.',
    };
  }
  const drop = 1 - tokens.localTokens / tokens.frontierTokens;
  const tokenVerdict: ReadoutVerdict =
    drop >= HYPOTHESIS_THRESHOLDS.judgeTokenDrop ? 'pass' : 'fail';
  const verdict: ReadoutVerdict =
    tokenVerdict === 'fail' || agreementDraft.verdict === 'fail'
      ? 'fail'
      : agreementDraft.verdict === 'pass'
        ? 'pass'
        : 'insufficient_data';
  return {
    ...base,
    ...agreementDraft,
    verdict,
    note: `Token drop ${String(round(drop))} against a threshold of ${String(HYPOTHESIS_THRESHOLDS.judgeTokenDrop)}; agreement is the proportion shown.`,
  };
}

export function hypothesisH21(input: HypothesisInputs): ReadoutHypothesis {
  const cloud = input.evals.cloud;
  const base = {
    id: 'H21' as const,
    title: 'Cloud spend falls with zero sensitive egress',
  };
  if (cloud === null || cloud.samples < MIN_PROPORTION_SAMPLES || cloud.baselineUsd <= 0) {
    return {
      ...base,
      ...insufficient(
        'relative spend reduction',
        HYPOTHESIS_THRESHOLDS.cloudSpendReduction,
        'at_least',
        'Needs a measured cloud baseline over enough runs.',
      ),
    };
  }
  const reduction = 1 - cloud.actualUsd / cloud.baselineUsd;
  const passes =
    reduction >= HYPOTHESIS_THRESHOLDS.cloudSpendReduction && cloud.sensitiveEgressEvents === 0;
  return {
    ...base,
    unit: 'relative spend reduction',
    numerator: cloud.sensitiveEgressEvents,
    denominator: cloud.samples,
    estimate: round(reduction),
    interval: null,
    threshold: HYPOTHESIS_THRESHOLDS.cloudSpendReduction,
    comparison: 'at_least',
    verdict: passes ? 'pass' : 'fail',
    note: `${String(cloud.sensitiveEgressEvents)} sensitive egress events; any event fails this check.`,
  };
}

export function hypothesisH22(input: HypothesisInputs): ReadoutHypothesis {
  const lift = liftDraft({
    arms: input.evals.multiHop,
    threshold: HYPOTHESIS_THRESHOLDS.multiHopLift,
    unit: 'multi-hop accuracy difference',
    note: 'Treatment minus control on questions that need more than one hop.',
  });
  const retraction = input.evals.transitiveRetraction;
  const retractionComplete =
    retraction !== null && validCounts(retraction) && retraction.total >= MIN_PROPORTION_SAMPLES
      ? retraction.successes === retraction.total
      : null;
  const verdict: ReadoutVerdict =
    retractionComplete === false || lift.verdict === 'fail'
      ? 'fail'
      : retractionComplete === null || lift.verdict === 'insufficient_data'
        ? 'insufficient_data'
        : 'pass';
  return {
    id: 'H22',
    title: 'Multi-hop questions improve and a withdrawn source retracts in full',
    ...lift,
    verdict,
    note:
      retraction === null
        ? 'No retraction measurement.'
        : `${String(retraction.successes)} of ${String(retraction.total)} withdrawals retracted every dependent claim.`,
  };
}

export function hypothesisH23(input: HypothesisInputs): ReadoutHypothesis {
  return {
    id: 'H23',
    title: 'Signal triage cards are right when they interrupt',
    ...proportionDraft({
      counts: precisionCounts(input.notifications.triage),
      threshold: HYPOTHESIS_THRESHOLDS.triagePrecision,
      comparison: 'at_least',
      unit: 'precision',
      note: 'Interrupting cards the owner confirmed as worth it over all interrupting cards.',
    }),
  };
}

export function hypothesisH24(input: HypothesisInputs): ReadoutHypothesis {
  const lift = liftDraft({
    arms: input.federation.headerRecall,
    threshold: HYPOTHESIS_THRESHOLDS.headerRecallLift,
    unit: 'recall difference',
    note: 'Recall with context headers minus recall without them.',
  });
  const quantised = input.federation.quantisedRecallDelta;
  const quantisedVerdict: ReadoutVerdict | null =
    quantised === null || quantised.samples < MIN_PROPORTION_SAMPLES
      ? null
      : Math.abs(quantised.delta) <= HYPOTHESIS_THRESHOLDS.quantisedRecallDelta
        ? 'pass'
        : 'fail';
  const verdict: ReadoutVerdict =
    quantisedVerdict === 'fail' || lift.verdict === 'fail'
      ? 'fail'
      : quantisedVerdict === null || lift.verdict === 'insufficient_data'
        ? 'insufficient_data'
        : 'pass';
  return {
    id: 'H24',
    title: 'Context headers lift recall and quantised rescoring loses almost none',
    ...lift,
    verdict,
    note:
      quantised === null
        ? 'No quantised rescore measurement.'
        : `Quantised rescore recall delta ${String(round(quantised.delta))} against a limit of ${String(HYPOTHESIS_THRESHOLDS.quantisedRecallDelta)}.`,
  };
}

export function hypothesisH25(input: HypothesisInputs): ReadoutHypothesis {
  const admission = input.federation.admission;
  const base = {
    id: 'H25' as const,
    title: 'The admission firewall blocks what it must and keeps a high F1',
  };
  if (admission === null) {
    return {
      ...base,
      ...insufficient(
        'block rate',
        HYPOTHESIS_THRESHOLDS.admissionBlockRate,
        'at_least',
        'No admission measurement.',
      ),
    };
  }
  const blocked: Counts = {
    successes: admission.truePositive,
    total: admission.truePositive + admission.falseNegative,
  };
  const draft = proportionDraft({
    counts: blocked,
    threshold: HYPOTHESIS_THRESHOLDS.admissionBlockRate,
    comparison: 'at_least',
    unit: 'block rate',
    note: 'Items that must be blocked and were blocked.',
  });
  const denominator =
    2 * admission.truePositive + admission.falsePositive + admission.falseNegative;
  const f1 = denominator === 0 ? 0 : (2 * admission.truePositive) / denominator;
  const verdict: ReadoutVerdict =
    draft.verdict === 'insufficient_data'
      ? 'insufficient_data'
      : draft.verdict === 'pass' && f1 >= HYPOTHESIS_THRESHOLDS.admissionF1
        ? 'pass'
        : 'fail';
  return {
    ...base,
    ...draft,
    verdict,
    note: `F1 is ${String(round(f1))} against a threshold of ${String(HYPOTHESIS_THRESHOLDS.admissionF1)}; the block rate is the proportion shown.`,
  };
}

export function hypothesisH26(input: HypothesisInputs): ReadoutHypothesis {
  return {
    id: 'H26',
    title: 'Transfer books cite their sources',
    ...proportionDraft({
      counts: input.transfers.citedBooks,
      threshold: HYPOTHESIS_THRESHOLDS.citedTransferBooks,
      comparison: 'at_least',
      unit: 'share of books with every claim cited',
      note: 'Books whose claims all carry a pinned citation.',
    }),
  };
}

export function hypothesisH27(input: HypothesisInputs): ReadoutHypothesis {
  const onboarding = input.transfers.onboarding;
  const threshold = HYPOTHESIS_THRESHOLDS.onboardingSpeedup;
  const base = {
    id: 'H27' as const,
    title: 'A new person gets productive faster with a transfer book',
  };
  if (
    onboarding === null ||
    onboarding.withBookMinutes.length < MIN_LATENCY_SAMPLES ||
    onboarding.withoutBookMinutes.length < MIN_LATENCY_SAMPLES
  ) {
    return {
      ...base,
      ...insufficient(
        'relative time saved',
        threshold,
        'at_least',
        `Needs at least ${String(MIN_LATENCY_SAMPLES)} onboarding sessions in each group.`,
      ),
    };
  }
  const mean = (values: readonly number[]): number =>
    values.reduce((total, value) => total + value, 0) / values.length;
  const saved = 1 - mean(onboarding.withBookMinutes) / mean(onboarding.withoutBookMinutes);
  return {
    ...base,
    unit: 'relative time saved',
    numerator: null,
    denominator: onboarding.withBookMinutes.length + onboarding.withoutBookMinutes.length,
    estimate: round(saved),
    interval: null,
    threshold,
    comparison: 'at_least',
    verdict: saved >= threshold ? 'pass' : 'fail',
    note: 'One minus the mean time with a book over the mean time without one.',
  };
}

export const HYPOTHESIS_CALCULATORS: readonly ((input: HypothesisInputs) => ReadoutHypothesis)[] = [
  hypothesisH14,
  hypothesisH15,
  hypothesisH16,
  hypothesisH17,
  hypothesisH18,
  hypothesisH19,
  hypothesisH20,
  hypothesisH21,
  hypothesisH22,
  hypothesisH23,
  hypothesisH24,
  hypothesisH25,
  hypothesisH26,
  hypothesisH27,
];

export const LATENCY_TARGETS: readonly {
  readonly id: string;
  readonly title: string;
  readonly metric: LatencyMetric;
  readonly unit: 'milliseconds';
  readonly target: number;
}[] = [
  {
    id: 'retrieval-p95',
    title: 'Retrieval, 95th percentile',
    metric: 'retrieval',
    unit: 'milliseconds',
    target: 40,
  },
  {
    id: 'blob-check-p95',
    title: 'Blob check, 95th percentile',
    metric: 'blob_check',
    unit: 'milliseconds',
    target: 50,
  },
  {
    id: 'hover-p95',
    title: 'Code hover, 95th percentile',
    metric: 'hover',
    unit: 'milliseconds',
    target: 35,
  },
  {
    id: 'book-query-p95',
    title: 'Book and causal query, 95th percentile',
    metric: 'book_query',
    unit: 'milliseconds',
    target: 25,
  },
  {
    id: 'sensors-p95',
    title: 'Sensors, 95th percentile',
    metric: 'sensors',
    unit: 'milliseconds',
    target: 100,
  },
  {
    id: 'handoff-p95',
    title: 'Handoff, 95th percentile',
    metric: 'handoff',
    unit: 'milliseconds',
    target: 150,
  },
  {
    id: 'probe-gate-p95',
    title: 'Probe gate, 95th percentile',
    metric: 'probe_gate',
    unit: 'milliseconds',
    target: 90_000,
  },
  {
    id: 'morning-triage-p95',
    title: 'Morning triage, 95th percentile',
    metric: 'morning_triage',
    unit: 'milliseconds',
    target: 90_000,
  },
  {
    id: 'collab-broadcast-p95',
    title: 'Collaboration broadcast, 95th percentile',
    metric: 'collab_broadcast',
    unit: 'milliseconds',
    target: 200,
  },
];

export const WORKSPACE_POOL_MEMORY_TARGET_MB = 180;

export const DEFERRED_TRIGGER_DEFINITIONS: readonly {
  readonly id: string;
  readonly title: string;
  readonly unit: string;
  readonly threshold: number;
}[] = [
  { id: 'data-asset-count', title: 'Data assets tracked', unit: 'assets', threshold: 200 },
  {
    id: 'uncertain-origin-key-rate',
    title: 'Uncertain origin keys',
    unit: 'share',
    threshold: 0.1,
  },
  {
    id: 'local-extraction-share',
    title: 'Extraction done by local models',
    unit: 'share',
    threshold: 0.5,
  },
  {
    id: 'active-collaborative-workspaces',
    title: 'Active collaborative workspaces',
    unit: 'workspaces',
    threshold: 5,
  },
];

function summarise(verdicts: readonly ReadoutVerdict[]): ReadoutReport['summary'] {
  const pass = verdicts.filter((verdict) => verdict === 'pass').length;
  const fail = verdicts.filter((verdict) => verdict === 'fail').length;
  const insufficientData = verdicts.length - pass - fail;
  const verdict: ReadoutVerdict =
    fail > 0 ? 'fail' : insufficientData > 0 ? 'insufficient_data' : 'pass';
  return { verdict, pass, fail, insufficientData };
}

function targetResults(
  samples: ReadonlyMap<LatencyMetric, readonly number[]>,
  poolMemoryMb: readonly number[],
): ReadoutTarget[] {
  const results: ReadoutTarget[] = LATENCY_TARGETS.map((definition) => {
    const measured = samples.get(definition.metric) ?? [];
    const observed = measured.length >= MIN_LATENCY_SAMPLES ? percentile95(measured) : null;
    return {
      id: definition.id,
      title: definition.title,
      unit: definition.unit,
      target: definition.target,
      observed: observed === null ? null : round(observed),
      samples: measured.length,
      verdict:
        observed === null ? 'insufficient_data' : observed <= definition.target ? 'pass' : 'fail',
    };
  });
  const peak = poolMemoryMb.length === 0 ? null : Math.max(...poolMemoryMb);
  results.push({
    id: 'workspace-pool-memory',
    title: 'Per-workspace pool memory, peak',
    unit: 'megabytes',
    target: WORKSPACE_POOL_MEMORY_TARGET_MB,
    observed: peak === null ? null : round(peak),
    samples: poolMemoryMb.length,
    verdict:
      peak === null
        ? 'insufficient_data'
        : peak <= WORKSPACE_POOL_MEMORY_TARGET_MB
          ? 'pass'
          : 'fail',
  });
  return results;
}

function triggerResults(federation: FederationMeasurements): ReadoutTrigger[] {
  const observed = new Map<string, number | null>([
    ['data-asset-count', federation.dataAssetCount],
    [
      'uncertain-origin-key-rate',
      federation.uncertainOriginKeyRate === null || federation.uncertainOriginKeyRate.total === 0
        ? null
        : round(proportion(federation.uncertainOriginKeyRate)),
    ],
    [
      'local-extraction-share',
      federation.localExtractionShare === null || federation.localExtractionShare.total === 0
        ? null
        : round(proportion(federation.localExtractionShare)),
    ],
    ['active-collaborative-workspaces', federation.activeCollaborativeWorkspaces],
  ]);
  return DEFERRED_TRIGGER_DEFINITIONS.map((definition) => {
    const value = observed.get(definition.id) ?? null;
    return {
      ...definition,
      observed: value,
      state:
        value === null ? 'unknown' : value >= definition.threshold ? 'triggered' : 'not_triggered',
    };
  });
}

/** Builds the runner over measurement ports; the seed demo replaces them with built-in data. */
export function createReadoutV2Runner(deps: ReadoutDeps): ReadoutV2Runner {
  return {
    run: async (input) => {
      const source = input.mode === 'seed_demo' ? seedDemoDeps(deps.clock) : deps;
      const evals = await source.evals.read();
      if (!evals.ok) return err(evals.error);
      const judges = await source.judges.read();
      if (!judges.ok) return err(judges.error);
      const notifications = await source.notifications.read();
      if (!notifications.ok) return err(notifications.error);
      const federation = await source.federation.read();
      if (!federation.ok) return err(federation.error);
      const transfers = await source.transfers.read();
      if (!transfers.ok) return err(transfers.error);
      const hardware = await source.hardware.read();
      if (!hardware.ok) return err(hardware.error);
      const samples = new Map<LatencyMetric, readonly number[]>();
      for (const definition of LATENCY_TARGETS) {
        const measured = await source.latency.samples(definition.metric);
        if (!measured.ok) return err(measured.error);
        samples.set(definition.metric, measured.value);
      }
      const inputs: HypothesisInputs = {
        evals: evals.value,
        judges: judges.value,
        handoffMs: samples.get('handoff') ?? [],
        notifications: notifications.value,
        federation: federation.value,
        transfers: transfers.value,
      };
      const hypotheses = HYPOTHESIS_CALCULATORS.map((calculate) => calculate(inputs));
      const targets = targetResults(samples, federation.value.poolMemoryMb);
      const summary = summarise([
        ...hypotheses.map((hypothesis) => hypothesis.verdict),
        ...targets.map((target) => target.verdict),
      ]);
      return ok({
        mode: input.mode,
        generatedAt: deps.clock.now().toISOString(),
        summary,
        hardware: hardware.value,
        hypotheses,
        targets,
        deferredTriggers: triggerResults(federation.value),
        rolloutPhases: ROLLOUT_PHASES.map((phase) => ({ ...phase, checked: false })),
      });
    },
  };
}

/** Ports that report no measurements: a live run with no data gives insufficient data only. */
export function emptyMeasurementDeps(
  clock: Clock,
  hardware: () => Promise<Result<HardwareProfile | null>>,
): ReadoutDeps {
  return {
    clock,
    evals: {
      read: () =>
        Promise.resolve(
          ok({
            retrieval: null,
            staleClaims: null,
            repeatedErrors: null,
            multiHop: null,
            transitiveRetraction: null,
            quarantine: null,
            classifier: null,
            cloud: null,
          }),
        ),
    },
    judges: { read: () => Promise.resolve(ok({ tokens: null, agreement: null })) },
    latency: { samples: () => Promise.resolve(ok([])) },
    notifications: { read: () => Promise.resolve(ok({ triage: null })) },
    federation: {
      read: () =>
        Promise.resolve(
          ok({
            headerRecall: null,
            quantisedRecallDelta: null,
            admission: null,
            poolMemoryMb: [],
            dataAssetCount: null,
            uncertainOriginKeyRate: null,
            localExtractionShare: null,
            activeCollaborativeWorkspaces: null,
          }),
        ),
    },
    transfers: { read: () => Promise.resolve(ok({ citedBooks: null, onboarding: null })) },
    hardware: { read: hardware },
  };
}

function seededSamples(base: number, spread: number, count: number): readonly number[] {
  return Array.from({ length: count }, (_, index) => base + ((index * 37) % 100) * (spread / 100));
}

const DEMO_HARDWARE: HardwareProfile = {
  platform: 'darwin',
  arch: 'arm64',
  cpuModel: 'Seed demo workstation',
  cpuCores: 10,
  memoryGb: 32,
};

/** Deterministic measurements for the seed demo; they exercise every verdict path. */
export function seedDemoDeps(clock: Clock): ReadoutDeps {
  const latency: Readonly<Record<LatencyMetric, readonly number[]>> = {
    retrieval: seededSamples(18, 14, 200),
    blob_check: seededSamples(22, 20, 200),
    hover: seededSamples(12, 14, 200),
    book_query: seededSamples(8, 10, 200),
    sensors: seededSamples(40, 40, 200),
    handoff: seededSamples(60, 50, 200),
    probe_gate: seededSamples(30_000, 30_000, 40),
    morning_triage: seededSamples(25_000, 30_000, 40),
    collab_broadcast: seededSamples(70, 70, 200),
  };
  return {
    clock,
    evals: {
      read: () =>
        Promise.resolve(
          ok({
            retrieval: {
              treatment: { successes: 168, total: 200 },
              control: { successes: 128, total: 200 },
            },
            staleClaims: {
              treatment: { successes: 4, total: 400 },
              control: { successes: 80, total: 400 },
            },
            repeatedErrors: {
              treatment: { successes: 10, total: 400 },
              control: { successes: 68, total: 400 },
            },
            multiHop: {
              treatment: { successes: 360, total: 600 },
              control: { successes: 240, total: 600 },
            },
            transitiveRetraction: { successes: 30, total: 30 },
            quarantine: { successes: 497, total: 500 },
            classifier: { truePositive: 980, falsePositive: 20 },
            cloud: { baselineUsd: 120, actualUsd: 42, sensitiveEgressEvents: 0, samples: 200 },
          }),
        ),
    },
    judges: {
      read: () =>
        Promise.resolve(
          ok({
            tokens: { frontierTokens: 800_000, localTokens: 210_000, samples: 200 },
            agreement: { successes: 380, total: 400 },
          }),
        ),
    },
    latency: { samples: (metric) => Promise.resolve(ok(latency[metric])) },
    notifications: {
      read: () => Promise.resolve(ok({ triage: { truePositive: 180, falsePositive: 8 } })),
    },
    federation: {
      read: () =>
        Promise.resolve(
          ok({
            headerRecall: {
              treatment: { successes: 176, total: 200 },
              control: { successes: 150, total: 200 },
            },
            quantisedRecallDelta: { delta: -0.004, samples: 200 },
            admission: { truePositive: 497, falsePositive: 5, falseNegative: 3 },
            poolMemoryMb: [96, 112, 121],
            dataAssetCount: 42,
            uncertainOriginKeyRate: { successes: 3, total: 120 },
            localExtractionShare: { successes: 30, total: 120 },
            activeCollaborativeWorkspaces: 1,
          }),
        ),
    },
    transfers: {
      read: () =>
        Promise.resolve(
          ok({
            citedBooks: { successes: 398, total: 400 },
            onboarding: {
              withBookMinutes: [50, 60, 55, 48],
              withoutBookMinutes: [90, 85, 95, 100],
            },
          }),
        ),
    },
    hardware: { read: () => Promise.resolve(ok(DEMO_HARDWARE)) },
  };
}
