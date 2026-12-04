// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import {
  KnowledgeReference,
  REFERENCE_KINDS,
  REFERENCE_SOURCE_KINDS,
  REFERENCE_STATUSES,
} from './knowledge-reference';

const gitSha = 'f'.repeat(40);

const teamReference = {
  key: 'implementer-backend/ref/flag-gated-metric-change@r2',
  agents: ['implementer-backend', 'test-engineer'],
  layer: 'team',
  kind: 'exemplar',
  body: 'For metric changes behind a flag, follow this merged PR pattern.',
  pointers: [
    { kind: 'pr', ref: 'acme/monolith#42', mergedSha: gitSha },
    {
      kind: 'code',
      repo: 'acme/monolith',
      path: 'src/metrics/OpenRate.scala',
      symbol: 'computeOpenRate',
      sha: gitSha,
    },
    {
      kind: 'ku',
      ref: 'missing-pixel-outcome-uses-legacy-open-rate@r3',
    },
  ],
  appliesWhen: { paths: ['**/analytics/**'], languages: ['scala'], labels: ['metric-change'] },
  origin: 'mixed',
  source: { kind: 'merged_code', review: 'xr_07', note: 'n_31' },
  status: 'active',
  weight: 0.72,
  usage: { injected: 9, cited: 6, lastCitedRun: 'run_118' },
  lastVerifiedSha: gitSha,
};

describe('knowledge-reference', () => {
  it('accepts the example reference and rejects author fields', () => {
    expect(Value.Check(KnowledgeReference, teamReference)).toBe(true);
    expect(Value.Check(KnowledgeReference, { ...teamReference, author: 'jane' })).toBe(false);
  });

  it('rejects merged_code on public layer', () => {
    expect(
      Value.Check(KnowledgeReference, {
        ...teamReference,
        layer: 'public',
        source: { kind: 'manual' },
        key: 'core/ref/public-example@r1',
      }),
    ).toBe(true);
    expect(
      Value.Check(KnowledgeReference, {
        ...teamReference,
        layer: 'public',
        source: { kind: 'merged_code' },
      }),
    ).toBe(false);
  });

  it('exports reference enums matching persistence spellings', () => {
    expect(REFERENCE_KINDS).toContain('counter_example');
    expect(REFERENCE_SOURCE_KINDS).toContain('merged_code');
    expect(REFERENCE_STATUSES).toContain('active');
  });
});
