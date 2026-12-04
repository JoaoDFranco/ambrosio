// SPDX-License-Identifier: Apache-2.0
/** Pure helpers shared by the PR inbox, review cockpit and PR graph screens. */

import { assertNever } from '@ambrosio/kernel';
import type {
  PostedReviewPayload,
  PrGraphResponse,
  PrSnapshot,
  ReviewFinding,
  ReviewResponse,
} from '@ambrosio/schemas';

import type { PrGraphDependency } from '../../components/graph/pr-graph';

export const PR_TABS = ['mine', 'agent', 'colleagues', 'stack'] as const;
export type PrTab = (typeof PR_TABS)[number];

export function prTabLabel(tab: PrTab): string {
  switch (tab) {
    case 'mine':
      return 'Mine';
    case 'agent':
      return 'Agent PRs';
    case 'colleagues':
      return 'Colleagues';
    case 'stack':
      return 'Stack';
    default:
      return assertNever(tab);
  }
}

export function prRef(snapshot: PrSnapshot): string {
  return `${snapshot.pr.repo}#${snapshot.pr.number}`;
}

/** Stable DOM-safe identifier for a PR, unique across repositories. */
export function prRowKey(snapshot: PrSnapshot): string {
  return `${snapshot.pr.repo.replace('/', '-')}--${snapshot.pr.number}`;
}

function awaitsReview(snapshot: PrSnapshot): boolean {
  return (
    snapshot.pr.state === 'OPEN' &&
    !snapshot.pr.draft &&
    (snapshot.pr.reviewDecision === 'REVIEW_REQUIRED' || snapshot.pr.reviewDecision === null)
  );
}

/** Flattens each snapshot's outgoing dependencies into graph edges that carry their source. */
export function graphDependencies(nodes: readonly PrSnapshot[]): readonly PrGraphDependency[] {
  return nodes.flatMap((snapshot) =>
    snapshot.dependencies.map((dependency) => ({ ...dependency, from: prRef(snapshot) })),
  );
}

export function dependencyTarget(dependency: PrGraphDependency): string | undefined {
  return dependency.to ?? ('gate' in dependency ? dependency.gate : undefined);
}

/** Refs of PRs that take part in at least one non-dismissed dependency edge. */
export function stackRefs(graph: PrGraphResponse | undefined): ReadonlySet<string> {
  const refs = new Set<string>();
  if (graph === undefined) {
    return refs;
  }
  for (const dependency of graphDependencies(graph.nodes)) {
    if (dependency.status === 'dismissed') {
      continue;
    }
    refs.add(dependency.from);
    if (dependency.to !== undefined) {
      refs.add(dependency.to);
    }
  }
  return refs;
}

/**
 * Splits open PRs into inbox tabs. Snapshots do not yet report requested reviewers, so the
 * colleagues tab stays empty until the list API carries that marker.
 */
export function classifyPrs(
  snapshots: readonly PrSnapshot[],
  stack: ReadonlySet<string>,
): Readonly<Record<PrTab, readonly PrSnapshot[]>> {
  const open = snapshots.filter((snapshot) => snapshot.pr.state === 'OPEN');
  return {
    mine: open.filter((snapshot) => !snapshot.pr.authoredByAgent),
    agent: open.filter((snapshot) => snapshot.pr.authoredByAgent && awaitsReview(snapshot)),
    colleagues: [],
    stack: snapshots.filter((snapshot) => stack.has(prRef(snapshot))),
  };
}

export function ciStateLabel(state: PrSnapshot['pr']['ci']['state']): string {
  switch (state) {
    case 'pending':
      return 'CI pending';
    case 'failing':
      return 'CI failing';
    case 'passing':
      return 'CI passing';
    default:
      return assertNever(state);
  }
}

export const FINDING_GROUPS = ['important', 'nit', 'pre_existing'] as const;

/** Identifier used for a finding in the interface and in verdict and post requests. */
export function findingId(finding: ReviewFinding): string {
  return finding.fingerprint;
}

export function latestRound(findings: readonly ReviewFinding[]): number {
  return findings.reduce((max, finding) => Math.max(max, finding.round), 1);
}

export type StaleReason = 'head' | 'policy' | 'superseded';

export type StalenessInput = {
  readonly review: ReviewResponse;
  readonly findings: readonly ReviewFinding[];
  readonly currentHeadSha?: string;
  readonly currentPolicyVersion?: string;
};

/** Policy version the latest review round ran under, or undefined when nothing ran yet. */
export function bundlePolicyVersion(findings: readonly ReviewFinding[]): string | undefined {
  const round = latestRound(findings);
  return findings.find((finding) => finding.round === round)?.policyVersion;
}

/**
 * Decides whether the review bundle no longer matches the pull request. A review is stale when
 * its head SHA or policy version differs from the current ones, when a newer review replaced it,
 * or when any finding of its latest round was recorded against another head.
 */
export function reviewStaleness(input: StalenessInput): StaleReason | null {
  const { review, findings, currentHeadSha, currentPolicyVersion } = input;
  if (review.status === 'superseded') {
    return 'superseded';
  }
  const round = latestRound(findings);
  const roundFindings = findings.filter((finding) => finding.round === round);
  const headMoved =
    (currentHeadSha !== undefined && currentHeadSha !== review.headSha) ||
    roundFindings.some(
      (finding) => finding.headSha !== review.headSha || finding.status === 'stale',
    );
  if (headMoved) {
    return 'head';
  }
  const bundlePolicy = bundlePolicyVersion(findings);
  const policyChanged =
    (currentPolicyVersion !== undefined &&
      bundlePolicy !== undefined &&
      currentPolicyVersion !== bundlePolicy) ||
    new Set(roundFindings.map((finding) => finding.policyVersion)).size > 1;
  return policyChanged ? 'policy' : null;
}

/** Review body that accompanies the inline comments of an own review. */
export const OWN_REVIEW_BODY = 'Ambrosio review comments';

/** Builds the exact review payload for the confirmed findings: event COMMENT, bound to the head. */
export function buildOwnReviewPayload(
  headSha: string,
  findings: readonly ReviewFinding[],
): PostedReviewPayload {
  return {
    event: 'COMMENT',
    commit_id: headSha,
    body: OWN_REVIEW_BODY,
    comments: findings.map((finding) => ({
      path: finding.location.path,
      line: finding.location.startLine,
      side: 'RIGHT',
      body: finding.claim,
    })),
  };
}
