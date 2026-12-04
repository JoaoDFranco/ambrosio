// SPDX-License-Identifier: Apache-2.0
// Dream Cycle planner: phased overnight consolidation, budgets, risk classes and morning review caps.
// The seven-stage state machine in @ambrosio/domain-knowledge is authoritative; this phase model
// remains only until the orchestrator stops importing it.

import {
  appError,
  assertNever,
  err,
  ok,
  type AppError,
  type IdGenerator,
  type Result,
} from '@ambrosio/kernel';
import {
  DREAM_PHASES,
  DREAM_PHASE_STATUSES,
  DREAM_PROPOSAL_OPS,
  type DreamPhase,
  type DreamPhaseStatus,
  type DreamProposal,
  type DreamProposalOp,
  type DreamRiskClass,
  type DreamRunReport,
  type ToggleMode,
} from '@ambrosio/schemas';

export { DREAM_PHASES, DREAM_PHASE_STATUSES };
export type { DreamPhase, DreamPhaseStatus, DreamProposal, DreamRiskClass, DreamRunReport };

/** Nearest stage of the seven-stage state machine for each phase of this model. */
export const DREAM_PHASE_STAGE: Readonly<Record<DreamPhase, 1 | 2 | 3 | 4 | 5 | 6 | 7>> = {
  snapshot: 1,
  replay: 3,
  integrate: 4,
  forget: 5,
  verify: 6,
  rehearse: 7,
};

export type DreamBudget = {
  readonly usd: number;
  readonly minutes: number;
};

export type DreamPhaseStatuses = {
  readonly snapshot: DreamPhaseStatus;
  readonly replay: DreamPhaseStatus;
  readonly integrate: DreamPhaseStatus;
  readonly verify: DreamPhaseStatus;
  readonly forget: DreamPhaseStatus;
  readonly rehearse: DreamPhaseStatus;
};

export type DreamRunState = {
  readonly id: string;
  readonly watermark: number;
  readonly phase: DreamPhase;
  readonly budget: DreamBudget;
  readonly spent: DreamBudget;
  readonly checkpoint: unknown;
  readonly reportId: string | null;
  readonly phaseStatuses: DreamPhaseStatuses;
  readonly shadow: boolean;
  readonly reportErrorCode: string | null;
};

export type StartDreamRunInput = {
  readonly watermark: number;
  readonly budget: DreamBudget;
  readonly dreamEnabled: ToggleMode;
  readonly newId: IdGenerator;
};

export type DirtySetInput = {
  readonly revisedSincePreviousWatermark: readonly string[];
  readonly usedInYesterdayRuns: readonly string[];
  readonly sweepFlagged: readonly string[];
  readonly negativeFeedback: readonly string[];
  readonly pastReviewDate: readonly string[];
  readonly bagReferencesUsed: readonly string[];
  readonly bagReferencesContradicted: readonly string[];
  readonly bagReferencesReAnchored: readonly string[];
};

export type DreamUnitMeta = {
  readonly dokLevel: 1 | 2 | 3 | 4 | null;
  readonly touchesPolicyRule: boolean;
  readonly touchesBrainLift: boolean;
  readonly lastVerifiedRefresh: boolean;
  readonly anchorMovedIdenticalSnippet: boolean;
  readonly usageCounterUpdate: boolean;
  readonly bagWeightUpdate: boolean;
  readonly deterministicCodeCheck: boolean;
  readonly highConfidenceLink: boolean;
  readonly newBagReference: boolean;
  readonly structuralChange: boolean;
  readonly dok2Summary: boolean;
  readonly importance: number;
  readonly usage: number;
  readonly centrality: number;
  readonly verificationRecency: number;
  readonly riskIfWrong: number;
  readonly superseded: boolean;
  readonly contested: boolean;
  readonly verified: boolean;
  readonly summarySourcesArePrimary: boolean;
  readonly bagReferenceTarget: boolean;
};

