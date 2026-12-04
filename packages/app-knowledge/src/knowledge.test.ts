// SPDX-License-Identifier: Apache-2.0
import type { UseCaseContext } from '@ambrosio/app-kit';
import type { KnowledgeUnit, KuRevision } from '@ambrosio/domain-knowledge';
import { describe, expect, it } from 'vitest';

import { testContext } from './testing/accept-fakes';
import { buildKnowledgeHarness } from './testing/changeset-fakes';

const workspaceA = '11111111-1111-4111-8111-111111111111';
const workspaceB = '22222222-2222-4222-8222-222222222222';

function ctx(workspaceId: string): UseCaseContext {
  return testContext('jane.doe', workspaceId);
}

function sampleUnit(
  overrides: Partial<KnowledgeUnit> & { workspaceId: string; key: string },
): KnowledgeUnit {
  const id = overrides.id ?? 'unit-1';
  return Object.freeze({
    id,
    flavour: 'business-rule',
    status: 'accepted',
    currentRevisionId: 'rev-1',
    dok: 1,
    confidence: 'supported',
    humanConfirmed: true,
    classification: 'internal',
    halfLife: 'medium',
    scope: { domains: ['analytics'], concepts: [], repos: [] },
    validFrom: null,
    validTo: null,
    lastVerifiedAt: null,
    supersededBy: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
    workspaceId: overrides.workspaceId,
    key: overrides.key,
  });
}

function sampleRevision(unit: KnowledgeUnit, overrides: Partial<KuRevision> = {}): KuRevision {
  return Object.freeze({
    id: overrides.id ?? 'rev-1',
    unitId: unit.id,
    rev: overrides.rev ?? 1,
    schemaId: 'ambrosio.ku/business-rule@1',
    body: { rule: 'rule text' },
    statement: overrides.statement ?? 'canonical statement',
    humanStatement: overrides.humanStatement ?? 'canonical statement',
    machineStatement: overrides.machineStatement ?? null,
    origin: overrides.origin ?? 'human',
    actor: overrides.actor ?? 'jane.doe',
    runId: overrides.runId ?? null,
    blueprintVersion: null,
    model: null,
    changeKind: overrides.changeKind ?? 'create',
    changeReason: 'seed',
    parentRevId: null,
    reviewStatus: overrides.reviewStatus ?? 'accepted',
    reviewedBy: overrides.reviewedBy ?? 'jane.doe',
    reviewedAt: overrides.reviewedAt ?? '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  });
}

describe('KnowledgeService search and getUnit workspace scope', () => {
  it('returns only units for the request workspace and hides other workspaces', async () => {
    const h = buildKnowledgeHarness();
    const units = h.units;
    const inA = sampleUnit({ workspaceId: workspaceA, key: 'acme/a/unit-a', id: 'a1' });
    const inB = sampleUnit({ workspaceId: workspaceB, key: 'acme/b/unit-b', id: 'b1' });
    units.seedUnit(inA);
    units.seedUnit(inB);
    units.seedRevision(sampleRevision(inA));
    units.seedRevision(sampleRevision(inB));
    const service = h.knowledge;
    const search = await service.search(ctx(workspaceA), {});
    expect(search.ok).toBe(true);
    if (!search.ok) {
      return;
    }
    expect(search.value.items.map((hit) => hit.key)).toEqual(['acme/a/unit-a']);
    const missing = await service.getUnit(ctx(workspaceA), 'acme/b/unit-b');
    expect(missing.ok).toBe(false);
    if (missing.ok) {
      return;
    }
    expect(missing.error.code).toBe('not_found');
  });
});

describe('KnowledgeService search scope and paging', () => {
  it('filters units by scope needle and clamps limit in the service', async () => {
    const h = buildKnowledgeHarness();
    const units = h.units;
    const inAnalytics = sampleUnit({
      workspaceId: workspaceA,
      key: 'acme/analytics/in-scope',
      id: 'scope-a',
      scope: { domains: ['analytics'], concepts: [], repos: [] },
    });
    const inPlatform = sampleUnit({
      workspaceId: workspaceA,
      key: 'acme/platform/out-scope',
      id: 'scope-b',
      scope: { domains: ['platform'], concepts: [], repos: [] },
    });
    units.seedUnit(inAnalytics);
    units.seedUnit(inPlatform);
    units.seedRevision(sampleRevision(inAnalytics));
    units.seedRevision(sampleRevision(inPlatform));
    const service = h.knowledge;
    const scoped = await service.search(ctx(workspaceA), { scope: 'analytics' });
    expect(scoped.ok).toBe(true);
    if (!scoped.ok) {
      return;
    }
    expect(scoped.value.items.map((hit) => hit.key)).toEqual(['acme/analytics/in-scope']);
    const capped = await service.search(ctx(workspaceA), { limit: 999 });
    expect(capped.ok).toBe(true);
    if (!capped.ok) {
      return;
    }
    expect(capped.value.items.length).toBeLessThanOrEqual(200);
  });
});

describe('KnowledgeService search paging and machine-only flag', () => {
  it('clamps limit to 200 and marks machine-only unconfirmed units', async () => {
    const h = buildKnowledgeHarness();
    const units = h.units;
    const machineUnit = sampleUnit({
      workspaceId: workspaceA,
      key: 'acme/analytics/machine-only',
      id: 'm1',
      humanConfirmed: false,
    });
    units.seedUnit(machineUnit);
    units.seedRevision(
      sampleRevision(machineUnit, {
        origin: 'machine',
        humanStatement: null,
        machineStatement: 'machine text',
        actor: 'run:abc',
      }),
    );
    const service = h.knowledge;
    const search = await service.search(ctx(workspaceA), { limit: 500 });
    expect(search.ok).toBe(true);
    if (!search.ok) {
      return;
    }
    expect(search.value.items[0]?.machineOnly).toBe(true);
    expect(search.value.items[0]?.track).toBe('fact');
  });
});

describe('KnowledgeService history lanes', () => {
  it('splits revisions into human and machine lanes and duplicates mixed entries', async () => {
    const h = buildKnowledgeHarness();
    const units = h.units;
    const unit = sampleUnit({
      workspaceId: workspaceA,
      key: 'acme/analytics/mixed',
      id: 'mix',
    });
    units.seedUnit(unit);
    units.seedRevision(
      sampleRevision(unit, {
        id: 'rev-human',
        rev: 1,
        origin: 'human',
        humanStatement: 'human track',
        machineStatement: null,
        statement: 'human track',
      }),
    );
    units.seedRevision(
      sampleRevision(unit, {
        id: 'rev-machine',
        rev: 2,
        origin: 'machine',
        humanStatement: null,
        machineStatement: 'machine track',
        statement: 'machine track',
        actor: 'run:worker',
      }),
    );
    units.seedRevision(
      sampleRevision(unit, {
        id: 'rev-mixed',
        rev: 3,
        origin: 'mixed',
        humanStatement: 'human',
        machineStatement: 'machine',
        statement: 'human',
      }),
    );
    const service = h.knowledge;
    const history = await service.history(ctx(workspaceA), unit.key);
    expect(history.ok).toBe(true);
    if (!history.ok) {
      return;
    }
    expect(history.value.lanes.human).toHaveLength(2);
    expect(history.value.lanes.machine).toHaveLength(2);
    expect(history.value.lanes.human[1]?.mixed).toBe(true);
    expect(history.value.lanes.machine[1]?.mixed).toBe(true);
  });
});
