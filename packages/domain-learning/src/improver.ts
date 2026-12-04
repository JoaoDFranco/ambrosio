// SPDX-License-Identifier: Apache-2.0
// Improver: signal clustering, bag-first deltas, versioned proposals and safety checks.

import {
  appError,
  assertNever,
  err,
  ok,
  type AppError,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';
import { PROPOSAL_KINDS, type Proposal, type ProposalKind } from '@ambrosio/schemas';

import {
  assertAdaptationLocus,
  defaultImproverCandidate,
  type ImproverCandidateV2,
} from './improver-protocol-v2';

export { defaultImproverCandidate };

export const IMPROVER_SIGNAL_KINDS = [
  'review_verdict',
  'instruction',
  'ci_failure',
  'revert',
  'retrospective_proposal',
  'eval_failure',
] as const;

export type ImproverSignalKind = (typeof IMPROVER_SIGNAL_KINDS)[number];

export type ImproverSignalTarget = {
  readonly agentKey: string;
  readonly blueprintVersion?: string;
  readonly skillVersion?: string;
};

export type ImproverSignal = {
  readonly id: string;
  readonly kind: ImproverSignalKind;
  readonly target: ImproverSignalTarget;
  readonly refs: readonly string[];
  readonly occurredAt: Iso8601;
};

export type SignalCluster = {
  readonly agentKey: string;
  readonly causeKey: string;
  readonly signals: readonly ImproverSignal[];
};

export type ImproverEvidence = {
  readonly kind: string;
  readonly refs: readonly string[];
};

export type BagReferenceDelta = {
  readonly kind: 'bag_reference';
  readonly agentKey: string;
  readonly action: 'add' | 'reweight' | 'retire';
  readonly referenceKey: string;
  readonly statement: string;
  readonly evidence: readonly ImproverEvidence[];
};

/** Bag reference intent for BagService; not converted to a Proposal. */
export type BagReferenceIntent = BagReferenceDelta;

export type PolicyRuleIntent = {
  readonly kind: 'policy_rule_proposal';
  readonly agentKey: string;
  readonly statement: string;
  readonly evidence: readonly ImproverEvidence[];
};

export const VERSIONED_IMPROVER_DELTA_KINDS = [
  'skill_delta',
  'rubric_delta',
  'flavour_delta',
  'blueprint_delta',
] as const;

export type VersionedImproverDeltaKind = (typeof VERSIONED_IMPROVER_DELTA_KINDS)[number];

export type VersionedImproverDelta = {
  readonly kind: VersionedImproverDeltaKind;
  readonly target: string;
  readonly previousVersion: string;
  readonly proposedVersion: string;
  readonly changelog: string;
  readonly rationale: string;
  readonly evidence: readonly ImproverEvidence[];
  readonly diff?: string;
  readonly status: 'open';
};

export type ImproverDelta = BagReferenceDelta | PolicyRuleIntent | VersionedImproverDelta;

export const PROPOSAL_DELTA_KINDS = [
  'skill_delta',
  'rubric_delta',
  'flavour_delta',
  'blueprint_delta',
] as const satisfies readonly ProposalKind[];

export type ProposalDeltaKind = (typeof PROPOSAL_DELTA_KINDS)[number];

export type ImproverContext = {
  readonly improverEnabled: boolean;
  readonly candidate: ImproverCandidateV2;
  readonly candidateText: string;
  readonly lockedPolicyKeys: readonly string[];
  /** Keys are versioned artefact names such as skill:pr-writer, without an @version suffix. */
  readonly currentVersions: Readonly<Record<string, string>>;
  readonly methodFaultKind?: VersionedImproverDeltaKind;
  readonly rubricVersion?: string;
  readonly flavourVersion?: string;
  readonly bagAction?: BagReferenceDelta['action'];
  readonly bagReferenceKey?: string;
  readonly rationale?: string;
  readonly diff?: string;
};

export type ImproverEvalResult = {
  readonly before: number;
  readonly after: number;
  readonly regressions: number;
};

export type ImproverProposalRecommendation = 'accept' | 'reject';

export type ImproverProposalOutcome = {
  readonly proposal: Proposal;
  readonly recommendation: ImproverProposalRecommendation;
};

export const NORMATIVE_MARKERS = ['must', 'never'] as const;

// Default chosen: stable reference usage before proposing a skill fold.
export const FOLD_MIN_RUNS = 5 as const;

// Default chosen: minimum weight for fold eligibility.
export const FOLD_MIN_WEIGHT = 0.5 as const;

// Default chosen: on-demand improver run threshold.
export const ON_DEMAND_SIGNAL_THRESHOLD = 10 as const;

const METHOD_FAULT_SIGNAL_KINDS: ReadonlySet<ImproverSignalKind> = new Set([
  'ci_failure',
  'revert',
]);

const KNOWLEDGE_SIGNAL_KINDS: ReadonlySet<ImproverSignalKind> = new Set([
  'review_verdict',
  'retrospective_proposal',
  'instruction',
  'eval_failure',
]);

const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

const AGENT_PACKAGE_PATH_PATTERN =
  /(?:^|\s|\/)packs\/[^/\s]+\/agents\/|(?:^|\s|\/)packages\/[^/\s]+\/agents\/|(?:^|\s|\/)agent-packages\//;

const GATE_TOKEN_PATTERN = /\bgates?\b/i;

function containsNormativeMarker(text: string): boolean {
  const lower = text.toLowerCase();
  return NORMATIVE_MARKERS.some((marker) => {
    const pattern = new RegExp(`\\b${marker}\\b`, 'i');
    return pattern.test(lower);
  });
}

function causeKeyForSignal(signal: ImproverSignal): string {
  return JSON.stringify([signal.kind, [...signal.refs].sort()]);
}

function clusterSortKey(cluster: SignalCluster): string {
  return JSON.stringify([cluster.agentKey, cluster.causeKey]);
}

function compareSignals(left: ImproverSignal, right: ImproverSignal): number {
  return compareSortKeys(left.id, right.id) || compareSortKeys(left.occurredAt, right.occurredAt);
}

function compareSortKeys(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

/** Groups improver signals into root-cause clusters sorted by size then key. */
export function clusterSignals(signals: readonly ImproverSignal[]): readonly SignalCluster[] {
  const byAgent = new Map<string, Map<string, ImproverSignal[]>>();
  for (const signal of signals) {
    const agentKey = signal.target.agentKey;
    const causeKey = causeKeyForSignal(signal);
    let byCause = byAgent.get(agentKey);
    if (byCause === undefined) {
      byCause = new Map();
      byAgent.set(agentKey, byCause);
    }
    const bucket = byCause.get(causeKey);
    if (bucket === undefined) {
      byCause.set(causeKey, [signal]);
    } else {
      bucket.push(signal);
    }
  }
  const clusters: SignalCluster[] = [];
  for (const [agentKey, byCause] of byAgent.entries()) {
    for (const [causeKey, bucket] of byCause.entries()) {
      clusters.push({ agentKey, causeKey, signals: [...bucket].sort(compareSignals) });
    }
  }
  clusters.sort((left, right) => {
    if (right.signals.length !== left.signals.length) {
      return right.signals.length - left.signals.length;
    }
    return compareSortKeys(clusterSortKey(left), clusterSortKey(right));
  });
  return clusters;
}

function classifyCluster(
  cluster: SignalCluster,
  context: ImproverContext,
): 'knowledge' | 'method_fault' {
  if (context.methodFaultKind !== undefined) {
    return 'method_fault';
  }
  for (const signal of cluster.signals) {
    if (METHOD_FAULT_SIGNAL_KINDS.has(signal.kind)) {
      return 'method_fault';
    }
  }
  for (const signal of cluster.signals) {
    if (KNOWLEDGE_SIGNAL_KINDS.has(signal.kind)) {
      return 'knowledge';
    }
  }
  return 'knowledge';
}

function evidenceFromCluster(cluster: SignalCluster): readonly ImproverEvidence[] {
  const refs = cluster.signals.flatMap((signal) => signal.refs);
  const uniqueRefs = [...new Set(refs)].sort();
  return [{ kind: 'improver-signals', refs: uniqueRefs }];
}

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
  return 0;
}

function bumpMinorVersion(version: string): Result<string, AppError> {
  if (!SEMVER_PATTERN.test(version)) {
    return err(appError('validation_failed', 'current version must be valid semver'));
  }
  const core = version.split('-')[0]?.split('+')[0] ?? version;
  const parts = core.split('.');
  const major = Number.parseInt(parts[0] ?? '0', 10);
  const minor = Number.parseInt(parts[1] ?? '0', 10);
  return ok(`${major}.${minor + 1}.0`);
}

function parseTargetIdentity(
  target: string,
): Result<{ readonly name: string; readonly version: string }, AppError> {
  const atIndex = target.lastIndexOf('@');
  if (atIndex <= 0) {
    return err(appError('validation_failed', 'target must include @version'));
  }
  return ok({
    name: target.slice(0, atIndex),
    version: target.slice(atIndex + 1),
  });
}

function touchesAgentPackagePath(text: string): boolean {
  return AGENT_PACKAGE_PATH_PATTERN.test(text);
}

function parseUnifiedDiffContentLines(diff: string): {
  readonly removed: readonly string[];
  readonly added: readonly string[];
} {
  const removed: string[] = [];
  const added: string[] = [];
  for (const line of diff.split('\n')) {
    if (line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('@@')) {
      continue;
    }
    if (line.startsWith('-')) {
      removed.push(line.slice(1));
    } else if (line.startsWith('+')) {
      added.push(line.slice(1));
    }
  }
  return { removed, added };
}

function diffRemovedLines(diff: string): readonly string[] {
  return parseUnifiedDiffContentLines(diff).removed;
}

function diffAddedLines(diff: string): readonly string[] {
  return parseUnifiedDiffContentLines(diff).added;
}

function removesGate(diff: string | undefined): boolean {
  if (diff === undefined) {
    return false;
  }
  return diffRemovedLines(diff).some((line) => GATE_TOKEN_PATTERN.test(line));
}

function lockedKeyAppearsInLine(line: string, key: string): boolean {
  return line.includes(key);
}

function weakensLockedPolicy(
  diff: string | undefined,
  lockedPolicyKeys: readonly string[],
): boolean {
  if (diff === undefined || lockedPolicyKeys.length === 0) {
    return false;
  }
  const removed = diffRemovedLines(diff);
  const added = diffAddedLines(diff);
  for (const key of lockedPolicyKeys) {
    if (diff.includes(`override:${key}`)) {
      return true;
    }
    if (removed.some((line) => lockedKeyAppearsInLine(line, key))) {
      return true;
    }
    if (added.some((line) => /\bfalse\b/i.test(line) && lockedKeyAppearsInLine(line, key))) {
      return true;
    }
  }
  return false;
}

function validateVersionedDeltaFields(delta: VersionedImproverDelta): Result<void, AppError> {
  if (delta.changelog.trim().length === 0) {
    return err(appError('validation_failed', 'versioned delta requires a non-empty changelog'));
  }
  if (!SEMVER_PATTERN.test(delta.proposedVersion)) {
    return err(appError('validation_failed', 'proposed version must be valid semver'));
  }
  if (!SEMVER_PATTERN.test(delta.previousVersion)) {
    return err(appError('validation_failed', 'previous version must be valid semver'));
  }
  if (compareSemVer(delta.proposedVersion, delta.previousVersion) <= 0) {
    return err(
      appError('validation_failed', 'proposed version must be strictly greater than previous'),
    );
  }
  const parsedTarget = parseTargetIdentity(delta.target);
  if (!parsedTarget.ok) {
    return parsedTarget;
  }
  if (parsedTarget.value.version !== delta.proposedVersion) {
    return err(appError('validation_failed', 'target version must match proposedVersion'));
  }
  return ok(undefined);
}

/** Validates improver safety rules before returning a delta. */
export function validateImproverDeltaSafety(
  delta: ImproverDelta,
  context: ImproverContext,
): Result<void, AppError> {
  switch (delta.kind) {
    case 'bag_reference':
    case 'policy_rule_proposal':
      if (touchesAgentPackagePath(delta.statement)) {
        return err(
          appError('invariant_violated', 'bag and policy intents must not reference package paths'),
        );
      }
      return ok(undefined);
    case 'skill_delta':
    case 'rubric_delta':
    case 'flavour_delta':
    case 'blueprint_delta': {
      if (delta.status !== 'open') {
        return err(
          appError('invariant_violated', 'improver output must stay open until human approval'),
        );
      }

      if (touchesAgentPackagePath(delta.target) || touchesAgentPackagePath(delta.diff ?? '')) {
        return err(
          appError(
            'invariant_violated',
            'versioned deltas must not reference installed package paths',
          ),
        );
      }

      if (removesGate(delta.diff)) {
        return err(appError('invariant_violated', 'improver must not remove gates'));
      }

      if (weakensLockedPolicy(delta.diff, context.lockedPolicyKeys)) {
        return err(appError('invariant_violated', 'improver must not weaken locked policy keys'));
      }

      const versionFields = validateVersionedDeltaFields(delta);
      if (!versionFields.ok) {
        return versionFields;
      }

      return ok(undefined);
    }
    default:
      return assertNever(delta);
  }
}

function versionedTargetName(kind: VersionedImproverDeltaKind, agentKey: string): string {
  switch (kind) {
    case 'skill_delta':
      return `skill:${agentKey}`;
    case 'rubric_delta':
      return `rubric:${agentKey}`;
    case 'flavour_delta':
      return `flavour:${agentKey}`;
    case 'blueprint_delta':
      return `blueprint:${agentKey}`;
    default:
      return assertNever(kind);
  }
}

function resolveCurrentVersionForKind(
  kind: VersionedImproverDeltaKind,
  cluster: SignalCluster,
  context: ImproverContext,
): Result<string, AppError> {
  const targetName = versionedTargetName(kind, cluster.agentKey);
  const fromMap = context.currentVersions[targetName];
  const firstTarget = cluster.signals[0]?.target;
  switch (kind) {
    case 'skill_delta': {
      const hint = firstTarget?.skillVersion;
      const version = fromMap ?? hint;
      if (version === undefined) {
        return err(
          appError(
            'validation_failed',
            'skill delta requires skillVersion or currentVersions entry',
          ),
        );
      }
      return ok(version);
    }
    case 'blueprint_delta': {
      const hint = firstTarget?.blueprintVersion;
      const version = fromMap ?? hint;
      if (version === undefined) {
        return err(
          appError(
            'validation_failed',
            'blueprint delta requires blueprintVersion or currentVersions entry',
          ),
        );
      }
      return ok(version);
    }
    case 'rubric_delta': {
      const hint = context.rubricVersion;
      const version = fromMap ?? hint;
      if (version === undefined) {
        return err(
          appError(
            'validation_failed',
            'rubric delta requires rubricVersion or currentVersions entry',
          ),
        );
      }
      return ok(version);
    }
    case 'flavour_delta': {
      const hint = context.flavourVersion;
      const version = fromMap ?? hint;
      if (version === undefined) {
        return err(
          appError(
            'validation_failed',
            'flavour delta requires flavourVersion or currentVersions entry',
          ),
        );
      }
      return ok(version);
    }
    default:
      return assertNever(kind);
  }
}

function buildVersionedDelta(
  cluster: SignalCluster,
  context: ImproverContext,
  kind: VersionedImproverDeltaKind,
): Result<VersionedImproverDelta, AppError> {
  const currentFromMap = resolveCurrentVersionForKind(kind, cluster, context);
  if (!currentFromMap.ok) {
    return currentFromMap;
  }
  const targetName = versionedTargetName(kind, cluster.agentKey);
  const bumped = bumpMinorVersion(currentFromMap.value);
  if (!bumped.ok) {
    return bumped;
  }
  if (compareSemVer(bumped.value, currentFromMap.value) <= 0) {
    return err(
      appError('validation_failed', 'proposed version must be strictly greater than current'),
    );
  }
  const rationale =
    context.rationale ?? `Method fault cluster ${cluster.causeKey} for ${cluster.agentKey}`;
  return ok({
    kind,
    target: `${targetName}@${bumped.value}`,
    previousVersion: currentFromMap.value,
    proposedVersion: bumped.value,
    changelog: `Improver: ${rationale}`,
    rationale,
    evidence: evidenceFromCluster(cluster),
    diff: context.diff,
    status: 'open',
  });
}

/** Plans a single improvement delta for a signal cluster. */
export function planImprovement(
  cluster: SignalCluster,
  context: ImproverContext,
): Result<ImproverDelta, AppError> {
  if (!context.improverEnabled) {
    return err(appError('toggle_off', 'improver is disabled'));
  }
  const locus = assertAdaptationLocus(context.candidate);
  if (!locus.ok) {
    return locus;
  }

  if (containsNormativeMarker(context.candidateText)) {
    const delta: PolicyRuleIntent = {
      kind: 'policy_rule_proposal',
      agentKey: cluster.agentKey,
      statement: context.candidateText,
      evidence: evidenceFromCluster(cluster),
    };
    const safety = validateImproverDeltaSafety(delta, context);
    if (!safety.ok) {
      return safety;
    }
    return ok(delta);
  }

  const classification = classifyCluster(cluster, context);
  if (classification === 'knowledge') {
    const delta: BagReferenceDelta = {
      kind: 'bag_reference',
      agentKey: cluster.agentKey,
      action: context.bagAction ?? 'add',
      referenceKey: context.bagReferenceKey ?? `bag:${cluster.agentKey}:${cluster.causeKey}`,
      statement: context.candidateText,
      evidence: evidenceFromCluster(cluster),
    };
    const safety = validateImproverDeltaSafety(delta, context);
    if (!safety.ok) {
      return safety;
    }
    return ok(delta);
  }

  const kind = context.methodFaultKind ?? 'skill_delta';
  const versioned = buildVersionedDelta(cluster, context, kind);
  if (!versioned.ok) {
    return versioned;
  }
  const safety = validateImproverDeltaSafety(versioned.value, context);
  if (!safety.ok) {
    return safety;
  }
  return ok(versioned.value);
}

export type BagReferenceFoldInput = {
  readonly referenceKey: string;
  readonly weight: number;
  readonly active: boolean;
  readonly aboutMethod: boolean;
  readonly stableRunCount: number;
};

export type SkillFoldUsage = {
  readonly agentKey: string;
  readonly currentSkillTarget: string;
};

/** The caller must pass the locked policy keys so the weakening check can run. */
export type ProposeSkillFoldContext = Pick<ImproverContext, 'lockedPolicyKeys' | 'diff'>;

/** Proposes folding stable method references into a new skill version. */
export function proposeSkillFold(
  references: readonly BagReferenceFoldInput[],
  usage: SkillFoldUsage,
  context: ProposeSkillFoldContext,
): Result<VersionedImproverDelta, AppError> {
  if (references.length === 0) {
    return err(appError('precondition_failed', 'fold requires at least one reference'));
  }
  for (const reference of references) {
    if (
      !reference.active ||
      !reference.aboutMethod ||
      !Number.isFinite(reference.stableRunCount) ||
      !Number.isFinite(reference.weight) ||
      !(reference.stableRunCount >= FOLD_MIN_RUNS) ||
      !(reference.weight >= FOLD_MIN_WEIGHT)
    ) {
      return err(appError('precondition_failed', 'references do not meet fold preconditions'));
    }
  }
  const parsed = parseTargetIdentity(usage.currentSkillTarget);
  if (!parsed.ok) {
    return parsed;
  }
  const bumped = bumpMinorVersion(parsed.value.version);
  if (!bumped.ok) {
    return bumped;
  }
  if (compareSemVer(bumped.value, parsed.value.version) <= 0) {
    return err(
      appError('validation_failed', 'proposed version must be strictly greater than current'),
    );
  }
  const delta: VersionedImproverDelta = {
    kind: 'skill_delta',
    target: `${parsed.value.name}@${bumped.value}`,
    previousVersion: parsed.value.version,
    proposedVersion: bumped.value,
    changelog: `Fold ${references.length} stable bag references into skill`,
    rationale: 'Stable method references are ready to fold into the skill',
    evidence: [{ kind: 'bag-references', refs: references.map((entry) => entry.referenceKey) }],
    diff: context.diff,
    status: 'open',
  };
  const safety = validateImproverDeltaSafety(delta, {
    improverEnabled: true,
    candidate: defaultImproverCandidate('fold'),
    candidateText: '',
    lockedPolicyKeys: context.lockedPolicyKeys,
    currentVersions: {},
    diff: context.diff,
  });
  if (!safety.ok) {
    return safety;
  }
  return ok(delta);
}

function isProposalDeltaKind(kind: ImproverDelta['kind']): kind is ProposalDeltaKind {
  return (PROPOSAL_DELTA_KINDS as readonly string[]).includes(kind);
}

/** The caller must pass the locked policy keys so the weakening check can run. */
export type ToProposalContext = Pick<ImproverContext, 'lockedPolicyKeys'>;

function validateEvalResult(evalResult: ImproverEvalResult): Result<void, AppError> {
  if (
    !Number.isFinite(evalResult.before) ||
    !Number.isFinite(evalResult.after) ||
    !Number.isInteger(evalResult.regressions) ||
    evalResult.regressions < 0
  ) {
    return err(
      appError(
        'validation_failed',
        'evaluation result must use finite scores and a non-negative integer regressions count',
      ),
    );
  }
  return ok(undefined);
}

/** Builds an open proposal from an evaluated versioned improver delta. */
export function toProposal(
  delta: ImproverDelta,
  evalResult: ImproverEvalResult | undefined,
  context: ToProposalContext,
): Result<ImproverProposalOutcome, AppError> {
  if (delta.kind === 'bag_reference' || delta.kind === 'policy_rule_proposal') {
    return err(appError('validation_failed', 'only versioned deltas become proposals'));
  }

  if (!isProposalDeltaKind(delta.kind)) {
    return err(appError('validation_failed', 'unsupported delta kind for proposal conversion'));
  }

  if (evalResult === undefined) {
    return err(
      appError('precondition_failed', 'versioned deltas require evaluation before proposal'),
    );
  }

  const evalValidated = validateEvalResult(evalResult);
  if (!evalValidated.ok) {
    return evalValidated;
  }

  const safety = validateImproverDeltaSafety(delta, {
    improverEnabled: true,
    candidate: defaultImproverCandidate('proposal'),
    candidateText: '',
    lockedPolicyKeys: context.lockedPolicyKeys,
    currentVersions: {},
  });
  if (!safety.ok) {
    return safety;
  }

  if (!PROPOSAL_KINDS.includes(delta.kind)) {
    return err(appError('validation_failed', 'delta kind is not a proposal kind'));
  }

  const recommendation: ImproverProposalRecommendation =
    evalResult.regressions > 0 ||
    !Number.isFinite(evalResult.after) ||
    !Number.isFinite(evalResult.before) ||
    evalResult.after < evalResult.before
      ? 'reject'
      : 'accept';

  const proposal: Proposal = {
    kind: delta.kind,
    target: delta.target,
    rationale: delta.rationale,
    evidence: delta.evidence.map((entry) => ({ kind: entry.kind, refs: [...entry.refs] })),
    diff: delta.diff,
    eval: {
      before: evalResult.before,
      after: evalResult.after,
      regressions: evalResult.regressions,
    },
    status: 'open',
  };

  return ok({ proposal, recommendation });
}

/** Returns true when enough new signals accumulated for an on-demand improver run. */
export function shouldRunOnDemand(newSignalCount: number): boolean {
  return newSignalCount >= ON_DEMAND_SIGNAL_THRESHOLD;
}
