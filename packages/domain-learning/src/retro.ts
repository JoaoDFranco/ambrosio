// SPDX-License-Identifier: Apache-2.0
// Retrospectives: validation, plan deviations, intake learning signals and proposal routing.

import { appError, err, ok, type AppError, type Iso8601, type Result } from '@ambrosio/kernel';
import {
  PROPOSAL_KINDS,
  type OrchestrationPlan,
  type PlanStep,
  type ProposalKind,
} from '@ambrosio/schemas';

/** Must equal the stored status check. */
export const RETRO_STATUSES = ['draft', 'in_review', 'decided'] as const;
export type RetroStatus = (typeof RETRO_STATUSES)[number];

export const RETRO_SUMMARY_MAX_LINES = 5 as const;

const RETRO_STATUS_SET: ReadonlySet<string> = new Set(RETRO_STATUSES);

const UNIT_REF_PATTERN = /^[a-z0-9][a-z0-9._-]*@r[1-9][0-9]*$/;

const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

/** Namespaced unit refs (for example core/analytics/foo@r2) appear in manifests but not in retrospective citations. */
export const NAMESPACED_UNIT_REF_PATTERN = /^[a-z0-9][a-z0-9._/-]*@r[1-9][0-9]*$/;

export type Deviation = {
  readonly kind: string;
  readonly stepId: string;
  readonly reason: string;
  readonly fields?: readonly string[];
};

export type HumanReflection = {
  readonly id: string;
  readonly text: string;
  readonly at: Iso8601;
  readonly origin: 'human';
};

export type FollowUpDraft = {
  readonly id: string;
  readonly title: string;
  readonly reason: string;
};

/**
 * Retrospective aggregate. Table columns: summary, deviations, gaps, proposal ids, study item ids,
 * status. The gaps jsonb envelope stores gaps, knowledgeUsed, knowledgeMissing, followUpDrafts and
 * humanReflections.
 */
export type Retrospective = {
  readonly id: string;
  readonly workItemId: string;
  readonly summary: string;
  readonly deviations: readonly Deviation[];
  readonly knowledgeUsed: readonly string[];
  readonly knowledgeMissing: readonly string[];
  readonly gaps: readonly string[];
  readonly proposalIds: readonly string[];
  readonly studyItemIds: readonly string[];
  readonly followUpDrafts: readonly FollowUpDraft[];
  readonly humanReflections: readonly HumanReflection[];
  readonly status: RetroStatus;
};

export function shouldStartRetrospective(state: string): boolean {
  return state === 'done' || state === 'abandoned';
}

function nonEmptySummaryLines(summary: string): readonly string[] {
  return summary.split('\n').filter((line) => line.trim().length > 0);
}

function isStoredUnitRef(ref: string): boolean {
  return UNIT_REF_PATTERN.test(ref);
}

/** Validates retrospective content before persistence. */
export function validateRetrospective(
  retrospective: Retrospective,
): Result<Retrospective, AppError> {
  const issues: string[] = [];
  const lines = nonEmptySummaryLines(retrospective.summary);
  if (lines.length > RETRO_SUMMARY_MAX_LINES) {
    issues.push('summary exceeds five non-empty lines');
  }
  for (const ref of retrospective.knowledgeUsed) {
    if (!isStoredUnitRef(ref)) {
      issues.push(`knowledgeUsed entry is not a unit reference: ${ref}`);
    }
  }
  for (const deviation of retrospective.deviations) {
    if (deviation.reason.trim().length === 0) {
      issues.push(`deviation ${deviation.stepId} has no reason`);
    }
  }
  if (!RETRO_STATUS_SET.has(retrospective.status)) {
    issues.push(`unknown retrospective status: ${retrospective.status}`);
  }
  if (issues.length > 0) {
    return err(
      appError('validation_failed', 'retrospective validation failed', { issues: [...issues] }),
    );
  }
  return ok(retrospective);
}

export type PlanDeviationKind = 'added' | 'removed' | 'changed' | 'amended';

export type PlanDeviationField = 'blueprint' | 'modelClass' | 'repo';