export type DreamProposalDraft = {
  readonly id: string;
  readonly op: DreamProposalOp | 'DELETE';
  readonly units: readonly string[];
  readonly diff?: string;
  readonly evidence: readonly string[];
  readonly confidence: number;
  readonly meta: DreamUnitMeta;
};

export type DreamQuestionItem = {
  readonly kind: 'question';
  readonly id: string;
  readonly units: readonly string[];
  readonly prompt: string;
  readonly counterEvidence: readonly string[];
};

export type ClassifiedDreamProposal = {
  readonly kind: 'proposal';
  readonly proposal: DreamProposal;
  readonly touchesBagMetadata: boolean;
};

export type ScoredDreamProposal = {
  readonly proposal: DreamProposal;
  readonly reviewValue: number;
};

export type MorningReviewCapResult = {
  readonly included: readonly ScoredDreamProposal[];
  readonly deferred: number;
};

export type DreamReportBundle = {
  readonly report: DreamRunReport;
  readonly shadow: boolean;
  readonly proposalsHiddenFromInbox: boolean;
  readonly errorCode: string | null;
};

export type DreamToggleSnapshot = {
  readonly dreamEnabled: ToggleMode;
  readonly dreamAutoApplyClassA: ToggleMode;
  readonly bagsAutoApplyMetadata: ToggleMode;
};

export type AutoApplyReversal = {
  readonly proposalId: string;
  readonly summary: string;
};

export type AutoApplySelection = {
  readonly proposals: readonly DreamProposal[];
  readonly reversals: readonly AutoApplyReversal[];
};

// Default chosen: value score weights for overnight forgetting.
export const VALUE_WEIGHTS = {
  importance: 0.25,
  usage: 0.25,
  centrality: 0.2,
  verificationRecency: 0.15,
  riskIfWrong: 0.15,
} as const;

// Default chosen: units below this score may become deprecation proposals when also eligible.
export const DEPRECATION_VALUE_THRESHOLD = 0.2 as const;

// Default chosen: estimated morning review seconds per risk class.
export const REVIEW_SECONDS_BY_CLASS: Readonly<Record<DreamRiskClass, number>> = {
  A: 15,
  B: 45,
  C: 120,
  D: 90,
};

// Default chosen: morning review time budget in minutes.
export const DEFAULT_REVIEW_CAP_MINUTES = 15 as const;

const TERMINAL_PHASE_STATUSES: ReadonlySet<DreamPhaseStatus> = new Set([
  'done',
  'skipped',
  'failed',
]);

const PROPOSAL_OP_SET: ReadonlySet<string> = new Set(DREAM_PROPOSAL_OPS);

const CLASS_A_OPS: ReadonlySet<DreamProposalOp> = new Set(['UPDATE', 'NOOP']);

function initialPhaseStatuses(): DreamPhaseStatuses {
  return {
    snapshot: 'running',
    replay: 'pending',
    integrate: 'pending',
    verify: 'pending',
    forget: 'pending',
    rehearse: 'pending',
  };
}

function withPhaseStatus(
  statuses: DreamPhaseStatuses,
  phase: DreamPhase,
  status: DreamPhaseStatus,
): DreamPhaseStatuses {
  switch (phase) {
    case 'snapshot':
      return { ...statuses, snapshot: status };
    case 'replay':
      return { ...statuses, replay: status };
    case 'integrate':
      return { ...statuses, integrate: status };
    case 'verify':
      return { ...statuses, verify: status };
    case 'forget':
      return { ...statuses, forget: status };
    case 'rehearse':
      return { ...statuses, rehearse: status };
    default:
      return assertNever(phase);
  }
}

function phaseIndex(phase: DreamPhase): number {
  return DREAM_PHASES.indexOf(phase);
}

