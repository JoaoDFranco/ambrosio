// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { IntakeDossier, OrchestrationPlan, WorkItemResponse, validate } from '@ambrosio/schemas';

import {
  confirmedIntakeDossier,
  planBoundToStaleDossier,
  staleIntakeDossier,
  workItemImported,
  workItemLocal,
  workItemStudio,
} from './work';

describe('work fixtures', () => {
  it('exports work items for studio, imported and local origins', () => {
    expect(validate(WorkItemResponse, workItemStudio).ok).toBe(true);
    expect(validate(WorkItemResponse, workItemImported).ok).toBe(true);
    expect(validate(WorkItemResponse, workItemLocal).ok).toBe(true);
    expect(workItemStudio.origin).toBe('studio');
    expect(workItemImported.origin).toBe('imported');
    expect(workItemLocal.origin).toBe('local');
  });

  it('binds a plan to a stale dossier hash separate from the confirmed dossier', () => {
    expect(validate(IntakeDossier, confirmedIntakeDossier).ok).toBe(true);
    expect(validate(IntakeDossier, staleIntakeDossier).ok).toBe(true);
    expect(validate(OrchestrationPlan, planBoundToStaleDossier).ok).toBe(true);
    expect(planBoundToStaleDossier.intake.dossierHash).toBe(staleIntakeDossier.hash);
    expect(planBoundToStaleDossier.intake.dossierHash).not.toBe(confirmedIntakeDossier.hash);
  });
});