export type PlanDeviation = {
  readonly kind: PlanDeviationKind;
  readonly stepId: string;
  readonly fields?: readonly PlanDeviationField[];
  readonly reason: string;
};

export type PlanAmendment = {
  readonly stepId: string;
  readonly reason: string;
};

export type ExecutedStep = PlanStep & {
  readonly deviationReason?: string;
};

function changedFields(approved: PlanStep, executed: PlanStep): readonly PlanDeviationField[] {
  const fields: PlanDeviationField[] = [];
  if (approved.blueprint !== executed.blueprint) {
    fields.push('blueprint');
  }
  if (approved.modelClass !== executed.modelClass) {
    fields.push('modelClass');
  }
  const approvedRepo = approved.repo ?? '';
  const executedRepo = executed.repo ?? '';
  if (approvedRepo !== executedRepo) {
    fields.push('repo');
  }
  return fields;
}

function resolveReason(
  stepId: string,
  executedById: ReadonlyMap<string, ExecutedStep>,
  amendmentByStep: ReadonlyMap<string, PlanAmendment>,
): string {
  const amendment = amendmentByStep.get(stepId);
  if (amendment !== undefined) {
    return amendment.reason;
  }
  const executed = executedById.get(stepId);
  if (executed?.deviationReason !== undefined) {
    return executed.deviationReason;
  }
  return '';
}

function indexSteps(steps: readonly PlanStep[]): ReadonlyMap<string, PlanStep> {
  const map = new Map<string, PlanStep>();
  for (const step of steps) {
    map.set(step.id, step);
  }
  return map;
}

/** Compares the approved orchestration plan to what ran and records amendments. */
export function computePlanDeviations(
  approvedPlan: Pick<OrchestrationPlan, 'steps'>,
  executedSteps: readonly ExecutedStep[],
  amendments: readonly PlanAmendment[],
): Result<readonly PlanDeviation[], AppError> {
  const approvedById = indexSteps(approvedPlan.steps);
  const executedById = indexSteps(executedSteps);
  const amendmentByStep = new Map<string, PlanAmendment>();
  for (const amendment of amendments) {
    amendmentByStep.set(amendment.stepId, amendment);
  }

  const stepIds = new Set<string>();
  for (const id of approvedById.keys()) {
    stepIds.add(id);
  }
  for (const id of executedById.keys()) {
    stepIds.add(id);
  }
  for (const amendment of amendments) {
    stepIds.add(amendment.stepId);
  }

  const sortedIds = [...stepIds].sort((left, right) => left.localeCompare(right));
  const deviations: PlanDeviation[] = [];

  for (const stepId of sortedIds) {
    const approved = approvedById.get(stepId);
    const executed = executedById.get(stepId);
    const reason = resolveReason(stepId, executedById, amendmentByStep);

    if (approved === undefined && executed !== undefined) {
      deviations.push({ kind: 'added', stepId, reason });
    }
    if (approved !== undefined && executed === undefined) {
      deviations.push({ kind: 'removed', stepId, reason });
    }
    if (approved !== undefined && executed !== undefined) {
      const fields = changedFields(approved, executed);
      if (fields.length > 0) {
        deviations.push({ kind: 'changed', stepId, fields, reason });
      }
    }
    if (amendmentByStep.has(stepId)) {
      deviations.push({ kind: 'amended', stepId, reason });
    }
  }

  for (const deviation of deviations) {
    if (deviation.reason.trim().length === 0) {
      return err(
        appError('validation_failed', `deviation ${deviation.stepId} has no reason`, {
          stepId: deviation.stepId,
        }),
      );
    }
  }

  return ok(deviations);
}

export const RETRO_PROPOSAL_KINDS = [...PROPOSAL_KINDS, 'bag_reference'] as const;
export type RetroProposalKind = (typeof RETRO_PROPOSAL_KINDS)[number];

export type RetroProposalRoute = 'proposal_table' | 'bag_service';

export type BagReferenceIntent = {
  readonly kind: 'bag_reference';
  readonly bag: string;
  readonly statement: string;
};

