// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { detectDrift, DRIFT_STATUSES, isSpecConfirmedForRun } from './drift';

describe('detectDrift', () => {
  it('reports drift with per-field before and after values when summary and labels change', () => {
    const stored = {
      provider: 'local_md',
      summary: 'Original title',
      descriptionHash: 'sha256:abc',
      issueType: 'Task',
      parent: null,
      labels: ['a'],
      components: ['comp-1'],
    };
    const current = {
      ...stored,
      summary: 'Edited title',
      labels: ['a', 'b'],
    };

    const report = detectDrift(stored, current);
    expect(report.status).toBe('drifted');
    expect(DRIFT_STATUSES).toContain(report.status);

    const summaryField = report.fields.find((entry) => entry.field === 'summary');
    expect(summaryField?.before).toBe('Original title');
    expect(summaryField?.after).toBe('Edited title');
    expect(summaryField?.status).toBe('drifted');
  });

  it('marks an identical issue in_sync', () => {
    const projection = {
      provider: 'local_md',
      summary: 'Same',
      descriptionHash: 'sha256:abc',
      issueType: 'Task',
      parent: 'PROJ-1',
      labels: ['x'],
      components: ['c1'],
    };

    const report = detectDrift(projection, projection);
    expect(report.status).toBe('in_sync');
  });
});

describe('isSpecConfirmedForRun', () => {
  it('is true only for the confirmed latest version while in_sync', () => {
    expect(
      isSpecConfirmedForRun({
        confirmedSpecVersion: '2',
        latestSpecVersion: '2',
        driftStatus: 'in_sync',
      }),
    ).toBe(true);

    expect(
      isSpecConfirmedForRun({
        confirmedSpecVersion: '1',
        latestSpecVersion: '2',
        driftStatus: 'in_sync',
      }),
    ).toBe(false);

    expect(
      isSpecConfirmedForRun({
        confirmedSpecVersion: '2',
        latestSpecVersion: '2',
        driftStatus: 'drifted',
      }),
    ).toBe(false);
  });
});
