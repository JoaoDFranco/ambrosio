// SPDX-License-Identifier: Apache-2.0
// Spec-first EGM workflow: bootstrap, brainstorm, draft, five-stage stateless review, resolve and drift.

import { appError, assertNever, err, invariant, ok, type Result } from '@ambrosio/kernel';

export const EGM_PHASES = [
  'bootstrap',
  'brainstorm',
  'draft',
  'review',
  'resolve',
  'implementing',
  'drift_report',
  'closed',
] as const;
export type EgmPhase = (typeof EGM_PHASES)[number];

export const EGM_REVIEW_STAGES = [
  'initial_zoom_out',
  'blind_paraphrase',
  'adversarial_critic',
  'intermediate_zoom_out',
  'implementation_readiness',
] as const;
export type EgmReviewStage = (typeof EGM_REVIEW_STAGES)[number];

export const EGM_SEVERITIES = ['low', 'medium', 'high', 'critical'] as const;
export type EgmSeverity = (typeof EGM_SEVERITIES)[number];

export const EGM_DECISION_OUTCOMES = ['accepted', 'rejected', 'amended'] as const;
export type EgmDecisionOutcome = (typeof EGM_DECISION_OUTCOMES)[number];

export interface EgmFinding {
  readonly id: string;
  readonly clauseId: string;
  readonly kind: string;
  readonly text: string;
  readonly severity: EgmSeverity;
}

export interface EgmDecision {
  readonly findingId: string;
  readonly outcome: EgmDecisionOutcome;
  readonly note?: string;
}

export interface EgmState {
  readonly workflowId: string;
  readonly phase: EgmPhase;
  readonly specSha256?: string;
  readonly lockedSpecSha256?: string;
  readonly completedReviewStages: readonly EgmReviewStage[];
  readonly findings: readonly EgmFinding[];
  readonly elephantFamily?: string;
  readonly elephantFamilyKind?: 'frontier_cloud' | 'open_weight';
  readonly goldfishFamily?: string;
}

export interface SpecClause {
  readonly clauseId: string;
  readonly expectedSymbols: readonly string[];
}

export const AST_SYMBOL_KINDS = ['function', 'class', 'type', 'constant', 'endpoint'] as const;
export type AstSymbolKind = (typeof AST_SYMBOL_KINDS)[number];

export interface AstSymbol {
  readonly name: string;
  readonly kind: AstSymbolKind;
  readonly exported: boolean;
  readonly path?: string;
}

export type EgmDriftEntry =
  | {
      readonly kind: 'unimplemented';
      readonly clauseId: string;
      readonly missingSymbols: readonly string[];
    }
  | {
      readonly kind: 'undocumented_scope';
      readonly symbol: string;
      readonly symbolKind: AstSymbolKind;
      readonly path?: string;
    };

export interface EgmDriftReport {
  readonly entries: readonly EgmDriftEntry[];
}

export type EgmEvent =
  | { readonly kind: 'bootstrap_completed'; readonly shadowFiles: number }
  | { readonly kind: 'brainstorm_completed' }
  | {
      readonly kind: 'draft_submitted';
      readonly specSha256: string;
      readonly touchedSourceFiles: readonly string[];
      readonly ste100Violations: number;
      readonly elephantFamily: string;
      readonly elephantFamilyKind: 'frontier_cloud' | 'open_weight';
    }
  | {
      readonly kind: 'review_stage_completed';
      readonly stage: EgmReviewStage;
      readonly goldfishFamily: string;
      readonly findings: readonly EgmFinding[];
      readonly allowSameFamily?: boolean;
    }
  | {
      readonly kind: 'resolve_completed';
      readonly decisions: readonly EgmDecision[];
      readonly approvedSpecSha256: string;
    }
  | { readonly kind: 'implementation_finished' }
  | { readonly kind: 'drift_reported'; readonly report: EgmDriftReport };

/** Everything a Goldfish reviewer may see: the spec and the target files, never any history. */
export interface GoldfishInput {
  readonly specMarkdown: string;
  readonly specSha256: string;
  readonly targetFiles: readonly { readonly path: string; readonly content: string }[];
}

export interface EgmDecisionCard {
  readonly clauseId: string;
  readonly kind: string;
  readonly severity: EgmSeverity;
  readonly findingIds: readonly string[];
  /** One-line headline. */
  readonly L0: string;
  /** Merged summary. */
  readonly L1: string;
  /** Every source finding that was merged into the card. */
  readonly L2: readonly EgmFinding[];
}

/** Creates the initial state of a workflow. */
export function createEgmState(workflowId: string): EgmState {
  return { workflowId, phase: 'bootstrap', completedReviewStages: [], findings: [] };
}

