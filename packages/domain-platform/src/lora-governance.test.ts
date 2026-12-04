// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import type { LoraAdapterManifest } from '@ambrosio/schemas';

import {
  assertLoraExportBlocked,
  checkFinetuneToggle,
  validateLoraRegistration,
  verifyChronologicalBakeoff,
  type BakeoffScores,
} from './lora-governance';

const HASH = `sha256:${'c'.repeat(64)}`;

const MANIFEST: LoraAdapterManifest = {
  id: 'adapter-1',
  baseModelId: 'example-model-9b',
  permittedJob: 'ste100-extractive-summary',
  osiLicense: 'Apache-2.0',
  adapterSha256: HASH,
  trainingSplitCutoffAt: '2026-01-01T00:00:00Z',
  provenanceHash: HASH,
  classification: 'confidential',
  registeredBy: 'human_owner',
  registeredAt: '2026-01-02T00:00:00Z',
};

const VALID = {
  caller: 'human_owner',
  job: 'ste100-extractive-summary',
  datasetKind: 'mechanical_labels',
  ownerDecisionCount: 300,
  license: 'Apache-2.0',
  manifest: MANIFEST,
} as const;

function codeOf(result: { ok: boolean; error?: { code: string } }): string | undefined {
  return result.ok ? undefined : result.error?.code;
}

describe('LoRA registration', () => {
  it('accepts a human owner registering a permitted job with enough decisions', () => {
    expect(validateLoraRegistration(VALID).ok).toBe(true);
  });

  it('rejects a manifest whose permitted job differs from the registration job', () => {
    const result = validateLoraRegistration({
      ...VALID,
      manifest: { ...MANIFEST, permittedJob: 'claim-triplet-extraction' },
    });
    expect(codeOf(result)).toBe('invariant_violated');
  });

  it('forbids an improver caller before any other check', () => {
    const result = validateLoraRegistration({ ...VALID, caller: 'improver', role: 'writer' });
    expect(codeOf(result)).toBe('forbidden');
  });

  it('rejects writer, reviewer, judge and qa-knowledge roles', () => {
    for (const role of ['writer', 'reviewer', 'judge', 'qa-knowledge']) {
      expect(codeOf(validateLoraRegistration({ ...VALID, role }))).toBe('invariant_violated');
    }
  });

  it('rejects a job outside the allowlist', () => {
    expect(codeOf(validateLoraRegistration({ ...VALID, job: 'free-form-writing' }))).toBe(
      'invariant_violated',
    );
  });

  it('rejects domain-facts and unit-statement datasets', () => {
    for (const datasetKind of ['domain_facts', 'unit_statement_qa'] as const) {
      expect(codeOf(validateLoraRegistration({ ...VALID, datasetKind }))).toBe(
        'invariant_violated',
      );
    }
  });

  it('blocks 299 decisions and passes 300', () => {
    expect(codeOf(validateLoraRegistration({ ...VALID, ownerDecisionCount: 299 }))).toBe(
      'precondition_failed',
    );
    expect(validateLoraRegistration({ ...VALID, ownerDecisionCount: 300 }).ok).toBe(true);
  });

  it('rejects an unapproved licence', () => {
    expect(codeOf(validateLoraRegistration({ ...VALID, license: 'CC-BY-NC-4.0' }))).toBe(
      'validation_failed',
    );
  });

  it('rejects a manifest that is not confidential', () => {
    const manifest = { ...MANIFEST, classification: 'public' } as unknown as LoraAdapterManifest;
    expect(codeOf(validateLoraRegistration({ ...VALID, manifest }))).toBe('validation_failed');
  });
});

describe('fine-tune toggle', () => {
  it('blocks finetune without local models', () => {
    expect(codeOf(checkFinetuneToggle({ modelsLocal: 'off', modelsFinetune: 'on' }))).toBe(
      'precondition_failed',
    );
  });

  it('allows the other combinations', () => {
    expect(checkFinetuneToggle({ modelsLocal: 'on', modelsFinetune: 'on' }).ok).toBe(true);
    expect(checkFinetuneToggle({ modelsLocal: 'off', modelsFinetune: 'off' }).ok).toBe(true);
  });
});

const BASE: BakeoffScores = { precision: 0.8, f1: 0.75, hallucinatedQuotes: 2, p95LatencyMs: 900 };
const ADAPTED: BakeoffScores = {
  precision: 0.9,
  f1: 0.85,
  hallucinatedQuotes: 2,
  p95LatencyMs: 950,
};
const BAKEOFF = {
  cutoffAt: '2026-01-01T00:00:00Z',
  trainingTimestamps: ['2025-12-01T00:00:00Z'],
  heldOutTimestamps: ['2026-01-02T00:00:00Z'],
  base: BASE,
  adapted: ADAPTED,
  latencyBudgetMs: 1_000,
} as const;

describe('chronological bake-off', () => {
  it('passes when the adapter strictly beats base within budget', () => {
    expect(verifyChronologicalBakeoff(BAKEOFF).ok).toBe(true);
  });

  it('rejects a training timestamp at the cutoff as leakage', () => {
    const result = verifyChronologicalBakeoff({
      ...BAKEOFF,
      trainingTimestamps: ['2026-01-01T00:00:00Z'],
    });
    expect(codeOf(result)).toBe('invariant_violated');
    if (!result.ok) {
      expect(result.error.details?.['reason']).toBe('chronological_leakage');
    }
  });

  it('rejects a held-out timestamp before the cutoff as leakage', () => {
    const result = verifyChronologicalBakeoff({
      ...BAKEOFF,
      heldOutTimestamps: ['2025-12-31T00:00:00Z'],
    });
    expect(codeOf(result)).toBe('invariant_violated');
  });

  it('rejects an adapter that only ties base on precision', () => {
    const result = verifyChronologicalBakeoff({
      ...BAKEOFF,
      adapted: { ...ADAPTED, precision: BASE.precision },
    });
    expect(codeOf(result)).toBe('precondition_failed');
  });

  it('rejects an adapter that only ties base on F1', () => {
    const result = verifyChronologicalBakeoff({ ...BAKEOFF, adapted: { ...ADAPTED, f1: BASE.f1 } });
    expect(codeOf(result)).toBe('precondition_failed');
  });

  it('rejects more hallucinated quotes and an exceeded latency budget', () => {
    expect(
      codeOf(
        verifyChronologicalBakeoff({ ...BAKEOFF, adapted: { ...ADAPTED, hallucinatedQuotes: 3 } }),
      ),
    ).toBe('precondition_failed');
    expect(
      codeOf(
        verifyChronologicalBakeoff({ ...BAKEOFF, adapted: { ...ADAPTED, p95LatencyMs: 1_001 } }),
      ),
    ).toBe('precondition_failed');
  });
});

describe('LoRA export', () => {
  it('permits only local use and blocks federated and external export', () => {
    expect(assertLoraExportBlocked('local').ok).toBe(true);
    expect(codeOf(assertLoraExportBlocked('federated'))).toBe('forbidden');
    expect(codeOf(assertLoraExportBlocked('external'))).toBe('forbidden');
  });
});
