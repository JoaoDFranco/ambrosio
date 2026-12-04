// SPDX-License-Identifier: Apache-2.0
import { describe, it } from 'vitest';
import { assertProbe } from './probes';

describe('dream cycle checkpoints and leases', () => {
  it('a Dream run stopped mid-stage resumes from its checkpoint and a stale lease epoch is fenced', async () => {
    await assertProbe('dream-resumes-and-fences-stale-lease');
  });
});

describe('repository context and appendix retirement', () => {
  it('repository context shadows stay under the workspace directory and appendices retire only after three of three probes', async () => {
    await assertProbe('shadows-in-workspace-and-appendix-retirement');
  });
});

describe('stage engine and book round trip', () => {
  it('the stage engine refuses a skipped stage and a broken receipt chain', async () => {
    await assertProbe('stage-engine-refuses-skips');
  });
});

describe('book round trip', () => {
  it('a drafted book keeps one hash through HTML, Markdown and back, and an edit changes it', async () => {
    await assertProbe('book-hash-survives-round-trip');
  });
});

describe('judge calibration', () => {
  it('an uncalibrated question set cannot block a gate or close a claim and low-confidence answers escalate', async () => {
    await assertProbe('uncalibrated-judge-cannot-block');
  });
});

describe('harness cage and critic family', () => {
  it('commands outside the harness cage are denied and the critic comes from a different model family than the author', async () => {
    await assertProbe('cage-denies-and-critic-differs-from-author');
  });
});

describe('sidecar packages', () => {
  it('sidecar raw artifacts stay encrypted in the sidecar and no subject data reaches the database or mirrors', async () => {
    await assertProbe('sidecar-artifacts-stay-encrypted');
  });
});

describe('skill quarantine', () => {
  it('a skill that fails the first or second scan tier stays quarantined', async () => {
    await assertProbe('failed-scan-keeps-skill-quarantined');
  });
});