function invalidTransition(state: EgmState, event: EgmEvent): Result<never> {
  return err(
    appError('conflict', `Event ${event.kind} is not allowed in phase ${state.phase}.`, {
      reason: 'egm_transition_invalid',
      phase: state.phase,
      event: event.kind,
    }),
  );
}

/** Applies one event to the workflow state; any invalid pair is rejected and state stays unchanged. */
export function transitionEgm(state: EgmState, event: EgmEvent): Result<EgmState> {
  switch (event.kind) {
    case 'bootstrap_completed':
      if (state.phase !== 'bootstrap') return invalidTransition(state, event);
      if (!Number.isInteger(event.shadowFiles) || event.shadowFiles < 0) {
        return err(
          appError('validation_failed', 'shadowFiles must be a non-negative integer.', {
            reason: 'invalid_shadow_file_count',
          }),
        );
      }
      return ok({ ...state, phase: 'brainstorm' });
    case 'brainstorm_completed':
      if (state.phase !== 'brainstorm') return invalidTransition(state, event);
      return ok({ ...state, phase: 'draft' });
    case 'draft_submitted':
      return submitDraft(state, event);
    case 'review_stage_completed':
      return completeReviewStage(state, event);
    case 'resolve_completed':
      return completeResolve(state, event);
    case 'implementation_finished':
      if (state.phase !== 'implementing') return invalidTransition(state, event);
      return ok({ ...state, phase: 'drift_report' });
    case 'drift_reported':
      if (state.phase !== 'drift_report') return invalidTransition(state, event);
      return ok({ ...state, phase: 'closed' });
    default:
      return assertNever(event);
  }
}

function submitDraft(
  state: EgmState,
  event: Extract<EgmEvent, { kind: 'draft_submitted' }>,
): Result<EgmState> {
  if (state.phase !== 'draft') return invalidTransition(state, event);
  if (event.touchedSourceFiles.length > 0) {
    return err(
      appError('forbidden', 'The drafting model may only write the spec, never source files.', {
        reason: 'elephant_wrote_code',
        files: [...event.touchedSourceFiles],
      }),
    );
  }
  if (event.ste100Violations > 0) {
    return err(
      appError('validation_failed', 'The draft violates the terse-output contract.', {
        reason: 'ste100_violations',
        count: event.ste100Violations,
      }),
    );
  }
  return ok({
    ...state,
    phase: 'review',
    specSha256: event.specSha256,
    elephantFamily: event.elephantFamily,
    elephantFamilyKind: event.elephantFamilyKind,
    completedReviewStages: [],
    findings: [],
  });
}

function completeReviewStage(
  state: EgmState,
  event: Extract<EgmEvent, { kind: 'review_stage_completed' }>,
): Result<EgmState> {
  if (state.phase !== 'review') return invalidTransition(state, event);
  const expected = EGM_REVIEW_STAGES[state.completedReviewStages.length];
  if (expected === undefined || event.stage !== expected) {
    return err(
      appError(
        'conflict',
        `Review stage ${event.stage} is out of order; expected ${expected ?? 'none'}.`,
        {
          reason: 'egm_review_stage_out_of_order',
          stage: event.stage,
          ...(expected !== undefined ? { expected } : {}),
        },
      ),
    );
  }
  if (
    event.allowSameFamily !== true &&
    state.elephantFamily !== undefined &&
    event.goldfishFamily === state.elephantFamily
  ) {
    return err(
      appError(
        'invariant_violated',
        'The reviewer must come from a different model family than the author.',
        {
          reason: 'same_family_critic',
          family: event.goldfishFamily,
        },
      ),
    );
  }
  const completedReviewStages = [...state.completedReviewStages, event.stage];
  const complete = completedReviewStages.length === EGM_REVIEW_STAGES.length;
  return ok({
    ...state,
    phase: complete ? 'resolve' : 'review',
    completedReviewStages,
    goldfishFamily: event.goldfishFamily,
    findings: [...state.findings, ...event.findings],
  });
}