/** Returns the next phase that still needs work, respecting order. */
export function nextPhase(state: DreamRunState): DreamPhase | null {
  for (const phase of DREAM_PHASES) {
    const status = state.phaseStatuses[phase];
    if (status === 'pending' || status === 'running') {
      return phase;
    }
  }
  return null;
}

/** Starts a dream run when the capability toggle allows it. */
export function startDreamRun(input: StartDreamRunInput): Result<DreamRunState, AppError> {
  if (input.dreamEnabled === 'off') {
    return err(appError('toggle_off', 'dream cycle is disabled'));
  }
  const id = input.newId.next();
  const reportId = input.newId.next();
  return ok({
    id,
    watermark: input.watermark,
    phase: 'snapshot',
    budget: input.budget,
    spent: { usd: 0, minutes: 0 },
    checkpoint: null,
    reportId,
    phaseStatuses: initialPhaseStatuses(),
    shadow: input.dreamEnabled === 'shadow',
    reportErrorCode: null,
  });
}

/** Collects the incremental dirty set for the snapshot phase. */
export function computeDirtySet(input: DirtySetInput): readonly string[] {
  const merged = new Set<string>();
  for (const unitId of input.revisedSincePreviousWatermark) {
    merged.add(unitId);
  }
  for (const unitId of input.usedInYesterdayRuns) {
    merged.add(unitId);
  }
  for (const unitId of input.sweepFlagged) {
    merged.add(unitId);
  }
  for (const unitId of input.negativeFeedback) {
    merged.add(unitId);
  }
  for (const unitId of input.pastReviewDate) {
    merged.add(unitId);
  }
  for (const refId of input.bagReferencesUsed) {
    merged.add(refId);
  }
  for (const refId of input.bagReferencesContradicted) {
    merged.add(refId);
  }
  for (const refId of input.bagReferencesReAnchored) {
    merged.add(refId);
  }
  return [...merged].sort((left, right) => left.localeCompare(right));
}

function assertPhaseCanComplete(state: DreamRunState, phase: DreamPhase): Result<void, AppError> {
  const expected = nextPhase(state);
  if (expected === null) {
    return err(appError('precondition_failed', 'dream run has no active phase'));
  }
  if (expected !== phase) {
    return err(appError('conflict', `expected phase ${expected} but received ${phase}`));
  }
  return ok(undefined);
}

/** Records a checkpoint after a phase completes and advances in order. */
export function recordCheckpoint(
  state: DreamRunState,
  phase: DreamPhase,
  checkpoint: unknown,
): Result<DreamRunState, AppError> {
  const orderCheck = assertPhaseCanComplete(state, phase);
  if (!orderCheck.ok) {
    return orderCheck;
  }
  let statuses = withPhaseStatus(state.phaseStatuses, phase, 'done');
  const phaseOrder = phaseIndex(phase);
  const next = DREAM_PHASES[phaseOrder + 1];
  if (next !== undefined) {
    statuses = withPhaseStatus(statuses, next, 'running');
  }
  return ok({
    ...state,
    phase: next ?? phase,
    checkpoint,
    phaseStatuses: statuses,
  });
}

/** Resumes an interrupted run when the watermark still matches. */
export function resumeDreamRun(
  state: DreamRunState,
  watermark: number,
): Result<DreamRunState, AppError> {
  if (state.watermark !== watermark) {
    return err(appError('conflict', 'watermark mismatch on resume'));
  }
  const active = nextPhase(state);
  if (active === null) {
    return ok(state);
  }
  return ok({
    ...state,
    phase: active,
    phaseStatuses: withPhaseStatus(state.phaseStatuses, active, 'running'),
  });
}

function budgetWouldExceed(budget: DreamBudget, spent: DreamBudget, cost: DreamBudget): boolean {
  return spent.usd + cost.usd > budget.usd || spent.minutes + cost.minutes > budget.minutes;
}

