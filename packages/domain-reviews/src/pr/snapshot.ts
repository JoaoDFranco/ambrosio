// SPDX-License-Identifier: Apache-2.0
// Diff successive PR snapshots into sync events.

import type { PrCiState, PrDependency, PrSnapshot } from '@ambrosio/schemas';

export const PR_CHANGE_KINDS = ['pr.detected', 'pr.synced', 'pr.dependency_changed'] as const;

export type PrChangeKind = (typeof PR_CHANGE_KINDS)[number];

export const PR_CHANGE_GROUPS = [
  'state',
  'draft',
  'headSha',
  'mergeability',
  'reviewDecision',
  'ci',
  'unresolvedThreads',
  'ticketKeys',
  'dependencies',
] as const;

export type PrChangeGroup = (typeof PR_CHANGE_GROUPS)[number];

export type PrChange = {
  readonly kind: PrChangeKind;
  readonly group: PrChangeGroup;
};

/** Branch and commit fields kept on the pr row alongside the validated snapshot shape. */
export type PrSnapshotSyncFields = {
  readonly headSha: string;
  readonly baseRef: string;
  readonly headRef: string;
  readonly mergedAt: string | null;
  readonly closedAt: string | null;
};

export type PrSnapshotForDiff = PrSnapshot & PrSnapshotSyncFields;

function ciSignature(ci: PrSnapshot['pr']['ci']): string {
  const failing = [...ci.failing].sort((left, right) => left.name.localeCompare(right.name));
  return JSON.stringify({ state: ci.state, failing });
}

function dependencySignature(dependencies: readonly PrDependency[]): string {
  const keys = dependencies.map((dependency) => {
    const environment = dependency.environment ?? '';
    if ('to' in dependency && dependency.to !== undefined) {
      return `${dependency.kind}|${dependency.to}|${environment}|${dependency.source}|${dependency.status}`;
    }
    const gate = 'gate' in dependency ? dependency.gate : '';
    const to = 'to' in dependency && dependency.to !== undefined ? dependency.to : '';
    return `${dependency.kind}|gate:${gate}|to:${to}|${environment}|${dependency.source}|${dependency.status}`;
  });
  keys.sort();
  return keys.join('\n');
}

function ticketKeysSignature(keys: readonly string[]): string {
  return [...keys].sort().join(',');
}

function changeKindForGroup(group: PrChangeGroup): PrChangeKind {
  if (group === 'dependencies') {
    return 'pr.dependency_changed';
  }
  return 'pr.synced';
}

function pushIfChanged(
  changes: PrChange[],
  group: PrChangeGroup,
  previousValue: string,
  nextValue: string,
): void {
  if (previousValue !== nextValue) {
    changes.push({ kind: changeKindForGroup(group), group });
  }
}

export function diffSnapshots(
  previous: PrSnapshotForDiff | null,
  next: PrSnapshotForDiff,
): PrChange[] {
  if (previous === null) {
    return [{ kind: 'pr.detected', group: 'state' }];
  }

  if (
    previous.pr.repo === next.pr.repo &&
    previous.pr.number === next.pr.number &&
    previous.pr.state === next.pr.state &&
    previous.pr.draft === next.pr.draft &&
    previous.headSha === next.headSha &&
    previous.pr.mergeable === next.pr.mergeable &&
    previous.pr.mergeStateStatus === next.pr.mergeStateStatus &&
    previous.pr.reviewDecision === next.pr.reviewDecision &&
    ciSignature(previous.pr.ci) === ciSignature(next.pr.ci) &&
    previous.pr.unresolvedThreads === next.pr.unresolvedThreads &&
    ticketKeysSignature(previous.pr.ticketKeys) === ticketKeysSignature(next.pr.ticketKeys) &&
    dependencySignature(previous.dependencies) === dependencySignature(next.dependencies)
  ) {
    return [];
  }

  const changes: PrChange[] = [];
  const previousPr = previous.pr;
  const nextPr = next.pr;

  pushIfChanged(changes, 'state', previousPr.state, nextPr.state);
  pushIfChanged(changes, 'draft', String(previousPr.draft), String(nextPr.draft));
  pushIfChanged(changes, 'headSha', previous.headSha, next.headSha);
  pushIfChanged(
    changes,
    'mergeability',
    `${previousPr.mergeable}|${previousPr.mergeStateStatus}`,
    `${nextPr.mergeable}|${nextPr.mergeStateStatus}`,
  );
  pushIfChanged(
    changes,
    'reviewDecision',
    previousPr.reviewDecision ?? '',
    nextPr.reviewDecision ?? '',
  );
  pushIfChanged(changes, 'ci', ciSignature(previousPr.ci), ciSignature(nextPr.ci));
  pushIfChanged(
    changes,
    'unresolvedThreads',
    String(previousPr.unresolvedThreads),
    String(nextPr.unresolvedThreads),
  );
  pushIfChanged(
    changes,
    'ticketKeys',
    ticketKeysSignature(previousPr.ticketKeys),
    ticketKeysSignature(nextPr.ticketKeys),
  );
  pushIfChanged(
    changes,
    'dependencies',
    dependencySignature(previous.dependencies),
    dependencySignature(next.dependencies),
  );

  return changes;
}

export type { PrCiState };
