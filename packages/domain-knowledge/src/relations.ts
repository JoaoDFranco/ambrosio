// SPDX-License-Identifier: Apache-2.0
// Typed relations between knowledge units, validity, traversal, and workspace link rules.
// Topic pages and the Knowledge Book compile accepted units without crossing workspace boundaries.

import {
  appError,
  err,
  isBefore,
  ok,
  parseIso,
  type AppError,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';
import { KU_RELATION_TYPES } from '@ambrosio/schemas';

import type { KnowledgeUnit } from './unit';

export const RELATION_KINDS = KU_RELATION_TYPES;
export type RelationKind = (typeof RELATION_KINDS)[number];

export const RELATION_STATUSES = ['proposed', 'accepted', 'retired'] as const;
export type RelationStatus = (typeof RELATION_STATUSES)[number];

export type Relation = {
  readonly id: string;
  readonly fromUnit: string;
  readonly toUnit: string;
  readonly relation: RelationKind;
  readonly origin: string;
  readonly status: RelationStatus;
  readonly validFrom: Iso8601 | null;
  readonly validTo: Iso8601 | null;
};

export type WorkspaceLinkPair = {
  readonly fromWorkspaceId: string;
  readonly toWorkspaceId: string;
};

export type WorkspaceLinkPolicy = {
  readonly allowed: readonly WorkspaceLinkPair[];
};

export const EMPTY_WORKSPACE_LINK_POLICY: WorkspaceLinkPolicy = { allowed: [] };

export type ValidateRelationInput = {
  readonly relation: Relation;
  readonly units: ReadonlyMap<string, KnowledgeUnit>;
  readonly existing: readonly Relation[];
  readonly linkPolicy: WorkspaceLinkPolicy;
};

export type TraversalHit = {
  readonly unitId: string;
  readonly unitKey: string;
  readonly hops: 1 | 2;
  readonly path: readonly string[];
};

export type TraverseRelationsOptions = {
  readonly maxHops?: number;
  readonly at: Iso8601;
  readonly linkPolicy: WorkspaceLinkPolicy;
};

const RELATION_KIND_SET: ReadonlySet<string> = new Set(RELATION_KINDS);

function compareCodeUnits(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function pairKey(fromWorkspaceId: string, toWorkspaceId: string): string {
  return `${fromWorkspaceId}\0${toWorkspaceId}`;
}

function policyPairSet(policy: WorkspaceLinkPolicy): ReadonlySet<string> {
  const keys = policy.allowed.map((pair) => pairKey(pair.fromWorkspaceId, pair.toWorkspaceId));
  return new Set(keys);
}

/** True when a directed cross-workspace step is permitted by the policy (same workspace always allowed). */
export function isCrossWorkspaceAllowed(
  fromWorkspaceId: string,
  toWorkspaceId: string,
  linkPolicy: WorkspaceLinkPolicy,
): boolean {
  if (fromWorkspaceId === toWorkspaceId) {
    return true;
  }
  return policyPairSet(linkPolicy).has(pairKey(fromWorkspaceId, toWorkspaceId));
}

function relationValidityInvalid(relation: Relation): boolean {
  if (relation.validFrom === null || relation.validTo === null) {
    return false;
  }
  const fromParsed = parseIso(relation.validFrom);
  const toParsed = parseIso(relation.validTo);
  if (!fromParsed.ok || !toParsed.ok) {
    return true;
  }
  return !isBefore(fromParsed.value, toParsed.value);
}

function isActiveDuplicate(candidate: Relation, existing: Relation): boolean {
  return (
    existing.status !== 'retired' &&
    existing.fromUnit === candidate.fromUnit &&
    existing.toUnit === candidate.toUnit &&
    existing.relation === candidate.relation &&
    existing.id !== candidate.id
  );
}

export function validateRelation(input: ValidateRelationInput): Result<Relation, AppError> {
  const { relation, units, existing, linkPolicy } = input;

  if (relation.fromUnit === relation.toUnit) {
    return err(appError('validation_failed', 'A relation cannot point from a unit to itself.'));
  }

  if (!RELATION_KIND_SET.has(relation.relation)) {
    return err(appError('validation_failed', 'Relation kind is not supported.'));
  }

  if (relationValidityInvalid(relation)) {
    return err(appError('validation_failed', 'validTo must be after validFrom.'));
  }

  const fromUnit = units.get(relation.fromUnit);
  const toUnit = units.get(relation.toUnit);
  if (fromUnit === undefined || toUnit === undefined) {
    return err(
      appError('validation_failed', 'Both relation endpoints must reference known units.'),
    );
  }

  if (!isCrossWorkspaceAllowed(fromUnit.workspaceId, toUnit.workspaceId, linkPolicy)) {
    return err(appError('forbidden', 'Cross-workspace relations require an explicit link policy.'));
  }

  if (existing.some((item) => isActiveDuplicate(relation, item))) {
    return err(
      appError(
        'validation_failed',
        'An active relation with the same endpoints and kind already exists.',
      ),
    );
  }

  return ok(relation);
}

function relationValidAt(relation: Relation, at: Date): boolean {
  if (relation.status !== 'accepted') {
    return false;
  }
  if (relation.validFrom !== null) {
    const fromParsed = parseIso(relation.validFrom);
    if (!fromParsed.ok || isBefore(at, fromParsed.value)) {
      return false;
    }
  }
  if (relation.validTo !== null) {
    const toParsed = parseIso(relation.validTo);
    if (!toParsed.ok || !isBefore(at, toParsed.value)) {
      return false;
    }
  }
  return true;
}

function stepAllowed(
  fromUnit: KnowledgeUnit,
  toUnit: KnowledgeUnit,
  linkPolicy: WorkspaceLinkPolicy,
  seedWorkspaceId: string,
): boolean {
  if (toUnit.workspaceId !== seedWorkspaceId) {
    if (!isCrossWorkspaceAllowed(seedWorkspaceId, toUnit.workspaceId, linkPolicy)) {
      return false;
    }
    if (!isCrossWorkspaceAllowed(fromUnit.workspaceId, toUnit.workspaceId, linkPolicy)) {
      return false;
    }
  }
  return true;
}

export function traverseRelations(
  seeds: readonly string[],
  relations: readonly Relation[],
  units: ReadonlyMap<string, KnowledgeUnit>,
  options: TraverseRelationsOptions,
): Result<readonly TraversalHit[], AppError> {
  const maxHops = options.maxHops ?? 2;
  if (maxHops !== 1 && maxHops !== 2) {
    return err(appError('validation_failed', 'maxHops must be 1 or 2.'));
  }

  const atParsed = parseIso(options.at);
  if (!atParsed.ok) {
    return err(appError('validation_failed', 'Traversal timestamp is not valid ISO-8601.'));
  }
  const at = atParsed.value;

  const hits = new Map<string, TraversalHit>();
  const expanded = new Set<string>();
  const seedIds = new Set(seeds);

  type FrontierItem = {
    readonly unitId: string;
    readonly hops: 0 | 1 | 2;
    readonly path: readonly string[];
    readonly seedWorkspaceId: string;
  };

  const frontier: FrontierItem[] = [];
  for (const seedId of seeds) {
    const seedUnit = units.get(seedId);
    if (seedUnit === undefined) {
      continue;
    }
    frontier.push({
      unitId: seedId,
      hops: 0,
      path: [],
      seedWorkspaceId: seedUnit.workspaceId,
    });
  }

  const outgoing = new Map<string, Relation[]>();
  for (const relation of relations) {
    if (!relationValidAt(relation, at)) {
      continue;
    }
    const list = outgoing.get(relation.fromUnit) ?? [];
    list.push(relation);
    outgoing.set(relation.fromUnit, list);
  }
  for (const [fromUnitId, list] of outgoing) {
    list.sort((left, right) => compareCodeUnits(left.id, right.id));
    outgoing.set(fromUnitId, list);
  }

  let index = 0;
  while (index < frontier.length) {
    const item = frontier[index];
    index += 1;
    if (item === undefined || item.hops >= maxHops) {
      continue;
    }
    if (expanded.has(item.unitId)) {
      continue;
    }
    expanded.add(item.unitId);
    const fromUnit = units.get(item.unitId);
    if (fromUnit === undefined) {
      continue;
    }
    const edges = outgoing.get(item.unitId) ?? [];
    for (const edge of edges) {
      if (seedIds.has(edge.toUnit)) {
        continue;
      }
      const toUnit = units.get(edge.toUnit);
      if (toUnit === undefined) {
        continue;
      }
      if (!stepAllowed(fromUnit, toUnit, options.linkPolicy, item.seedWorkspaceId)) {
        continue;
      }
      const nextHops = (item.hops + 1) as 1 | 2;
      const nextPath = [...item.path, edge.id];
      const existing = hits.get(edge.toUnit);
      if (existing !== undefined && existing.hops <= nextHops) {
        continue;
      }
      hits.set(edge.toUnit, {
        unitId: edge.toUnit,
        unitKey: toUnit.key,
        hops: nextHops,
        path: nextPath,
      });
      if (nextHops < maxHops) {
        frontier.push({
          unitId: edge.toUnit,
          hops: nextHops,
          path: nextPath,
          seedWorkspaceId: item.seedWorkspaceId,
        });
      }
    }
  }

  const ordered = [...hits.values()].sort((left, right) => {
    if (left.hops !== right.hops) {
      return left.hops - right.hops;
    }
    return compareCodeUnits(left.unitKey, right.unitKey);
  });

  return ok(ordered);
}