function markRemainingSkippedExceptRehearse(statuses: DreamPhaseStatuses): DreamPhaseStatuses {
  let nextStatuses = statuses;
  for (const phase of DREAM_PHASES) {
    if (phase === 'rehearse') {
      continue;
    }
    const status = nextStatuses[phase];
    if (status === 'pending' || status === 'running') {
      nextStatuses = withPhaseStatus(nextStatuses, phase, 'skipped');
    }
  }
  if (nextStatuses.rehearse === 'pending') {
    nextStatuses = withPhaseStatus(nextStatuses, 'rehearse', 'running');
  }
  return nextStatuses;
}

/** Adds spend and stops gracefully when the nightly budget is exhausted. */
export function chargeBudget(
  state: DreamRunState,
  cost: DreamBudget,
): Result<DreamRunState, AppError> {
  if (cost.usd < 0 || cost.minutes < 0) {
    return err(appError('validation_failed', 'budget cost must be non-negative'));
  }
  const spent = {
    usd: state.spent.usd + cost.usd,
    minutes: state.spent.minutes + cost.minutes,
  };
  if (!budgetWouldExceed(state.budget, state.spent, cost)) {
    return ok({ ...state, spent });
  }
  const active = nextPhase(state);
  let statuses = state.phaseStatuses;
  if (active !== null && active !== 'rehearse' && statuses[active] === 'running') {
    statuses = withPhaseStatus(statuses, active, 'skipped');
  }
  statuses = markRemainingSkippedExceptRehearse(statuses);
  return ok({
    ...state,
    spent,
    phase: 'rehearse',
    phaseStatuses: statuses,
    reportErrorCode: 'budget_exceeded',
  });
}

function hasContent(diff: string | undefined): diff is string {
  return diff !== undefined && diff.trim().length > 0;
}

function isWholeUnitRewrite(diff: string, bodyLength: number): boolean {
  let removedLength = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('-') && !line.startsWith('---')) {
      removedLength += Math.max(0, line.length - 1);
    }
  }
  return removedLength >= bodyLength * 0.9;
}

/** Validates proposal shape before risk classification. */
export function validateDreamProposal(
  draft: DreamProposalDraft,
  unitBodyLengths: Readonly<Record<string, number>>,
): Result<DreamProposalDraft, AppError> {
  if (draft.op === 'DELETE') {
    return err(appError('validation_failed', 'DELETE is not a valid dream proposal operation'));
  }
  if (!PROPOSAL_OP_SET.has(draft.op)) {
    return err(appError('validation_failed', 'unknown dream proposal operation'));
  }
  if (draft.evidence.length === 0) {
    return err(appError('validation_failed', 'dream proposals require evidence'));
  }
  if (draft.confidence < 0 || draft.confidence > 1) {
    return err(appError('validation_failed', 'confidence must be between 0 and 1'));
  }
  if (draft.units.length === 0) {
    return err(appError('validation_failed', 'dream proposals require at least one unit'));
  }
  if (draft.op === 'UPDATE' && hasContent(draft.diff)) {
    const primaryUnit = draft.units[0];
    const bodyLength = primaryUnit === undefined ? undefined : unitBodyLengths[primaryUnit];
    if (bodyLength === undefined || !Number.isFinite(bodyLength) || bodyLength <= 0) {
      return err(
        appError('validation_failed', 'content updates require the current unit body length'),
      );
    }
    if (isWholeUnitRewrite(draft.diff, bodyLength)) {
      return err(appError('validation_failed', 'whole-unit rewrites are not allowed'));
    }
  }
  if (draft.meta.dok2Summary && !draft.meta.summarySourcesArePrimary) {
    return err(appError('validation_failed', 'DOK2 summaries must cite primary sources'));
  }
  return ok(draft);
}