export type VersionedDeltaIntent = {
  readonly kind: 'skill_delta' | 'rubric_delta';
  readonly target: string;
  readonly currentVersion: string;
  readonly proposedVersion: string;
};

export type StandardRetroProposalIntent = {
  readonly kind: Exclude<ProposalKind, 'skill_delta' | 'rubric_delta'>;
  readonly target: string;
  readonly rationale: string;
};

export type RetroProposalIntent =
  BagReferenceIntent | VersionedDeltaIntent | StandardRetroProposalIntent;

/** Compares two semver strings; release outranks pre-release when cores match. */
function compareSemVer(left: string, right: string): number {
  const leftCore = left.split('-')[0]?.split('+')[0] ?? left;
  const rightCore = right.split('-')[0]?.split('+')[0] ?? right;
  const leftParts = leftCore.split('.').map((part) => Number.parseInt(part, 10));
  const rightParts = rightCore.split('.').map((part) => Number.parseInt(part, 10));
  for (let index = 0; index < 3; index += 1) {
    const leftValue = leftParts[index] ?? 0;
    const rightValue = rightParts[index] ?? 0;
    if (leftValue !== rightValue) {
      return leftValue - rightValue;
    }
  }
  const leftPre = left.includes('-') ? (left.split('-')[1]?.split('+')[0] ?? '') : null;
  const rightPre = right.includes('-') ? (right.split('-')[1]?.split('+')[0] ?? '') : null;
  if (leftPre === null && rightPre === null) {
    return 0;
  }
  if (leftPre === null && rightPre !== null) {
    return 1;
  }
  if (leftPre !== null && rightPre === null) {
    return -1;
  }
  const leftIds = (leftPre ?? '').split('.');
  const rightIds = (rightPre ?? '').split('.');
  const length = Math.max(leftIds.length, rightIds.length);
  for (let index = 0; index < length; index += 1) {
    const leftId = leftIds[index];
    const rightId = rightIds[index];
    if (leftId === undefined && rightId !== undefined) {
      return -1;
    }
    if (leftId !== undefined && rightId === undefined) {
      return 1;
    }
    if (leftId === undefined || rightId === undefined) {
      continue;
    }
    const leftNumeric = /^\d+$/.test(leftId) ? Number.parseInt(leftId, 10) : null;
    const rightNumeric = /^\d+$/.test(rightId) ? Number.parseInt(rightId, 10) : null;
    if (leftNumeric !== null && rightNumeric !== null) {
      if (leftNumeric !== rightNumeric) {
        return leftNumeric - rightNumeric;
      }
      continue;
    }
    if (leftNumeric !== null) {
      return -1;
    }
    if (rightNumeric !== null) {
      return 1;
    }
    const lexical = leftId.localeCompare(rightId);
    if (lexical !== 0) {
      return lexical;
    }
  }
  return 0;
}

function isSemVer(version: string): boolean {
  return SEMVER_PATTERN.test(version);
}

/** Routes a retrospective proposal intent to the proposal table or bag service. */
export function validateRetroProposal(
  intent: RetroProposalIntent,
): Result<{ readonly route: RetroProposalRoute }, AppError> {
  switch (intent.kind) {
    case 'bag_reference':
      if (intent.bag.trim().length === 0 || intent.statement.trim().length === 0) {
        return err(appError('validation_failed', 'bag reference requires bag and statement'));
      }
      return ok({ route: 'bag_service' });
    case 'skill_delta':
    case 'rubric_delta': {
      if (!isSemVer(intent.currentVersion) || !isSemVer(intent.proposedVersion)) {
        return err(appError('validation_failed', 'versioned delta requires valid semver versions'));
      }
      if (compareSemVer(intent.proposedVersion, intent.currentVersion) <= 0) {
        return err(
          appError('validation_failed', 'proposed version must be strictly newer than current'),
        );
      }
      return ok({ route: 'proposal_table' });
    }
    case 'ku_create':
    case 'ku_update':
    case 'ku_merge':
    case 'ku_deprecate':
    case 'relation':
    case 'flavour_delta':
    case 'blueprint_delta':
    case 'eval_case':
    case 'doc_correction':
      if (intent.target.trim().length === 0 || intent.rationale.trim().length === 0) {
        return err(appError('validation_failed', 'proposal requires target and rationale'));
      }
      return ok({ route: 'proposal_table' });
    default: {
      const _exhaustive: never = intent;
      return _exhaustive;
    }
  }
}

