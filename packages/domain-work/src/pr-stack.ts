// SPDX-License-Identifier: Apache-2.0
// PR stack ordering from plan edges within one repository.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import type { PlanPrEdge } from '@ambrosio/schemas';

import { runBranchName } from './worktree';

/** Default chosen: base branch when the plan omits an explicit default. */
export const DEFAULT_REPOSITORY_BASE_BRANCH = 'main' as const;

export type ExpectedPr = {
  readonly key: string;
  readonly repo: string;
  readonly title: string;
};

export type PrStackEntry = {
  readonly key: string;
  readonly repo: string;
  readonly title: string;
  readonly baseBranch: string;
  readonly headBranch: string;
};

function stackedEdges(
  prEdges: readonly PlanPrEdge[],
  repoByKey: ReadonlyMap<string, string>,
): Result<readonly PlanPrEdge[], AppError> {
  const stacked: PlanPrEdge[] = [];
  for (const edge of prEdges) {
    if (edge.kind !== 'stacked_on') {
      continue;
    }
    const fromRepo = repoByKey.get(edge.from);
    const toRepo = repoByKey.get(edge.to);
    if (fromRepo === undefined || toRepo === undefined) {
      return err(appError('validation_failed', 'stack edge references unknown pull request'));
    }
    if (fromRepo !== toRepo) {
      return err(appError('validation_failed', 'stacked_on edge crosses repositories'));
    }
    stacked.push(edge);
  }
  return ok(stacked);
}

function topologicalOrder(
  keys: readonly string[],
  edges: readonly PlanPrEdge[],
): Result<readonly string[], AppError> {
  const incoming = new Map<string, number>();
  const adjacency = new Map<string, string[]>();
  for (const key of keys) {
    incoming.set(key, 0);
    adjacency.set(key, []);
  }
  for (const edge of edges) {
    if (!incoming.has(edge.from) || !incoming.has(edge.to)) {
      continue;
    }
    adjacency.get(edge.to)?.push(edge.from);
    incoming.set(edge.from, (incoming.get(edge.from) ?? 0) + 1);
  }

  const queue = keys.filter((key) => (incoming.get(key) ?? 0) === 0);
  const ordered: string[] = [];
  while (queue.length > 0) {
    const next = queue.shift();
    if (next === undefined) {
      break;
    }
    ordered.push(next);
    for (const child of adjacency.get(next) ?? []) {
      const count = (incoming.get(child) ?? 0) - 1;
      incoming.set(child, count);
      if (count === 0) {
        queue.push(child);
      }
    }
  }

  if (ordered.length !== keys.length) {
    return err(appError('validation_failed', 'pull request stack contains a cycle'));
  }
  return ok(ordered);
}

/** Orders stacked pull requests and assigns each base branch from the previous head. */
export function orderPrStack(
  expectedPrs: readonly ExpectedPr[],
  prEdges: readonly PlanPrEdge[],
  defaultBranch: string = DEFAULT_REPOSITORY_BASE_BRANCH,
): Result<readonly PrStackEntry[], AppError> {
  if (expectedPrs.length === 0) {
    return ok([]);
  }
  const repoByKey = new Map(expectedPrs.map((pr) => [pr.key, pr.repo]));
  const stackedResult = stackedEdges(prEdges, repoByKey);
  if (!stackedResult.ok) {
    return stackedResult;
  }
  const keys = expectedPrs.map((pr) => pr.key);
  const orderResult = topologicalOrder(keys, stackedResult.value);
  if (!orderResult.ok) {
    return orderResult;
  }
  const byKey = new Map(expectedPrs.map((pr) => [pr.key, pr]));
  const entries: PrStackEntry[] = [];
  let previousHead =
    defaultBranch.trim().length > 0 ? defaultBranch : DEFAULT_REPOSITORY_BASE_BRANCH;
  for (const key of orderResult.value) {
    const pr = byKey.get(key);
    if (pr === undefined) {
      return err(appError('validation_failed', 'stack ordering lost a pull request key'));
    }
    const headBranch = runBranchName(pr.key, pr.title);
    entries.push({
      key: pr.key,
      repo: pr.repo,
      title: pr.title,
      baseBranch: previousHead,
      headBranch,
    });
    previousHead = headBranch;
  }
  return ok(entries);
}