function riskFromMeta(
  meta: DreamUnitMeta,
  op: DreamProposalOp,
  hasContentDiff: boolean,
): DreamRiskClass {
  if (
    meta.touchesPolicyRule ||
    meta.touchesBrainLift ||
    meta.dokLevel === 3 ||
    meta.dokLevel === 4
  ) {
    return 'D';
  }
  if (
    meta.structuralChange ||
    meta.dok2Summary ||
    op === 'MERGE' ||
    op === 'SPLIT' ||
    op === 'DEPRECATE' ||
    op === 'MOVE'
  ) {
    return 'C';
  }
  if (
    (meta.dokLevel === 1 && meta.deterministicCodeCheck && op === 'UPDATE') ||
    (meta.highConfidenceLink && op === 'LINK') ||
    meta.newBagReference
  ) {
    return 'B';
  }
  const metadataOnly =
    meta.lastVerifiedRefresh ||
    meta.anchorMovedIdenticalSnippet ||
    meta.usageCounterUpdate ||
    meta.bagWeightUpdate;
  if (metadataOnly && !hasContentDiff && (op === 'UPDATE' || op === 'NOOP')) {
    return 'A';
  }
  return 'B';
}

/** Maps a draft proposal to a risk class or a human question for normative content. */
export function classifyRisk(
  draft: DreamProposalDraft,
  unitBodyLengths: Readonly<Record<string, number>>,
): Result<ClassifiedDreamProposal | DreamQuestionItem, AppError> {
  const validated = validateDreamProposal(draft, unitBodyLengths);
  if (!validated.ok) {
    return validated;
  }
  const hasContentDiff = hasContent(draft.diff);
  const riskClass = riskFromMeta(draft.meta, draft.op as DreamProposalOp, hasContentDiff);
  if (riskClass === 'D' && hasContentDiff) {
    return ok({
      kind: 'question',
      id: draft.id,
      units: draft.units,
      prompt: 'Normative or high-depth content needs a human decision.',
      counterEvidence: [...draft.evidence],
    });
  }
  return ok({
    kind: 'proposal',
    proposal: {
      id: draft.id,
      op: draft.op as DreamProposalOp,
      riskClass,
      units: [...draft.units],
      diff: draft.diff,
      evidence: [...draft.evidence],
      confidence: draft.confidence,
    },
    touchesBagMetadata:
      draft.meta.bagReferenceTarget || draft.meta.bagWeightUpdate || draft.meta.newBagReference,
  });
}

/** Computes a unit value score used for forgetting and review ordering. */
export function valueScore(meta: DreamUnitMeta): number {
  const raw =
    VALUE_WEIGHTS.importance * meta.importance +
    VALUE_WEIGHTS.usage * meta.usage +
    VALUE_WEIGHTS.centrality * meta.centrality +
    VALUE_WEIGHTS.verificationRecency * meta.verificationRecency +
    VALUE_WEIGHTS.riskIfWrong * (1 - meta.riskIfWrong);
  return Math.max(0, Math.min(1, raw));
}

/** Builds a deprecation proposal when value and eligibility allow it. */
export function deprecationProposalIfEligible(
  unitId: string,
  meta: DreamUnitMeta,
  newId: IdGenerator,
): DreamProposal | null {
  const score = valueScore(meta);
  if (score >= DEPRECATION_VALUE_THRESHOLD) {
    return null;
  }
  if (!meta.superseded && !meta.contested && meta.verified) {
    return null;
  }
  return {
    id: newId.next(),
    op: 'DEPRECATE',
    riskClass: 'C',
    units: [unitId],
    evidence: ['low value with superseded, contested or unverified status'],
    confidence: 0.6,
  };
}

function reviewSeconds(proposal: DreamProposal): number {
  return REVIEW_SECONDS_BY_CLASS[proposal.riskClass];
}

