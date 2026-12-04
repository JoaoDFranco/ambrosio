// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { checkQualityBar, type QualityBarContext } from './quality';
import type { KnowledgeUnit } from './unit';

const featureFlagFlavour = {
  key: 'core/feature-flag',
  memoryType: 'semantic' as const,
  schema: {
    required: ['flagName'],
    properties: { flagName: { type: 'string' } },
  },
  verification: { method: 'code-anchor', anchor: 'path' },
  halfLifeDays: 60,
  authority: { code: 1, tests: 0.9, doc: 0.5, meeting: 0.4, slack: 0.3 },
  dok: [1],
  template: 'book/feature-flag',
  extractors: [],
};

const baseUnit: KnowledgeUnit = {
  id: 'unit-1',
  workspaceId: 'ws-1',
  key: 'acme/flags/dark-mode',
  flavour: 'feature-flag',
  status: 'accepted',
  currentRevisionId: 'rev-1',
  dok: 1,
  confidence: 'supported',
  humanConfirmed: true,
  classification: 'internal',
  halfLife: 'short',
  scope: { domains: [], concepts: [], repos: [] },
  validFrom: null,
  validTo: null,
  lastVerifiedAt: null,
  supersededBy: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

function context(overrides: Partial<QualityBarContext> = {}): QualityBarContext {
  return {
    statement: 'Single claim.',
    rationale: 'Because product asked for it.',
    observedAt: '2026-01-01',
    evidence: [{ sourceId: 'src-1' }],
    humanAuthorship: false,
    duplicateMatch: null,
    glossary: new Set<string>(),
    ...overrides,
  };
}

describe('checkQualityBar', () => {
  it('reports scoped, explained and sourced errors for empty scope, missing rationale and no evidence', () => {
    const report = checkQualityBar(
      baseUnit,
      featureFlagFlavour,
      context({ rationale: null, evidence: [], humanAuthorship: false }),
    );
    expect(report.passed).toBe(false);
    const rules = report.issues.map((issue) => issue.rule);
    expect(rules).toContain('scoped');
    expect(rules).toContain('explained');
    expect(rules).toContain('sourced');
  });

  it('fails the classified rule for restricted units', () => {
    const report = checkQualityBar(
      { ...baseUnit, classification: 'restricted' },
      featureFlagFlavour,
      context(),
    );
    expect(report.passed).toBe(false);
    expect(report.issues.some((issue) => issue.rule === 'classified')).toBe(true);
  });

  it('passes human-authored units without evidence but labels them as opinion', () => {
    const report = checkQualityBar(
      { ...baseUnit, scope: { domains: ['product'], concepts: [], repos: [] } },
      featureFlagFlavour,
      context({ evidence: [], humanAuthorship: true }),
    );
    expect(report.passed).toBe(true);
    const sourced = report.issues.find((issue) => issue.rule === 'sourced');
    expect(sourced?.label).toBe('opinion');
    expect(sourced?.severity).toBe('warning');
  });

  it('treats multi-sentence statements as an atomic warning rather than an error', () => {
    const report = checkQualityBar(
      { ...baseUnit, scope: { domains: ['product'], concepts: [], repos: [] } },
      featureFlagFlavour,
      context({ statement: 'First claim. Second claim.' }),
    );
    expect(report.passed).toBe(true);
    const atomic = report.issues.find((issue) => issue.rule === 'atomic');
    expect(atomic?.severity).toBe('warning');
  });
});