export type IntakeAnswer = {
  readonly id: string;
  readonly content: string;
};

export type ReadableSource = {
  readonly id: string;
  readonly content: string;
  readonly hint: IntakeMissHint;
};

export type IntakeMissHint = 'source' | 'search' | 'skill';

export type IntakeMiss = {
  readonly answerId: string;
  readonly sourceId: string;
  readonly hint: IntakeMissHint;
};

function normalizeForContainment(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

/** Finds intake answers whose text already appeared in a readable source. */
export function detectIntakeMisses(
  answers: readonly IntakeAnswer[],
  readableSources: readonly ReadableSource[],
): readonly IntakeMiss[] {
  const normalizedSources = readableSources.map((source) => ({
    id: source.id,
    hint: source.hint,
    normalized: normalizeForContainment(source.content),
  }));
  const misses: IntakeMiss[] = [];
  for (const answer of answers) {
    const normalizedAnswer = normalizeForContainment(answer.content);
    if (normalizedAnswer.length === 0) {
      continue;
    }
    for (const source of normalizedSources) {
      if (source.normalized.includes(normalizedAnswer)) {
        misses.push({
          answerId: answer.id,
          sourceId: source.id,
          hint: source.hint,
        });
        break;
      }
    }
  }
  misses.sort((left, right) => left.answerId.localeCompare(right.answerId));
  return misses;
}

export const PLAN_EDIT_REPEAT_THRESHOLD = 3 as const;

export type PlanEditDiff = {
  readonly planId: string;
  readonly workKind: string;
  readonly action: string;
  readonly role: string;
};

export type BagReferenceCandidate = {
  readonly kind: 'bag_reference';
  readonly route: 'bag_service';
  readonly bag: 'orchestrator';
  readonly statement: string;
};

function planEditStatement(workKind: string, action: string, role: string): string {
  return `${workKind} tickets: ${action} ${role} step`;
}

/** Surfaces orchestrator bag-reference candidates when the same edit repeats across plans. */
export function planEditSignals(
  planDiffs: readonly PlanEditDiff[],
  workKind: string,
): readonly BagReferenceCandidate[] {
  const counts = new Map<string, Set<string>>();
  for (const diff of planDiffs) {
    if (diff.workKind !== workKind) {
      continue;
    }
    const key = `${diff.action}\0${diff.role}`;
    let plans = counts.get(key);
    if (plans === undefined) {
      plans = new Set<string>();
      counts.set(key, plans);
    }
    plans.add(diff.planId);
  }
  const candidates: BagReferenceCandidate[] = [];
  const sortedKeys = [...counts.keys()].sort((left, right) => left.localeCompare(right));
  for (const key of sortedKeys) {
    const plans = counts.get(key);
    if (plans === undefined || plans.size < PLAN_EDIT_REPEAT_THRESHOLD) {
      continue;
    }
    const [action, role] = key.split('\0');
    if (action === undefined || role === undefined) {
      continue;
    }
    candidates.push({
      kind: 'bag_reference',
      route: 'bag_service',
      bag: 'orchestrator',
      statement: planEditStatement(workKind, action, role),
    });
  }
  return candidates;
}

export type HumanReflectionInput = {
  readonly id: string;
  readonly text: string;
  readonly at: Iso8601;
};

/** Appends a human reflection without altering machine-generated fields. */
export function addHumanReflection(
  retrospective: Retrospective,
  input: HumanReflectionInput,
): Result<Retrospective, AppError> {
  if (input.text.trim().length === 0) {
    return err(appError('validation_failed', 'reflection text must not be blank'));
  }
  const reflection: HumanReflection = {
    id: input.id,
    text: input.text,
    at: input.at,
    origin: 'human',
  };
  return ok({
    ...retrospective,
    humanReflections: [...retrospective.humanReflections, reflection],
  });
}