/** Keeps the highest-value proposals that fit the morning review cap. */
export function capForMorningReview(
  proposals: readonly ScoredDreamProposal[],
  capMinutes: number = DEFAULT_REVIEW_CAP_MINUTES,
): MorningReviewCapResult {
  const capSeconds = capMinutes * 60;
  const sorted = [...proposals].sort(
    (left, right) =>
      right.reviewValue - left.reviewValue || left.proposal.id.localeCompare(right.proposal.id),
  );
  const included: ScoredDreamProposal[] = [];
  let usedSeconds = 0;
  for (const entry of sorted) {
    const seconds = reviewSeconds(entry.proposal);
    if (usedSeconds + seconds > capSeconds) {
      continue;
    }
    usedSeconds += seconds;
    included.push(entry);
  }
  return {
    included,
    deferred: sorted.length - included.length,
  };
}

function reportPhasesFromState(state: DreamRunState): DreamRunReport['phases'] {
  return { ...state.phaseStatuses };
}

/** Builds the overnight report payload grouped by risk class. */
export function buildDreamReport(
  state: DreamRunState,
  proposals: readonly DreamProposal[],
  mode: ToggleMode,
  deferredCount = 0,
): DreamReportBundle {
  const shadow = mode === 'shadow' || state.shadow;
  const sorted = [...proposals].sort((left, right) => {
    const classOrder = left.riskClass.localeCompare(right.riskClass);
    if (classOrder !== 0) {
      return classOrder;
    }
    return left.id.localeCompare(right.id);
  });
  const report: DreamRunReport = {
    dreamRun: state.id,
    watermark: state.watermark,
    budget: state.budget,
    spent: state.spent,
    phases: reportPhasesFromState(state),
    proposals: sorted,
    deferred: deferredCount,
  };
  return {
    report,
    shadow,
    proposalsHiddenFromInbox: shadow,
    errorCode: state.reportErrorCode,
  };
}

function isClassAEligible(
  candidate: ClassifiedDreamProposal,
  toggles: DreamToggleSnapshot,
): boolean {
  const { proposal } = candidate;
  if (proposal.riskClass !== 'A') {
    return false;
  }
  if (!CLASS_A_OPS.has(proposal.op)) {
    return false;
  }
  if (hasContent(proposal.diff)) {
    return false;
  }
  if (toggles.dreamEnabled !== 'on' || toggles.dreamAutoApplyClassA !== 'on') {
    return false;
  }
  if (candidate.touchesBagMetadata && toggles.bagsAutoApplyMetadata !== 'on') {
    return false;
  }
  return true;
}

/** Selects Class A proposals that may auto-apply under toggles; never mutates canonical content here. */
export function selectAutoApply(
  candidates: readonly ClassifiedDreamProposal[],
  toggles: DreamToggleSnapshot,
): AutoApplySelection {
  const applied: DreamProposal[] = [];
  const reversals: AutoApplyReversal[] = [];
  for (const candidate of candidates) {
    if (!isClassAEligible(candidate, toggles)) {
      continue;
    }
    const { proposal } = candidate;
    applied.push(proposal);
    reversals.push({
      proposalId: proposal.id,
      summary: `reverse auto-applied ${proposal.op} on ${proposal.units.join(',')}`,
    });
  }
  return { proposals: applied, reversals };
}

/** Ensures phases never run out of order when advancing programmatically. */
export function assertPhaseOrder(
  state: DreamRunState,
  targetPhase: DreamPhase,
): Result<void, AppError> {
  const active = nextPhase(state);
  if (active === null) {
    return err(appError('precondition_failed', 'dream run has no active phase'));
  }
  if (phaseIndex(targetPhase) < phaseIndex(active)) {
    return err(appError('conflict', 'dream phases cannot run out of order'));
  }
  for (const phase of DREAM_PHASES) {
    if (phase === targetPhase) {
      break;
    }
    const status = state.phaseStatuses[phase];
    if (!TERMINAL_PHASE_STATUSES.has(status)) {
      return err(appError('conflict', `phase ${phase} must finish before ${targetPhase}`));
    }
  }
  return ok(undefined);
}