function completeResolve(
  state: EgmState,
  event: Extract<EgmEvent, { kind: 'resolve_completed' }>,
): Result<EgmState> {
  if (state.phase !== 'resolve') return invalidTransition(state, event);
  if (state.specSha256 === undefined || event.approvedSpecSha256 !== state.specSha256) {
    return err(
      appError('stale', 'The approved spec hash differs from the reviewed spec.', {
        reason: 'spec_sha_mismatch',
      }),
    );
  }
  const decided = new Set(event.decisions.map((decision) => decision.findingId));
  const known = new Set(state.findings.map((finding) => finding.id));
  const unknown = [...decided].filter((id) => !known.has(id)).sort();
  if (unknown.length > 0) {
    return err(
      appError('validation_failed', 'Decisions name findings that do not exist.', {
        reason: 'unknown_finding_decision',
        findingIds: unknown,
      }),
    );
  }
  const undecided = [...known].filter((id) => !decided.has(id)).sort();
  if (undecided.length > 0) {
    return err(
      appError('precondition_failed', 'Every finding needs a decision before the spec is locked.', {
        reason: 'undecided_findings',
        findingIds: undecided,
      }),
    );
  }
  return ok({ ...state, phase: 'implementing', lockedSpecSha256: state.specSha256 });
}

/** Builds the reviewer input from the spec and target files only. */
export function buildGoldfishInput(
  spec: { readonly markdown: string; readonly sha256: string },
  targetFiles: readonly { readonly path: string; readonly content: string }[],
): GoldfishInput {
  return {
    specMarkdown: spec.markdown,
    specSha256: spec.sha256,
    targetFiles: targetFiles.map((file) => ({ path: file.path, content: file.content })),
  };
}

function normaliseText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function severityRank(severity: EgmSeverity): number {
  return EGM_SEVERITIES.indexOf(severity);
}

function compareText(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** Merges duplicate findings into layered decision cards ordered by severity then clause. */
export function dedupeGoldfishFindings(
  findings: readonly EgmFinding[],
): readonly EgmDecisionCard[] {
  const groups = new Map<string, { key: string; members: EgmFinding[] }>();
  for (const finding of findings) {
    const normalised = normaliseText(finding.text);
    const key = JSON.stringify([
      normaliseText(finding.clauseId),
      normaliseText(finding.kind),
      normalised,
    ]);
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, { key, members: [finding] });
    } else {
      group.members.push(finding);
    }
  }
  const cards = [...groups.values()].map(({ key, members }) => {
    const sorted = [...members].sort((a, b) => compareText(a.id, b.id));
    const first = sorted[0];
    invariant(first !== undefined, 'finding group cannot be empty');
    let severity = first.severity;
    for (const member of sorted) {
      if (severityRank(member.severity) > severityRank(severity)) severity = member.severity;
    }
    const card: EgmDecisionCard = {
      clauseId: first.clauseId,
      kind: first.kind,
      severity,
      findingIds: sorted.map((member) => member.id),
      L0: `${first.clauseId}: ${first.kind} (${severity})`,
      L1: `${first.text} Reported ${sorted.length} time${sorted.length === 1 ? '' : 's'}.`,
      L2: sorted,
    };
    return { key, card };
  });
  cards.sort(
    (a, b) =>
      severityRank(b.card.severity) - severityRank(a.card.severity) ||
      compareText(a.card.clauseId, b.card.clauseId) ||
      compareText(a.key, b.key),
  );
  return cards.map((entry) => entry.card);
}

/** Compares locked spec clauses with implemented symbols; extraction of symbols is adapter work. */
export function computeSpecDrift(input: {
  readonly lockedClauses: readonly SpecClause[];
  readonly implementedSymbols: readonly AstSymbol[];
}): EgmDriftReport {
  const implementedNames = new Set(input.implementedSymbols.map((symbol) => symbol.name));
  const referenced = new Set<string>();
  const entries: EgmDriftEntry[] = [];

  for (const clause of input.lockedClauses) {
    for (const name of clause.expectedSymbols) referenced.add(name);
    if (
      clause.expectedSymbols.length > 0 &&
      clause.expectedSymbols.every((name) => !implementedNames.has(name))
    ) {
      entries.push({
        kind: 'unimplemented',
        clauseId: clause.clauseId,
        missingSymbols: [...clause.expectedSymbols].sort(compareText),
      });
    }
  }

  const seen = new Set<string>();
  for (const symbol of input.implementedSymbols) {
    const publicScope = symbol.exported || symbol.kind === 'endpoint';
    if (!publicScope || referenced.has(symbol.name) || seen.has(symbol.name)) continue;
    seen.add(symbol.name);
    entries.push({
      kind: 'undocumented_scope',
      symbol: symbol.name,
      symbolKind: symbol.kind,
      ...(symbol.path !== undefined ? { path: symbol.path } : {}),
    });
  }

  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'unimplemented' ? -1 : 1;
    const left = a.kind === 'unimplemented' ? a.clauseId : a.symbol;
    const right = b.kind === 'unimplemented' ? b.clauseId : b.symbol;
    return compareText(left, right);
  });
  return { entries };
}
