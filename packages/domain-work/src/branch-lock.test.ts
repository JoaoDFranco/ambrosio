// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { acquireBranchLock, releaseBranchLock, type BranchLock } from './branch-lock';

const acquiredAt = new Date('2026-01-01T00:00:00.000Z');

describe('acquireBranchLock', () => {
  it('returns conflict when a second run locks a branch held by another run', () => {
    const existing: BranchLock[] = [
      { repo: 'org/repo', branch: 'amb-1-feature', runId: 'run-a', acquiredAt },
    ];
    const second = acquireBranchLock(existing, {
      repo: 'org/repo',
      branch: 'amb-1-feature',
      runId: 'run-b',
      acquiredAt,
    });
    expect(second).toMatchObject({ ok: false });
  });

  it('re-acquires idempotently for the same run and only the holder can release', () => {
    const existing: BranchLock[] = [
      { repo: 'org/repo', branch: 'amb-1-feature', runId: 'run-a', acquiredAt },
    ];
    const again = acquireBranchLock(existing, {
      repo: 'org/repo',
      branch: 'amb-1-feature',
      runId: 'run-a',
      acquiredAt,
    });
    expect(again).toEqual({ ok: true, value: existing });

    expect(
      releaseBranchLock(existing, {
        repo: 'org/repo',
        branch: 'amb-1-feature',
        runId: 'run-b',
      }),
    ).toMatchObject({ ok: false });

    const released = releaseBranchLock(existing, {
      repo: 'org/repo',
      branch: 'amb-1-feature',
      runId: 'run-a',
    });
    expect(released).toEqual({ ok: true, value: [] });
  });
});
