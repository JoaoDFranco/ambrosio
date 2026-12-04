// SPDX-License-Identifier: Apache-2.0
// Transitive retraction of withdrawn support and the corroboration badge of a unit.

import type { CorroborationBadge } from '@ambrosio/schemas';

export const UPSTREAM_WITHDRAWN_MARKER = '[UPSTREAM SUPPORT WITHDRAWN]';

export type SupportOrigin = {
  readonly originKey: string;
  readonly synthetic: boolean;
  readonly withdrawn: boolean;
};

export type SupportGraph = {
  readonly dependants: ReadonlyMap<string, readonly string[]>;
  readonly originsByUnit: ReadonlyMap<string, readonly SupportOrigin[]>;
};

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Finds every unit left without independent support once the given origins are withdrawn. A unit
 * is stale when none of its distinct, real, still-standing origin keys remain after origins held by
 * stale units are treated as withdrawn. Only stale units pass the walk on to their dependants. The
 * walk uses an explicit queue, so a malformed cycle terminates.
 */
export function planRetractionCascade(
  graph: SupportGraph,
  startUnitIds: readonly string[],
  withdrawnOriginKeys: ReadonlySet<string>,
): { readonly staleUnitIds: readonly string[]; readonly visited: number } {
  const withdrawn = new Set<string>(withdrawnOriginKeys);
  const stale = new Set<string>();
  const visited = new Set<string>();
  const queue: string[] = [...startUnitIds];
  for (let head = 0; head < queue.length; head += 1) {
    const unitId = queue[head];
    if (unitId === undefined || stale.has(unitId)) {
      continue;
    }
    visited.add(unitId);
    const remaining = new Set<string>();
    for (const origin of graph.originsByUnit.get(unitId) ?? []) {
      if (!origin.synthetic && !origin.withdrawn && !withdrawn.has(origin.originKey)) {
        remaining.add(origin.originKey);
      }
    }
    if (remaining.size > 0) {
      continue;
    }
    stale.add(unitId);
    for (const origin of graph.originsByUnit.get(unitId) ?? []) {
      withdrawn.add(origin.originKey);
    }
    for (const dependant of graph.dependants.get(unitId) ?? []) {
      queue.push(dependant);
    }
  }
  return { staleUnitIds: [...stale].sort(compareText), visited: visited.size };
}

export type BadgeInput = {
  readonly reviewState: 'unreviewed' | 'blocked' | 'disputed' | 'accepted';
  readonly upstreamWithdrawn: boolean;
  readonly verifiedOrigins: readonly {
    readonly originKey: string;
    readonly authorityClass: string;
    readonly synthetic: boolean;
  }[];
  readonly passingDeterministicCheckAtHead: boolean;
  readonly ownerLockedT1: boolean;
};

/** Precedence: Quarantine, then Gold, Silver, Bronze, and Quarantine again when nothing is verified. */
export function computeCorroborationBadge(u: BadgeInput): CorroborationBadge {
  if (u.reviewState !== 'accepted' || u.upstreamWithdrawn) {
    return 'Quarantine';
  }
  if (u.passingDeterministicCheckAtHead || u.ownerLockedT1) {
    return 'Gold';
  }
  const real = u.verifiedOrigins.filter((o) => !o.synthetic);
  const keys = new Set(real.map((o) => o.originKey));
  const classes = new Set(real.map((o) => o.authorityClass));
  if (keys.size >= 2 && classes.size >= 2) {
    return 'Silver';
  }
  if (keys.size >= 1) {
    return 'Bronze';
  }
  return 'Quarantine';
}
