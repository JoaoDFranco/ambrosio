// SPDX-License-Identifier: Apache-2.0
// Derived PR states and informational blocking reasons.

import type {
  PrCiState,
  PrDependency,
  PrMergeable,
  PrMergeStateStatus,
  PrReviewDecision,
  PrSnapshot,
} from '@ambrosio/schemas';

export type ReviewDerivedState = 'waiting' | 'changes_requested' | 'approved';

export type BlockingReasonKind = 'ci' | 'review' | 'dependency' | 'deploy_gate';

export type BlockingReason = {
  readonly kind: BlockingReasonKind;
  readonly text: string;
  readonly inferred?: boolean;
};

export type DeploymentSignal = {
  readonly ref: string;
  readonly environment: string;
  readonly inferred: boolean;
  readonly deployed: boolean;
};

export function deriveCiState(snapshot: PrSnapshot): PrCiState {
  return snapshot.pr.ci.state;
}

export function deriveReviewState(snapshot: PrSnapshot): ReviewDerivedState {
  const decision = snapshot.pr.reviewDecision;
  if (decision === 'APPROVED') {
    return 'approved';
  }
  if (decision === 'CHANGES_REQUESTED') {
    return 'changes_requested';
  }
  return 'waiting';
}

function isOrderingDependencyOpen(dependency: PrDependency): boolean {
  if (dependency.status !== 'open') {
    return false;
  }
  return (
    dependency.kind === 'stacked_on' ||
    dependency.kind === 'merge_after' ||
    dependency.kind === 'deploy_after'
  );
}

function dependencySatisfied(dependency: PrDependency): boolean {
  return dependency.status === 'satisfied' || dependency.status === 'dismissed';
}

export function computeMergeReadiness(
  snapshot: PrSnapshot,
  dependencies: readonly PrDependency[],
): boolean {
  if (deriveReviewState(snapshot) !== 'approved') {
    return false;
  }
  if (deriveCiState(snapshot) !== 'passing') {
    return false;
  }
  if (snapshot.pr.mergeable !== 'MERGEABLE') {
    return false;
  }
  for (const dependency of dependencies) {
    if (isOrderingDependencyOpen(dependency)) {
      return false;
    }
  }
  return true;
}

function mergeConflictBlocksCi(pr: PrSnapshot['pr']): boolean {
  return pr.mergeable === 'CONFLICTING' || pr.mergeStateStatus === 'DIRTY';
}

function dependencyTarget(dependency: PrDependency): string | null {
  if ('to' in dependency && dependency.to !== undefined) {
    return dependency.to;
  }
  if ('gate' in dependency && dependency.gate !== undefined) {
    return dependency.gate;
  }
  return null;
}

export function computeBlockedBy(
  snapshot: PrSnapshot,
  dependencies: readonly PrDependency[],
  deploymentSignals: readonly DeploymentSignal[] = [],
): readonly BlockingReason[] {
  const reasons: BlockingReason[] = [];
  const pr = snapshot.pr;

  if (mergeConflictBlocksCi(pr)) {
    reasons.push({
      kind: 'ci',
      text: 'no CI run until conflicts are resolved',
    });
  } else if (deriveCiState(snapshot) === 'failing') {
    reasons.push({
      kind: 'ci',
      text: 'required checks are failing',
    });
  } else if (deriveCiState(snapshot) === 'pending') {
    reasons.push({
      kind: 'ci',
      text: 'required checks are still running',
    });
  }

  const reviewState = deriveReviewState(snapshot);
  if (reviewState === 'waiting') {
    reasons.push({
      kind: 'review',
      text: 'review approval is required',
    });
  } else if (reviewState === 'changes_requested') {
    reasons.push({
      kind: 'review',
      text: 'changes were requested on the review',
    });
  }

  for (const dependency of dependencies) {
    if (dependencySatisfied(dependency)) {
      continue;
    }
    if (dependency.status !== 'open') {
      continue;
    }
    const target = dependencyTarget(dependency);
    if (target === null) {
      continue;
    }
    if (dependency.kind === 'merge_after' || dependency.kind === 'stacked_on') {
      reasons.push({
        kind: 'dependency',
        text: `${target} is not merged yet`,
      });
    } else if (dependency.kind === 'deploy_after') {
      const environment = dependency.environment ?? 'prod';
      const signal = deploymentSignals.find(
        (entry) => entry.ref === target && entry.environment === environment,
      );
      const inferred = signal?.inferred === true || dependency.source === 'inferred';
      if (signal?.deployed === true && !inferred) {
        continue;
      }
      reasons.push({
        kind: 'deploy_gate',
        text: `${target} not deployed to ${environment}`,
        ...(inferred ? { inferred: true } : {}),
      });
    }
  }

  return reasons;
}

export type { PrCiState, PrMergeable, PrMergeStateStatus, PrReviewDecision };
